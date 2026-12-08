'use strict';

// Memory: what each tab and the browser's own parts use, putting tabs to sleep (and why some stay
// awake), the notice for a tab using a lot, and the settings.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { MemoryMonitor, sleepSummary, partName, VIDEO_SLEEP_MINUTES } = require('../../src/main/memory');
const { sanitizeSettings, pickEditable, MEMORY_WARN_CHOICES } = require('../../src/main/storage/settings');
const { INTERNAL_PAGES, resolveInput } = require('../../src/main/security/navigation');

const MB = 1024; // KB in a MB

function contents(pid, url, { audible = false, loading = false } = {}) {
  return {
    getOSProcessId: () => pid, getURL: () => url, isCurrentlyAudible: () => audible, isLoading: () => loading, isDestroyed: () => false,
  };
}

// Tabs as the TabManager has them: `specs` [{ id, pid, url, title, ... }].
function fakeTabs(specs, { activeId = specs[0].id, typed = [] } = {}) {
  const manager = new EventEmitter();
  manager.tabs = new Map();
  manager.order = [];
  manager.activeId = activeId;
  manager.slept = [];
  for (const spec of specs) {
    const tab = {
      id: spec.id, kind: spec.kind ?? 'web', title: spec.title ?? `Tab ${spec.id}`, favicon: '', pinned: Boolean(spec.pinned),
      isPrivate: false, sleeping: spec.sleeping ? { url: spec.url } : null,
      view: spec.sleeping ? null : { webContents: contents(spec.pid, spec.url, spec) },
    };
    manager.tabs.set(spec.id, tab);
    manager.order.push(spec.id);
  }
  Object.defineProperty(manager, 'active', { get: () => manager.tabs.get(manager.activeId) });
  manager.isShown = (id) => id === manager.activeId;
  manager.pageCanSleep = async (id) => !typed.includes(id);
  manager.sleep = (id) => {
    const tab = manager.tabs.get(id);
    tab.sleeping = { url: tab.view.webContents.getURL() };
    tab.view = null;
    manager.slept.push(id);
    return true;
  };
  return manager;
}

const metric = (pid, type, kb, { cpu = 0, ...names } = {}) => ({ pid, type, memory: { workingSetSize: kb }, cpu: { percentCPUUsage: cpu }, ...names });
const system = { totalmem: () => 16 * 1024 ** 3, freemem: () => 9 * 1024 ** 3 };

test('the snapshot gives each tab its process, the browser its parts, and adds them up once', () => {
  const tabs = fakeTabs([
    { id: 1, pid: 10, url: 'https://videos.example/watch', title: 'Long video', audible: true },
    { id: 2, pid: 11, url: 'https://mail.example/', title: 'Inbox' },
    { id: 3, pid: 11, url: 'https://mail.example/other', title: 'Inbox 2' },
    { id: 4, url: 'https://shop.example/', title: 'Shoes', sleeping: true },
    { id: 5, pid: 12, url: 'app://browser/library.html#memory', kind: 'internal' },
  ]);
  const toolbar = { webContents: contents(20, 'app://browser/index.html') };
  const monitor = new MemoryMonitor({
    tabs,
    system,
    views: () => [toolbar],
    metrics: () => [
      metric(1, 'Browser', 70 * MB), metric(2, 'GPU', 180 * MB), metric(3, 'Utility', 55 * MB, { name: 'Network Service' }),
      metric(4, 'Utility', 400 * MB, { serviceName: 'Simple Browser speech' }), metric(10, 'Tab', 600 * MB, { cpu: 4.12 }),
      metric(11, 'Tab', 380 * MB), metric(12, 'Tab', 90 * MB), metric(20, 'Tab', 120 * MB), metric(30, 'Tab', 5 * MB),
    ],
  });
  const snapshot = monitor.snapshot();
  assert.deepEqual(snapshot.tabs.map((tab) => tab.id), [1, 2, 3, 5], 'tabs awake, by memory');
  const [video, mail] = snapshot.tabs;
  assert.equal(video.kb, 600 * MB);
  assert.equal(video.cpu, 4.1);
  assert.equal(video.playing, true);
  assert.equal(video.shown, true);
  assert.equal(video.site, 'videos.example');
  assert.equal(mail.shared, 1, 'two tabs of one site in one process');
  assert.equal(snapshot.tabs.at(-1).title, 'Library (this page)');
  assert.deepEqual(snapshot.asleep.map((tab) => tab.id), [4]);
  assert.equal(snapshot.tabsKB, (600 + 380 + 90) * MB, 'a shared process is counted once');
  assert.equal(snapshot.graphicsKB, 180 * MB);
  assert.equal(snapshot.totalKB, (70 + 180 + 55 + 400 + 600 + 380 + 90 + 120 + 5) * MB);
  const parts = Object.fromEntries(snapshot.parts.map((part) => [part.name, part.kb]));
  assert.deepEqual(parts, { Graphics: 180 * MB, 'Toolbar and panels': 120 * MB, 'Main process': 70 * MB, Network: 55 * MB, 'Read-aloud voices': 400 * MB, Other: 5 * MB });
  assert.equal(snapshot.system.totalKB, 16 * 1024 * 1024);
});

test('the read-aloud voices show as not loaded when their process is not running', () => {
  const monitor = new MemoryMonitor({ tabs: fakeTabs([{ id: 1, pid: 10, url: 'https://a.example/' }]), system, metrics: () => [metric(1, 'Browser', MB), metric(10, 'Tab', MB)] });
  assert.deepEqual(monitor.snapshot().parts.find((part) => part.name === 'Read-aloud voices'), { name: 'Read-aloud voices', kb: 0, loaded: false });
  assert.equal(partName({ type: 'Utility', name: 'Audio Service' }), 'Sound');
  assert.equal(partName({ type: 'Utility', name: 'Video Capture' }), 'Camera and screen capture');
});

test("a tab's card: its memory, how many share it, and whether it is asleep", () => {
  const tabs = fakeTabs([
    { id: 1, pid: 10, url: 'https://a.example/', audible: true },
    { id: 2, pid: 10, url: 'https://a.example/2' },
    { id: 3, url: 'https://b.example/', sleeping: true },
  ]);
  const monitor = new MemoryMonitor({ tabs, system, metrics: () => [metric(10, 'Tab', 300 * MB)] });
  assert.deepEqual(monitor.tabMemory(1), { kb: 300 * MB, shared: 1, playing: true, asleep: false });
  assert.deepEqual(monitor.tabMemory(3), { kb: 0, shared: 0, playing: false, asleep: true });
  assert.equal(monitor.tabMemory(99), null);
});

test('other tabs go to sleep; those that must stay awake say why', async () => {
  const tabs = fakeTabs([
    { id: 1, pid: 10, url: 'https://videos.example/' },
    { id: 2, pid: 11, url: 'https://mail.example/' },
    { id: 3, pid: 12, url: 'https://docs.example/', title: 'Q4 plan' },
    { id: 4, pid: 13, url: 'https://music.example/', audible: true },
    { id: 5, pid: 14, url: 'https://wiki.example/', pinned: true },
    { id: 6, pid: 15, url: 'https://news.example/' },
    { id: 7, pid: 16, url: 'app://browser/newtab.html' },
    { id: 8, pid: 17, url: 'https://slow.example/', loading: true },
  ], { activeId: 1, typed: [3] });
  const monitor = new MemoryMonitor({ tabs, system, metrics: () => [11, 12, 13, 14, 15, 16, 17].map((pid) => metric(pid, 'Tab', 100 * MB)).concat(metric(10, 'Tab', 600 * MB)) });
  const result = await monitor.sleepOthers([1]);
  assert.deepEqual(tabs.slept, [2, 6]);
  assert.equal(result.slept, 2);
  assert.equal(result.freedKB, 200 * MB);
  assert.deepEqual(result.stayed.map(({ id, reason }) => [id, reason]), [[3, 'typed'], [4, 'playing'], [5, 'pinned'], [8, 'loading']],
    'the new tab page is not listed: it never sleeps');
  assert.equal(sleepSummary(result), '2 tabs asleep, about 200 MB freed. 4 stayed awake (one: something typed; one: playing sound; one: pinned; one: still loading).');
  assert.equal(sleepSummary({ slept: 3, freedKB: 760 * MB, stayed: [{ title: 'Q4 plan', reason: 'typed' }] }),
    '3 tabs asleep, about 760 MB freed. “Q4 plan” stayed awake: something is typed in it.');
  assert.equal(sleepSummary({ slept: 0, freedKB: 0, stayed: [] }), 'There were no other tabs to put to sleep.');
  assert.equal(sleepSummary({ slept: 1, freedKB: 1.6 * 1024 * MB, stayed: [] }), '1 tab asleep, about 1.6 GB freed.');
});

test("a tab's own Sleep button may stop its sound, never lose what is typed, nor take the page on screen", async () => {
  const tabs = fakeTabs([
    { id: 1, pid: 10, url: 'https://videos.example/' },
    { id: 2, pid: 11, url: 'https://music.example/', audible: true },
    { id: 3, pid: 12, url: 'https://docs.example/' },
  ], { activeId: 1, typed: [3] });
  const monitor = new MemoryMonitor({ tabs, system, metrics: () => [] });
  assert.deepEqual(await monitor.sleep(2, { allowPlaying: true }), { ok: true, reason: null });
  assert.deepEqual(await monitor.sleep(3, { allowPlaying: true }), { ok: false, reason: 'typed' });
  assert.deepEqual(await monitor.sleep(1, { allowPlaying: true }), { ok: false, reason: 'shown' });
  const busy = new MemoryMonitor({ tabs: fakeTabs([{ id: 1, pid: 10, url: 'https://a.example/' }, { id: 2, pid: 11, url: 'https://b.example/' }]), system, metrics: () => [], isBusy: (tab) => tab.id === 2 });
  assert.equal(await busy.whyAwake(2), 'busy');
});

test('a tab on screen using more than the limit is told about once, until its page changes', () => {
  const tabs = fakeTabs([{ id: 1, pid: 10, url: 'https://photos.example/' }, { id: 2, pid: 11, url: 'https://a.example/' }]);
  let kb = 1800 * MB;
  let limit = 1500;
  const heard = [];
  const monitor = new MemoryMonitor({ tabs, system, metrics: () => [metric(10, 'Tab', kb), metric(11, 'Tab', 2000 * MB)] });
  monitor.watch({ limitMB: () => limit, onHeavy: (tab, used, limitMB) => heard.push([tab.id, used, limitMB]) });
  try {
    assert.equal(monitor.checkHeavy()?.id, 1);
    assert.equal(monitor.checkHeavy(), null, 'once');
    tabs.emit('navigated', tabs.tabs.get(1), 'https://photos.example/#2', { inPage: true });
    assert.equal(monitor.checkHeavy(), null, 'not again for a move within the page');
    tabs.emit('navigated', tabs.tabs.get(1), 'https://photos.example/other');
    kb = 1000 * MB;
    assert.equal(monitor.checkHeavy(), null, 'under the limit');
    kb = 1600 * MB;
    assert.equal(monitor.checkHeavy()?.id, 1, 'a new page is told about again');
    tabs.emit('navigated', tabs.tabs.get(1), 'https://photos.example/again');
    limit = 0;
    assert.equal(monitor.checkHeavy(), null, 'the notice turned off');
    assert.deepEqual(heard, [[1, 1800 * MB, 1500], [1, 1600 * MB, 1500]]);
  } finally {
    monitor.stop();
  }
});

test('memory settings: defaults, choices and what the settings page may change', () => {
  const defaults = sanitizeSettings(null);
  assert.equal(defaults.memoryWarn, true);
  assert.equal(defaults.memoryWarnMB, 1500);
  assert.equal(defaults.memoryHover, true);
  assert.equal(defaults.memoryVideoSleep, false);
  assert.deepEqual(MEMORY_WARN_CHOICES, [1000, 1500, 2000, 3000]);
  const odd = sanitizeSettings({ memoryWarn: 'yes', memoryWarnMB: 1234, memoryHover: false, memoryVideoSleep: 'true' });
  assert.deepEqual([odd.memoryWarn, odd.memoryWarnMB, odd.memoryHover, odd.memoryVideoSleep], [true, 1500, false, false]);
  assert.deepEqual(pickEditable({ memoryWarn: false, memoryWarnMB: 2000, memoryHover: false, memoryVideoSleep: true, session: {} }),
    { memoryWarn: false, memoryWarnMB: 2000, memoryHover: false, memoryVideoSleep: true });
  assert.equal(VIDEO_SLEEP_MINUTES, 5);
  assert.ok(INTERNAL_PAGES.includes('memory'));
  assert.deepEqual(resolveInput('simple-browser://memory'), { ok: true, internal: 'memory' });
});

test('sleepOthers counts freed memory when every tab sharing a process sleeps and survives destroyed tabs', async () => {
  const tabs = fakeTabs([
    { id: 1, pid: 10, url: 'https://active.example/' },
    { id: 2, pid: 11, url: 'https://shared.example/a' },
    { id: 3, pid: 11, url: 'https://shared.example/b' },
    { id: 4, pid: 12, url: 'https://vanish.example/', title: '' },
  ], { activeId: 1 });
  // Simulate tab 4 losing its webContents while whyAwake() awaits pageCanSleep().
  const origCheck = tabs.pageCanSleep;
  tabs.pageCanSleep = async (id) => {
    if (id === 4) {
      tabs.tabs.get(4).view = null;
      return false;
    }
    return origCheck(id);
  };
  const monitor = new MemoryMonitor({
    tabs,
    system,
    metrics: () => [metric(10, 'Tab', 100 * MB), metric(11, 'Tab', 250 * MB), metric(12, 'Tab', 80 * MB)],
  });
  const res = await monitor.sleepOthers([1]);
  assert.deepEqual(tabs.slept, [2, 3]);
  assert.equal(res.freedKB, 250 * MB, 'both tabs in pid 11 slept, so its 250 MB is counted once');
  assert.deepEqual(res.stayed, [{ id: 4, title: '', reason: 'typed' }]);
});

test('checkHeavy defers while fullscreen, checks split partner, and stop() removes listeners', () => {
  const tabs = fakeTabs([
    { id: 1, pid: 10, url: 'https://left.example/' },
    { id: 2, pid: 11, url: 'https://right.example/' },
  ], { activeId: 1 });
  tabs.splitPartner = (id) => (id === 1 ? tabs.tabs.get(2) : id === 2 ? tabs.tabs.get(1) : null);
  let fullscreen = true;
  const heard = [];
  const monitor = new MemoryMonitor({
    tabs,
    system,
    metrics: () => [metric(10, 'Tab', 400 * MB), metric(11, 'Tab', 1800 * MB)],
  });
  monitor.watch({ limitMB: () => 1500, isFullscreen: () => fullscreen, onHeavy: (tab) => heard.push(tab.id) });
  assert.equal(monitor.checkHeavy(), null, 'deferred while fullscreen');
  fullscreen = false;
  assert.equal(monitor.checkHeavy()?.id, 2, 'split partner over the limit is caught');
  assert.deepEqual(heard, [2]);
  const before = tabs.listenerCount('navigated');
  monitor.stop();
  assert.equal(tabs.listenerCount('navigated'), before - 1);
  assert.equal(tabs.listenerCount('closed'), 0);
});
