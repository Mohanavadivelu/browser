'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { MemorySaver, MINUTES_CHOICES } = require('../../src/main/memory-saver');
const { sanitizeSettings } = require('../../src/main/storage/settings');
const { validators } = require('../../src/main/security/ipc-validate');
const { librarySource } = require('../../src/main/reader');

const MINUTE = 60 * 1000;

// Tabs as the memory saver sees them: when each went to the background, and whether it may sleep.
function fakeTabs(list) {
  const slept = [];
  return {
    slept,
    tabs: new Map(list.map((tab) => [tab.id, tab])),
    canSleep: async (id) => list.find((tab) => tab.id === id).canSleep !== false,
    sleep: (id) => { slept.push(id); return true; },
  };
}

test('the memory saver puts to sleep only tabs in the background longer than the setting', async () => {
  const now = 1000 * MINUTE;
  const tabs = fakeTabs([
    { id: 1, inactiveSince: null }, // the tab shown
    { id: 2, inactiveSince: now - 40 * MINUTE },
    { id: 3, inactiveSince: now - 10 * MINUTE },
    { id: 4, inactiveSince: now - 90 * MINUTE, canSleep: false }, // playing, pinned, typed into...
    { id: 5, inactiveSince: now - 31 * MINUTE },
  ]);
  let minutes = 30;
  const saver = new MemorySaver({ tabs, minutes: () => minutes, now: () => now });
  assert.equal(await saver.check(), 2);
  assert.deepEqual(tabs.slept, [2, 5]);
  minutes = 0; // off
  assert.equal(await saver.check(), 0);
  assert.deepEqual(MINUTES_CHOICES, [0, 15, 30, 60, 120, 240]);
});

test('pinned tabs and tab groups are kept in the settings, checked when loaded', () => {
  const settings = sanitizeSettings({
    pinnedTabs: ['https://mail.example/', 'javascript:alert(1)', 'https://calendar.example/'],
    memorySaverMinutes: 60,
    session: {
      urls: ['https://a.example/', 'file:///C:/secret.txt', 'https://b.example/', 'https://c.example/'],
      active: 3,
      groups: [
        { name: 'Trip', color: 'blue', collapsed: true, tabs: [0, 2] },
        { name: 'Bad', color: 'neon', tabs: [1] }, // only the dropped address: nothing left
        { name: 'Overlap', color: 'red', tabs: [2, 3] }, // a tab already in a group isn't taken twice
        'nonsense',
      ],
    },
  });
  assert.deepEqual(settings.pinnedTabs, ['https://mail.example/', 'https://calendar.example/']);
  assert.equal(settings.memorySaverMinutes, 60);
  assert.deepEqual(settings.session.urls, ['https://a.example/', 'https://b.example/', 'https://c.example/']);
  assert.equal(settings.session.active, 2, 'the active tab follows the dropped address');
  assert.deepEqual(settings.session.groups, [
    { name: 'Trip', color: 'blue', collapsed: true, tabs: [0, 1] },
    { name: 'Overlap', color: 'red', collapsed: false, tabs: [2] },
  ]);
  const defaults = sanitizeSettings({ memorySaverMinutes: 7 });
  assert.equal(defaults.memorySaverMinutes, 30);
  assert.deepEqual(defaults.pinnedTabs, []);
  assert.deepEqual(defaults.session, { urls: [], active: 0, groups: [], splits: [] });
});

test('the toolbar can only name tabs and groups, and only change a group\u2019s name, colour and folding', () => {
  assert.equal(validators.tabIdAndBool(3, true), true);
  assert.equal(validators.tabIdAndBool(3, 'yes'), false);
  assert.equal(validators.groupId('g12'), true);
  assert.equal(validators.groupId('../g1'), false);
  assert.equal(validators.tabAndGroup(2, 'g1'), true);
  assert.equal(validators.groupPatch('g1', { name: 'Work', color: 'green', collapsed: false }), true);
  assert.equal(validators.groupPatch('g1', { color: 'neon' }), false);
  assert.equal(validators.groupPatch('g1', { tabs: [1] }), false);
  assert.equal(validators.groupPatch('g1', {}), false);
});

test('reading mode\u2019s scripts parse, and Readability is bundled', () => {
  const library = librarySource();
  assert.ok(library.includes('function Readability(') && library.includes('function isProbablyReaderable('));
  assert.doesNotThrow(() => new vm.Script(library));
  const overlay = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'main', 'reader-overlay.js'), 'utf8');
  assert.doesNotThrow(() => new vm.Script(overlay));
});

const { TabManager } = require('../../src/main/tabs');

function makeManager() {
  const { EventEmitter } = require('node:events');
  class FakeWebContents extends EventEmitter {
    constructor() {
      super();
      this._url = '';
      this._destroyed = false;
      this._muted = false;
      this._zoom = 1;
      this.loadedUrls = [];
      this.reloaded = 0;
      this.session = {};
      this.navigationHistory = {
        getAllEntries: () => [{ url: this._url, title: '' }],
        getActiveIndex: () => 0,
        canGoBack: () => false,
        canGoForward: () => false,
        restore: async () => {},
      };
    }
    isDestroyed() { return this._destroyed; }
    getURL() { return this._url; }
    async loadURL(url) { this._url = url; this.loadedUrls.push(url); }
    reload() { this.reloaded += 1; }
    reloadIgnoringCache() { this.reloaded += 1; }
    stop() {}
    focus() {}
    close() { this._destroyed = true; this.emit('destroyed'); }
    setWindowOpenHandler() {}
    setAudioMuted(muted) { this._muted = Boolean(muted); }
    isAudioMuted() { return this._muted; }
    isCurrentlyAudible() { return false; }
    isLoading() { return false; }
    setZoomFactor(z) { this._zoom = z; }
    getZoomFactor() { return this._zoom; }
  }
  class FakeWebContentsView {
    constructor() {
      this.webContents = new FakeWebContents();
      this.visible = false;
    }
    setBackgroundColor() {}
    setVisible(v) { this.visible = v; }
  }
  return new TabManager({
    WebContentsView: FakeWebContentsView,
    host: { addContentView() {}, removeContentView() {}, setSplit() {}, setHtmlFullscreen() {} },
    sessions: { partitionFor: (id, p) => (p ? `p:${id}` : 'persist:web'), ensure() {}, releasePrivate: async () => {} },
    newTabPage: 'newtab.html',
    warningPage: 'cert-warning.html',
    crashedPage: 'crashed.html',
    libraryPage: 'library.html',
    preloadPath: '',
    getEngine: () => 'google',
    getHome: () => '',
    onBlocked: () => {},
    onInput: () => {},
  });
}

test('TabManager preserves crashed URLs across reload, close, pinnedUrls and sessionSnapshot', () => {
  const manager = makeManager();
  const a = manager.create({ url: 'https://crash.example/page', pinned: true });
  const b = manager.create({ url: 'https://other.example/doc' });
  manager.showCrash(a, 'oom');
  manager.showCrash(b, 'crashed');

  assert.deepEqual(manager.pinnedUrls(), ['https://crash.example/page']);
  assert.deepEqual(manager.sessionSnapshot().urls, ['https://other.example/doc']);

  manager.activate(b.id);
  manager.reload();
  assert.equal(b.view.webContents.loadedUrls.at(-1), 'https://other.example/doc');

  manager.close(b.id);
  const reopened = manager.reopenClosed();
  assert.equal(reopened.view.webContents.getURL(), 'https://other.example/doc');
});

test('TabManager keeps groups and splits contiguous across newGroup, removeFromGroup, split left, reopenClosed, closeGroup and activate', () => {
  const manager = makeManager();
  const a = manager.create({ url: 'https://a.example/' });
  const b = manager.create({ url: 'https://b.example/' });
  const c = manager.create({ url: 'https://c.example/' });
  const d = manager.create({ url: 'https://d.example/' });

  // Group [a, b, c]; splitting b into a newGroup moves b after c so g1 stays contiguous.
  const g1 = manager.newGroup(a.id, { name: '  Work  ' });
  manager.addToGroup(b.id, g1);
  manager.addToGroup(c.id, g1);
  assert.equal(manager.groups.get(g1).name, 'Work');
  const g2 = manager.newGroup(b.id, { name: 'Solo' });
  assert.deepEqual(manager.order, [a.id, c.id, b.id, d.id]);

  // Removing the last member of g2 keeps b in place instead of teleporting it to the end.
  manager.removeFromGroup(b.id);
  assert.deepEqual(manager.order, [a.id, c.id, b.id, d.id]);
  assert.equal(manager.groups.has(g2), false);

  // Split with side='left' moves d beside a (inside g1), rather than pulling a out of g1.
  manager.split(a.id, d.id, { side: 'left', activate: true });
  assert.deepEqual(manager.order, [d.id, a.id, c.id, b.id]);
  assert.equal(d.groupId, g1);
  assert.equal(a.groupId, g1);

  // Switching away from split sets inactiveSince on BOTH sides of the split.
  manager.activate(b.id);
  assert.equal(typeof a.inactiveSince, 'number');
  assert.equal(typeof d.inactiveSince, 'number');

  // Reopening a closed tab at index inside a split or group never fragments them.
  manager.closed.push({ url: 'https://reopened.example/', index: 1 });
  const r = manager.reopenClosed();
  assert.deepEqual(manager.order.slice(0, 3), [d.id, a.id, c.id]);
  assert.equal(manager.order[3], r.id);

  // Moving an internal tab never inserts it into a group.
  const internal = manager.openInternal('settings');
  manager.move(internal.id, 1);
  assert.equal(internal.groupId, null);
  assert.deepEqual(manager.order.slice(0, 3), [d.id, a.id, c.id]);

  // Closing a group does not wake sleeping members.
  let wakes = 0;
  const origWake = manager.wake.bind(manager);
  manager.wake = (tab) => { wakes += 1; return origWake(tab); };
  manager.sleep(c.id);
  assert.ok(c.sleeping);
  manager.activate(a.id);
  manager.closeGroup(g1);
  assert.equal(wakes, 0);
});

test('TabManager aborts stale favicon fetches and resets favicon on navigation', async () => {
  let resolveIcon;
  let aborted = false;
  const manager = makeManager();
  manager.fetchFavicon = (_ses, _url, opts) => new Promise((resolve) => {
    opts.signal.addEventListener('abort', () => { aborted = true; });
    resolveIcon = resolve;
  });
  const emitted = [];
  manager.on('favicon', (_tab, pageUrl, dataUrl) => emitted.push([pageUrl, dataUrl]));

  const tab = manager.create({ url: 'https://first.example/' });
  tab.view.webContents.emit('page-favicon-updated', {}, ['https://first.example/icon.png']);
  // Navigate before the first icon finishes: it must be aborted and ignored even if it resolves.
  tab.view.webContents._url = 'https://second.example/';
  tab.view.webContents.emit('did-navigate', {}, 'https://second.example/');
  assert.equal(aborted, true);
  assert.equal(tab.favicon, '');
  resolveIcon('data:image/png;base64,AAAA');
  await new Promise((r) => setImmediate(r));
  assert.equal(tab.favicon, '');
  assert.deepEqual(emitted, []);
});
