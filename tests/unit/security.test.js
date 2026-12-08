'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveInput, isAllowedUrl, attachNavigationGuards } = require('../../src/main/security/navigation');
const { isPermissionAllowed } = require('../../src/main/security/permissions');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { isDangerousFile, guardDownload } = require('../../src/main/security/downloads');
const { DownloadManager } = require('../../src/main/download-manager');
const { isCertificateError } = require('../../src/main/security/certificates');
const { validators, createIpc } = require('../../src/main/security/ipc-validate');
const { registerIpcHandlers } = require('../../src/main/ipc-handlers');
const { baseWebPreferences, contentPreferences } = require('../../src/main/sandbox/web-preferences');
const { sanitizeSettings } = require('../../src/main/storage/settings');

test('only http and https URLs are allowed', () => {
  assert.equal(isAllowedUrl('https://example.com'), true);
  assert.equal(isAllowedUrl('http://example.com'), true);
  for (const url of ['file:///C:/secret.txt', 'javascript:alert(1)', 'data:text/html,hi', 'about:blank', 'not a url']) {
    assert.equal(isAllowedUrl(url), false, url);
  }
});

test('address bar input becomes a URL, a search, or is blocked', () => {
  assert.equal(resolveInput('example.com').url, 'https://example.com/');
  assert.equal(resolveInput('localhost:3000/app').url, 'https://localhost:3000/app');
  assert.equal(resolveInput('http://example.com/a?b=1').url, 'http://example.com/a?b=1');
  assert.equal(resolveInput('cute cats').searched, true);
  assert.equal(resolveInput('site:example.com cats').searched, true);
  assert.equal(resolveInput('cats').searched, true);
  for (const input of ['javascript:alert(1)', 'file:///C:/Windows', 'data:text/html,x', 'ftp://example.com']) {
    assert.deepEqual(resolveInput(input), { ok: false, reason: 'blocked-scheme' }, input);
  }
  assert.equal(resolveInput('   ').ok, false);
  assert.equal(resolveInput('a'.repeat(5000)).reason, 'too-long');
});

test('navigation guards block disallowed subframe schemes, rate-limit popups, and respect background-tab disposition', () => {
  const contents = new EventEmitter();
  let windowOpen = null;
  contents.setWindowOpenHandler = (fn) => { windowOpen = fn; };
  const opened = [];
  const blocked = [];
  let clock = 1000;
  attachNavigationGuards(contents, {
    openInNewTab: (url, opts) => opened.push({ url, ...opts }),
    onBlocked: (url) => blocked.push(url),
    now: () => clock,
  });

  // Subframe navigation blocks app://, file://, data:, javascript:, allows https: and about:blank/srcdoc.
  for (const url of ['app://browser/warning.html', 'file:///C:/x', 'data:text/html,hi', 'javascript:alert(1)']) {
    let prevented = false;
    contents.emit('will-frame-navigate', { isMainFrame: false, url, preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true, `subframe ${url} must be blocked`);
  }
  for (const url of ['https://example.com/frame', 'about:blank', 'about:srcdoc']) {
    let prevented = false;
    contents.emit('will-frame-navigate', { isMainFrame: false, url, preventDefault: () => { prevented = true; } });
    assert.equal(prevented, false, `subframe ${url} should be allowed`);
  }

  // window.open respects background-tab disposition and rate-limits bursts.
  windowOpen({ url: 'https://a.example/', disposition: 'background-tab' });
  assert.deepEqual(opened[0], { url: 'https://a.example/', activate: false });
  for (let i = 0; i < 6; i += 1) windowOpen({ url: `https://p${i}.example/`, disposition: 'foreground-tab' });
  assert.equal(opened.length, 5, 'burst capped at 5 popups per window');
  assert.ok(blocked.includes('https://p4.example/'));
  clock += 2500;
  windowOpen({ url: 'https://after.example/', disposition: 'foreground-tab' });
  assert.equal(opened.length, 6);
  assert.deepEqual(opened.at(-1), { url: 'https://after.example/', activate: true });
});

test('web content only receives the fullscreen and clipboard-write permissions', () => {
  assert.equal(isPermissionAllowed('fullscreen'), true);
  for (const permission of ['media', 'geolocation', 'notifications', 'display-capture', 'midi', 'clipboard-read']) {
    assert.equal(isPermissionAllowed(permission), false, permission);
  }
});

test('executable downloads are blocked, normal files are not', () => {
  for (const name of ['setup.exe', 'run.BAT', 'x.ps1', 'shortcut.lnk', 'lib.dll']) {
    assert.equal(isDangerousFile(name), true, name);
  }
  for (const name of ['photo.jpg', 'notes.pdf', 'video.mp4', 'archive', 'data.zip', 'image.png', '...']) {
    assert.equal(isDangerousFile(name), false, name);
  }
});

test('risky container, shortcut and installer types are blocked too', () => {
  for (const name of ['disk.iso', 'disk.IMG', 'drive.vhdx', 'help.chm', 'site.url', 'site.website', 'x.scf',
    'patch.msp', 'update.msu', 'remote.rdp', 'prov.ppkg', 'app.xbap', 'scrap.shs', 'look.themepack',
    'macro.docm', 'sheet.xlsm', 'deck.pptm', 'ps.cdxml', 'app.application', 'app.appref-ms',
    'addin.xll', 'pack.cab', 'pkg.appinstaller']) {
    assert.equal(isDangerousFile(name), true, name);
  }
});

test('trailing dots, spaces, NTFS streams and full Windows paths do not hide the extension', () => {
  for (const name of ['setup.exe.', 'setup.exe ', 'setup.exe. .', 'setup.exe::$DATA', 'run.bat:stream',
    'setup.exe. :$DATA', 'C:\\Users\\me\\Downloads\\setup.exe', 'C:\\dl\\notes.txt\\..\\run.bat']) {
    assert.equal(isDangerousFile(name), true, name);
  }
  assert.equal(isDangerousFile('C:\\dl.exe\\notes.txt'), false);
});

function fakeDownload(filename) {
  const item = new EventEmitter();
  let savePath = '';
  Object.assign(item, {
    cancelled: false,
    dialogOptions: null,
    getFilename: () => filename,
    getSavePath: () => savePath,
    setSavePath: (value) => { savePath = value; },
    setSaveDialogOptions: (options) => { item.dialogOptions = options; },
    cancel: () => { item.cancelled = true; item.emit('done', {}, 'cancelled'); },
    choose: (value) => { savePath = value; },
  });
  return item;
}

function guard(item, extra = {}) {
  const log = { blocked: [], started: 0, removed: [] };
  const accepted = guardDownload(item, {
    onBlocked: (name) => log.blocked.push(name),
    onStart: () => { log.started += 1; },
    defaultDir: 'C:\\Users\\me\\Downloads',
    remove: (file) => log.removed.push(file),
    ...extra,
  });
  return { accepted, log };
}

test('a blocked name from the website is refused before the Save dialog', () => {
  const item = fakeDownload('setup.exe');
  const { accepted, log } = guard(item);
  assert.equal(accepted, false);
  assert.equal(item.cancelled, true);
  assert.equal(item.dialogOptions, null);
  assert.deepEqual(log, { blocked: ['setup.exe'], started: 0, removed: [] });
});

test('a safe name gets a Save dialog in the Downloads folder', () => {
  const item = fakeDownload('report.txt');
  const { accepted, log } = guard(item);
  assert.equal(accepted, true);
  assert.equal(item.dialogOptions.defaultPath, path.join('C:\\Users\\me\\Downloads', 'report.txt'));
  item.choose('C:\\Users\\me\\Downloads\\report.txt');
  item.emit('updated', {}, 'progressing');
  item.emit('done', {}, 'completed');
  assert.equal(item.cancelled, false);
  assert.deepEqual(log, { blocked: [], started: 1, removed: [] });
});

test('renaming to a blocked type in the Save dialog cancels the download', async () => {
  const item = fakeDownload('report.txt');
  const blockedEvents = [];
  item.on('blocked', () => blockedEvents.push('blocked'));
  const { log } = guard(item);
  item.emit('updated', {}, 'progressing'); // still in the dialog: no path yet
  assert.equal(item.cancelled, false);
  item.choose('C:\\Users\\me\\Downloads\\report.exe');
  item.emit('updated', {}, 'progressing');
  item.emit('updated', {}, 'progressing');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(item.cancelled, true);
  assert.deepEqual(blockedEvents, ['blocked']);
  assert.deepEqual(log.blocked, ['report.exe']);
  assert.deepEqual(log.removed, []);
});

test('a renamed download that finishes before any update is deleted', () => {
  const item = fakeDownload('report.txt');
  const blockedEvents = [];
  item.on('blocked', () => blockedEvents.push('blocked'));
  const { log } = guard(item);
  item.choose('C:\\Users\\me\\Downloads\\report.bat.');
  item.emit('done', {}, 'completed');
  assert.deepEqual(blockedEvents, ['blocked']);
  assert.deepEqual(log.blocked, ['report.bat.']);
  assert.deepEqual(log.removed, ['C:\\Users\\me\\Downloads\\report.bat.']);
});

test('the download list marks a blocked download and does not report it as complete', () => {
  const manager = new DownloadManager();
  const completed = [];
  manager.on('completed', (entry) => completed.push(entry.filename));
  const item = fakeDownload('report.txt');
  Object.assign(item, { getTotalBytes: () => 10, getReceivedBytes: () => 10, isPaused: () => false });
  guard(item, { onStart: (download) => manager.track(download) });
  item.choose('C:\\dl\\report.exe');
  item.emit('done', {}, 'completed');
  assert.equal(manager.list()[0].state, 'blocked');
  assert.deepEqual(completed, []);
});

test('certificate failures are recognised', () => {
  assert.equal(isCertificateError(-202), true);
  assert.equal(isCertificateError(-501), true);
  assert.equal(isCertificateError(-105), false);
});

function fakeIpcMain() {
  const handlers = new Map();
  return { handlers, removeHandler: () => {}, handle: (channel, fn) => handlers.set(channel, fn) };
}

test('IPC rejects untrusted senders, other pages and malformed arguments', async () => {
  const ipcMain = fakeIpcMain();
  const ipc = createIpc(ipcMain, (event) => event.role ?? null);
  let calls = 0;
  ipc.handle('tabs:close', ['toolbar'], validators.tabId, () => { calls += 1; return 'ok'; });
  const invoke = ipcMain.handlers.get('tabs:close');

  assert.equal(invoke({ role: 'toolbar' }, 3), 'ok');
  assert.throws(() => invoke({}, 3), /untrusted sender/);
  assert.throws(() => invoke({ role: 'library' }, 3), /from the library page/);
  assert.throws(() => invoke({ role: 'toolbar' }, '3'), /invalid arguments/);
  assert.throws(() => invoke({ role: 'toolbar' }, 3, 'extra'), /invalid arguments/);
  assert.equal(calls, 1);
});

test('every IPC channel must name the pages allowed to call it', () => {
  const ipc = createIpc(fakeIpcMain(), () => 'toolbar');
  assert.throws(() => ipc.handle('x', validators.none, () => {}), /must name the pages/);
  assert.throws(() => ipc.handle('x', [], validators.none, () => {}), /must name the pages/);
  assert.throws(() => ipc.handle('x', ['website'], validators.none, () => {}), /must name the pages/);
});

test('each of the browser pages can call only the channels it needs', () => {
  const ipcMain = fakeIpcMain();
  registerIpcHandlers(createIpc(ipcMain, (event) => event.role), {});
  // Arguments no validator accepts: an allowed page is stopped by validation, never reaching
  // a handler; a page that is not allowed is stopped before that.
  const junk = [Symbol('a'), Symbol('b'), Symbol('c')];
  const refused = (role, channel) => {
    try {
      ipcMain.handlers.get(channel)({ role }, ...junk);
    } catch (error) {
      return /from the \w+ page/.test(error.message);
    }
    return false;
  };
  const channels = [...ipcMain.handlers.keys()];
  const allowed = (role) => channels.filter((channel) => !refused(role, channel)).sort();

  assert.equal(channels.length, 151);
  // The read aloud player has its controls and nothing else; web text reaches no speech channel.
  assert.deepEqual(allowed('player'), ['speech:ended', 'speech:failed', 'speech:follow', 'speech:menu', 'speech:next', 'speech:panel', 'speech:previous', 'speech:save',
    'speech:save-info', 'speech:state', 'speech:stop', 'speech:toggle']);
  assert.deepEqual(allowed('toolbar').filter((channel) => channel.startsWith('speech:')), ['speech:cancel-download', 'speech:intro', 'speech:read']);
  assert.ok(!allowed('library').some((channel) => channel.startsWith('speech:')));
  // A split tab's frame can only resize, even, focus and open the menu of the split on screen.
  assert.deepEqual(allowed('split'), ['split:drag', 'split:even', 'split:focus', 'split:menu', 'split:ratio', 'split:state']);
  assert.ok(!allowed('toolbar').some((channel) => channel.startsWith('split:')));
  assert.ok(!allowed('library').some((channel) => /^tabs:(split|unsplit|close-split|split-swap)$/.test(channel)));
  assert.deepEqual(allowed('indicator'), ['recording:mark', 'recording:request-pause', 'recording:request-stop', 'ui:get-state']);
  assert.deepEqual(allowed('find'), ['find:close', 'find:query']);
  // The library tab shows text from websites: no recording, navigation or tab controls, except
  // the Memory page's Sleep and Close for the tabs it lists.
  assert.ok(allowed('library').every((channel) => /^(history|bookmarks|downloads|recordings|settings|privacy):|^tabs:open$|^blocker:remove-site$|^updates:check$|^memory:(snapshot|sleep|close|sleep-background)$/.test(channel)), allowed('library').join());
  assert.deepEqual(allowed('library').filter((channel) => channel.startsWith('memory:')), ['memory:close', 'memory:sleep', 'memory:sleep-background', 'memory:snapshot']);
  assert.deepEqual(allowed('toolbar').filter((channel) => /^memory:|^tabs:(memory|sleep-others)$/.test(channel)), ['memory:open', 'tabs:memory', 'tabs:sleep-others']);
  assert.ok(!allowed('library').includes('bookmarks:toggle'));
  // The toolbar has no access to files, settings or history. Its downloads panel sees names and
  // progress, and can pause, resume and open a finished download by its number.
  assert.ok(allowed('toolbar').every((channel) => !/^(history|recordings|settings):/.test(channel)), allowed('toolbar').join());
  assert.deepEqual(allowed('toolbar').filter((channel) => channel.startsWith('downloads:')), ['downloads:brief', 'downloads:open', 'downloads:open-page', 'downloads:pause', 'downloads:resume']);
  assert.deepEqual(allowed('toolbar').filter((channel) => channel.startsWith('videos:')), ['videos:list', 'videos:save']);
  assert.ok(!allowed('library').some((channel) => channel.startsWith('videos:')));
  // The site info panel is the toolbar's; clearing browsing data is the Settings page's.
  assert.deepEqual(allowed('toolbar').filter((channel) => channel.startsWith('site:')), ['site:clear-data', 'site:dark-toggle', 'site:info']);
  assert.ok(!allowed('toolbar').some((channel) => channel.startsWith('privacy:')));
  assert.ok(!allowed('library').some((channel) => channel.startsWith('site:')));
  assert.deepEqual(allowed('toolbar').filter((channel) => channel.startsWith('bookmarks:')), ['bookmarks:action', 'bookmarks:folder', 'bookmarks:icons', 'bookmarks:move', 'bookmarks:star', 'bookmarks:star-remove', 'bookmarks:star-save']);
  assert.ok(allowed('toolbar').includes('recording:chunk'));
  assert.deepEqual(allowed('toolbar').filter((channel) => channel.startsWith('blocker:')), ['blocker:details', 'blocker:open-settings', 'blocker:toggle-site']);
  // Every channel is open to exactly the pages listed, and to at least one of them.
  for (const channel of channels) {
    assert.ok(['toolbar', 'indicator', 'find', 'library', 'split', 'player'].some((role) => !refused(role, channel)), channel);
  }
});

test('recording chunks must be non-empty binary data within the size limit', () => {
  assert.equal(validators.chunk(new Uint8Array(10)), true);
  assert.equal(validators.chunk(new ArrayBuffer(10)), true);
  assert.equal(validators.chunk(new Uint8Array(0)), false);
  assert.equal(validators.chunk('text'), false);
});

test('sandbox settings are locked down and web content has no preload', () => {
  assert.equal(baseWebPreferences.sandbox, true);
  assert.equal(baseWebPreferences.contextIsolation, true);
  assert.equal(baseWebPreferences.nodeIntegration, false);
  assert.equal(baseWebPreferences.webSecurity, true);
  assert.equal(baseWebPreferences.webviewTag, false);
  assert.equal(contentPreferences('p').preload, undefined);
});

test('settings drop unsafe bookmarks and relative recording folders', () => {
  const settings = sanitizeSettings({
    bookmarks: [{ url: 'https://ok.example/', title: 'ok' }, { url: 'javascript:alert(1)', title: 'bad' }, null],
    recordingFolder: 'relative\\path',
  });
  assert.deepEqual(settings.bookmarks.bar.children.map(({ url, title }) => ({ url, title })), [{ url: 'https://ok.example/', title: 'ok' }]);
  assert.equal(settings.recordingFolder, null);
});

test('the recording indicator gets only the recording state, the toolbar gets it all', () => {
  const { indicatorState } = require('../../src/main/ipc-handlers');
  const ipcMain = fakeIpcMain();
  const toolbar = { id: 1 };
  const full = { tabs: [{ url: 'https://example.com/private' }], bookmarks: [{ title: 'Bank' }], recording: { active: true, paused: false } };
  registerIpcHandlers(createIpc(ipcMain, (event) => event.role), { ui: { webContents: toolbar }, buildState: () => full });
  const getState = ipcMain.handlers.get('ui:get-state');
  assert.deepEqual(getState({ role: 'indicator', sender: { id: 2 } }), { recording: full.recording });
  assert.equal(getState({ role: 'toolbar', sender: toolbar }), full);
  assert.deepEqual(indicatorState(full), { recording: full.recording });
});

test('history entries and downloads are addressed by a positive whole number', () => {
  assert.equal(validators.entryId(12), true);
  assert.equal(validators.entryId(0), false);
  assert.equal(validators.entryId(1.5), false);
  assert.equal(validators.entryId('12'), false);
  assert.equal(validators.entryId(2 ** 60), false);
  assert.equal(validators.entryId(1, 2), false);
});

test('bookmark menus name a bookmark by id and one of a fixed set of actions', () => {
  for (const action of ['open', 'tab', 'private', 'copy', 'edit', 'delete', 'open-all']) {
    assert.equal(validators.bookmarkAction('b12', action), true, action);
  }
  assert.equal(validators.bookmarkAction('b12', 'navigate'), false);
  assert.equal(validators.bookmarkAction('https://example.com/', 'open'), false, 'an address is not an id');
  assert.equal(validators.bookmarkAction('b12'), false);
  assert.equal(validators.bookmarkId('bar'), true);
  assert.equal(validators.bookmarkId('../x'), false);
  assert.equal(validators.bookmarkId('a', 'b'), false);
  assert.equal(validators.suggestQuery('doc', true), true);
  assert.equal(validators.suggestQuery('doc'), false);
  assert.equal(validators.suggestQuery('doc', 'yes'), false);
  assert.equal(validators.suggestQuery('x'.repeat(2049), false), false);
  assert.equal(validators.pixels(4000), true);
  assert.equal(validators.pixels(4001), false);
});
