'use strict';

// The composition root: creates the window, sessions, tabs and services, wires them together,
// and returns them (the smoke tests drive the app through what start() returns).
const path = require('node:path');
const { app, ipcMain, shell, dialog, Menu, clipboard, net, protocol, session, nativeTheme, utilityProcess } = require('electron');
const { BrowserWindow } = require('./window');
const { TabManager } = require('./tabs');
const { SessionManager, UI_PARTITION, REGULAR_PARTITION } = require('./sandbox/session-manager');
const { engineFor } = require('./security/navigation');
const { createIpc } = require('./security/ipc-validate');
const { askRecordingConsent } = require('./recording/consent');
const { publicQualities } = require('./recording/quality');
const { RecordingIndex } = require('./recording/library');
const { MEDIA_SCHEME_PRIVILEGES } = require('./recording/media-server');
const { createRecordingController } = require('./recording/recording-controller');
const { APP_SCHEME_PRIVILEGES, isAppUrl, serveAppPages } = require('./app-scheme');
const { createSessionSetup, cleanUserAgent } = require('./session-setup');
const { ContentBlocker, hostOf, MAX_LIST_BYTES } = require('./blocker');
const bookmarkTree = require('./bookmarks');
const { BookmarkIcons } = require('./bookmark-icons');
const { createBookmarkActions } = require('./actions/bookmark-actions');
const { createPageActions } = require('./actions/page-actions');
const { UpdateService, updateMode, fetchLatestRelease, RELEASES } = require('./updates');
const { Settings, SPEECH_SPEEDS } = require('./storage/settings');
const { History } = require('./storage/history');
const { DownloadManager } = require('./download-manager');
const { VideoFinder } = require('./page-videos');
const { isDangerousFile, setInternetMark } = require('./security/downloads');
const { SegmentedDownload, probeRanges } = require('./segmented-download');
const { WhenDone } = require('./when-done');
const { PermissionLog, CertificateLog } = require('./site-info');
const { CookieClock } = require('./privacy');
const { MemorySaver } = require('./memory-saver');
const { MemoryMonitor, sleepSummary, VIDEO_SLEEP_MINUTES } = require('./memory');
const { ReaderWatch, toggleReader } = require('./reader');
const { DarkPages } = require('./dark-pages');
const { newTabTiles, hiddenFromHash, addHidden } = require('./new-tab');
const { ModelStore } = require('./speech/model-store');
const { SpeechService } = require('./speech/speech-service');
const { ReadAloud, SLEEP_MINUTES } = require('./speech/read-aloud');
const { createSpeechSave } = require('./speech/speech-save');
const { VOICES, voiceById } = require('./speech/voices');
const { ZoomController } = require('./zoom');
const { createShortcutHandler } = require('./shortcuts');
const { FullscreenIdle } = require('./fullscreen-idle');
const { attachContextMenu } = require('./context-menu');
const { registerIpcHandlers, indicatorState } = require('./ipc-handlers');
const { showMainMenu } = require('./menus');
const { isLive } = require('./live');
const { StatePusher } = require('./state-push');

const RENDERER_DIR = path.join(__dirname, '..', 'renderer');
const PRELOAD_PATH = path.join(__dirname, '..', 'preload', 'preload.js');
const SESSION_SAVE_DELAY_MS = 1000;
const DOWNLOAD_BROADCAST_MS = 200;
const BLOCKER_FIRST_UPDATE_MS = 10_000;
const BLOCKER_CHECK_MS = 6 * 60 * 60 * 1000;

const BLOCK_MESSAGES = {
  'blocked-scheme': 'Blocked: only http and https addresses can be opened.',
  'too-long': 'That address is too long.',
};
const EDIT_COMMANDS = new Set(['cut', 'copy', 'paste', 'selectAll']);

// What has to happen before Electron is ready: the sandbox, and the browser's own schemes.
// start() does it when it is called that early; a caller that waits first calls this itself.
let prepared = false;
function prepare() {
  if (prepared || app.isReady()) return;
  prepared = true;
  app.enableSandbox();
  // One call for all of the app's schemes: Electron keeps only the last list it is given.
  protocol.registerSchemesAsPrivileged([APP_SCHEME_PRIVILEGES, MEDIA_SCHEME_PRIVILEGES]);
}

async function start(options = {}) {
  prepare();
  if (options.userDataDir) app.setPath('userData', options.userDataDir);
  if (!options.skipSingleInstanceLock && !app.requestSingleInstanceLock()) {
    app.quit();
    return null;
  }
  await app.whenReady();
  app.userAgentFallback = cleanUserAgent(app.userAgentFallback);
  Menu.setApplicationMenu(null);

  const onWebContentsCreated = (_event, contents) => {
    contents.on('will-attach-webview', (event) => event.preventDefault());
  };
  app.on('web-contents-created', onWebContentsCreated);

  // ---------- Stored data ----------
  const userData = app.getPath('userData');
  const settings = new Settings(path.join(userData, 'settings.json'));
  settings.load();
  const history = new History(path.join(userData, 'history.json'));
  history.load();
  const bookmarkIcons = new BookmarkIcons(path.join(userData, 'bookmark-icons.json'));
  bookmarkIcons.load();
  // Icons of pages no longer bookmarked are dropped.
  const keepBookmarkIcons = () => bookmarkIcons.keepOnly(bookmarkTree.links(settings.data.bookmarks).map((link) => link.url));
  keepBookmarkIcons();
  const recordingsIndex = new RecordingIndex(path.join(userData, 'recordings-index.json'));
  recordingsIndex.load();
  // Retries that start over, and downloads saved from last time, use the regular profile; the
  // list of private tabs' downloads is never saved, so they never come back.
  let sessions;
  // A split download's connections go through the session it started in (its cookies, proxy
  // and blocking rules); one saved from last time, through the regular profile.
  const fetchIn = (ses) => (url, init) => (ses ?? sessions.ensure(REGULAR_PARTITION)).fetch(url, init);
  const downloads = new DownloadManager({
    storePath: path.join(userData, 'downloads.json'),
    maxActive: () => settings.data.downloadsAtOnce,
    startDownload: (url) => sessions.ensure(REGULAR_PARTITION).downloadURL(url),
    createInterrupted: (details) => sessions.ensure(REGULAR_PARTITION).createInterruptedDownload(details),
    speedLimit: () => settings.data.speedLimitKBps * 1024,
    segmented: {
      connections: () => settings.data.connectionsPerFile,
      probe: (details) => probeRanges(fetchIn(details.session), details),
      create: (details) => new SegmentedDownload({ ...details, fetch: fetchIn(details.session) }),
    },
    nightWindow: () => (settings.data.downloadNightOnly ? { from: settings.data.downloadNightFrom, to: settings.data.downloadNightTo } : null),
  });
  // Folders the Downloads page may save added links into: the downloads folder, and those the
  // user picked in the folder dialog (the page can't name any other).
  const defaultDownloadDir = options.downloadDir ?? app.getPath('downloads');
  const downloadFolders = new Set([path.resolve(defaultDownloadDir).toLowerCase()]);
  const savedDownloads = downloads.load();
  // Read aloud's natural voices: their files (downloaded when asked for) and the engine's process.
  // Tests pass their own engine and files.
  const speechDir = options.speechModelDir ?? path.join(userData, 'speech', 'kokoro-v1.0');
  const speechStore = new ModelStore({ dir: speechDir, fetch: (url, init) => net.fetch(url, init), files: options.speechFiles });
  const speech = options.speechEngine ?? new SpeechService({
    modelDir: speechDir,
    fork: (script) => utilityProcess.fork(script, [], { serviceName: 'Simple Browser speech', stdio: 'ignore' }),
  });
  // The first-use panel under the address bar's button (asked once).
  let speechIntro = false;

  // For the site info panel and clearing browsing data.
  const permissionLog = new PermissionLog();
  const certificates = new CertificateLog();
  const cookieClock = new CookieClock({ filePath: path.join(userData, 'cookie-times.json') });
  cookieClock.load();
  const zoom = new ZoomController({ settings });

  // ---------- Ad and tracker blocking ----------
  // Tests pass their own filters instead of downloading the lists.
  const blocker = new ContentBlocker({
    cacheDir: path.join(userData, 'blocker'),
    fetchText: async (url) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 30_000);
      timer.unref?.();
      try {
        const response = await net.fetch(url, { cache: 'no-cache', signal: controller.signal });
        if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
        if (Number(response.headers.get('content-length')) > MAX_LIST_BYTES) throw new Error(`List too large from ${url}`);
        if (!response.body) {
          const text = await response.text();
          if (Buffer.byteLength(text, 'utf8') > MAX_LIST_BYTES) throw new Error(`List too large from ${url}`);
          return text;
        }
        const reader = response.body.getReader();
        const chunks = [];
        let total = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > MAX_LIST_BYTES) {
            reader.cancel().catch(() => {});
            throw new Error(`List too large from ${url}`);
          }
          chunks.push(Buffer.from(value));
        }
        return Buffer.concat(chunks).toString('utf8');
      } finally {
        clearTimeout(timer);
      }
    },
  });
  let refreshBlockerLists = () => {};
  let blockerFirstTimer = null;
  let blockerInterval = null;
  if (options.blockerFilters != null) {
    blocker.useFilters(options.blockerFilters);
  } else {
    blocker.loadCache();
    refreshBlockerLists = () => {
      if (!settings.data.blockTrackers || !blocker.stale) return;
      blocker.update()
        .then(() => pushState())
        .catch((error) => console.error(`Could not update the ad and tracker lists: ${error.message}`));
    };
    blockerFirstTimer = setTimeout(refreshBlockerLists, BLOCKER_FIRST_UPDATE_MS);
    blockerFirstTimer.unref?.();
    blockerInterval = setInterval(refreshBlockerLists, BLOCKER_CHECK_MS);
    blockerInterval.unref?.();
  }
  const findTabByContents = (contents) => {
    if (!tabs || !contents) return null;
    for (const tab of tabs.tabs.values()) if (tab.view?.webContents === contents) return tab;
    return null;
  };
  const findTabByContentsId = (contentsId) => {
    if (!tabs || !contentsId) return null;
    for (const tab of tabs.tabs.values()) if (tab.view?.webContents?.id === contentsId) return tab;
    return null;
  };
  const isSiteAllowedForTab = (host, tab) => {
    if (!host) return false;
    if (tab?.isPrivate && tab.privateBlockerAllowed?.has(host)) return tab.privateBlockerAllowed.get(host);
    return settings.data.blockerAllowedSites.includes(host);
  };
  const blockingActiveFor = (pageUrl, source = null) => {
    if (!settings.data.blockTrackers) return false;
    const tab = source && typeof source === 'object' && 'isPrivate' in source
      ? source
      : findTabByContentsId(source?.webContentsId);
    return !isSiteAllowedForTab(hostOf(pageUrl), tab);
  };

  // ---------- The window ----------
  // `options.dialog` stands in for the Save and Open dialogs in automated tests.
  const appDialog = options.dialog ?? dialog;
  // The browser's own pages, served before the window starts loading them.
  serveAppPages(session.fromPartition(UI_PARTITION), RENDERER_DIR);
  const host = new BrowserWindow({ preloadPath: PRELOAD_PATH });
  const { win, ui, indicator, find, player } = host;
  // Auto-reload the browser's own chrome views if one of their renderer processes crashes.
  for (const view of [ui, indicator, find, host.splitView, player]) {
    view.webContents.on('render-process-gone', (_event, details) => {
      console.error(`Chrome view renderer gone: ${details.reason}`);
      if (details.reason !== 'clean-exit' && !win.isDestroyed() && isLive(view.webContents)) view.webContents.reload();
    });
  }
  const getRecordingFolder = () => settings.data.recordingFolder ?? path.join(app.getPath('videos'), 'Simple Browser');

  let tabs;
  let idle;
  let readAloud;
  const videoFinder = new VideoFinder({ onChange: (tabId) => { if (tabId === tabs.activeId) pushState(); } });
  // Whether the active tab's page has an article, for the reading mode button.
  const readerWatch = new ReaderWatch({ onChange: (tab) => { if (tab.id === tabs.activeId) pushState(); } });
  // Dark pages (Settings), except on the sites kept light.
  const darkPages = new DarkPages({
    enabled: () => settings.data.darkPages,
    keptLight: (host, contents) => {
      const tab = findTabByContents(contents);
      if (tab?.isPrivate && tab.privateDarkLight?.has(host)) return tab.privateDarkLight.get(host);
      return settings.data.darkPagesLight.includes(host);
    },
  });
  // Spell checking and dark pages follow the settings at once, in every open tab.
  const applyPageSettings = () => {
    // Sites with a dark design of their own are asked for it.
    nativeTheme.themeSource = settings.data.darkPages ? 'dark' : 'system';
    for (const ses of sessions.webSessions()) ses.setSpellCheckerEnabled(settings.data.spellcheck);
    for (const tab of tabs.tabs.values()) {
      const contents = tab.view?.webContents;
      if (tab.kind === 'web' && isLive(contents)) darkPages.apply(contents).catch(() => {});
    }
  };

  // ---------- What the browser's own pages are told ----------
  const buildState = () => ({
    tabs: tabs.snapshot(),
    activeId: tabs.activeId,
    fullscreen: host.mode.fullscreen,
    htmlFullscreen: host.mode.htmlFullscreen,
    revealed: host.mode.revealed,
    recording: recording.state(),
    recordingQuality: settings.data.recordingQuality,
    qualities: publicQualities(),
    // The bar's own items (folders without their contents) and whether this page is bookmarked.
    bookmarks: settings.data.bookmarks.bar.children.map(({ id, type, title, url }) => ({ id, type, title, url, icon: Boolean(url && bookmarkIcons.get(url)) })),
    bookmarkIconsVersion: bookmarkIcons.version,
    otherBookmarks: settings.data.bookmarks.other.children.length,
    showBookmarksBar: settings.data.showBookmarksBar,
    memoryHover: settings.data.memoryHover,
    bookmarked: Boolean(tabs.active?.kind === 'web' && bookmarkTree.findLinkByUrl(settings.data.bookmarks, tabs.active.view.webContents.getURL())),
    // Videos on the active tab's page (for the address bar's video button).
    videos: tabs.activeId ? videoFinder.list(tabs.activeId).length : 0,
    groups: tabs.groupsSnapshot(),
    splits: tabs.splitsSnapshot(),
    speech: {
      active: readAloud.active,
      tabId: readAloud.tabId,
      paused: readAloud.paused,
      engine: settings.data.speechEngine,
      model: speechStore.status(),
      intro: speechIntro,
    },
    update: { status: updates.state.status, version: updates.state.version },
    blocker: {
      enabled: settings.data.blockTrackers,
      ready: blocker.ready,
      allowedSites: settings.data.blockerAllowedSites,
    },
  });

  // Each view is only sent what changed for it (see StatePusher); a view whose page loads again
  // is sent everything.
  let pushScheduled = false;
  const pusher = new StatePusher();
  for (const view of [ui, indicator, host.splitView]) view.webContents.on('did-start-loading', () => pusher.forget(view));
  const pushTo = (view, channel, message) => {
    if (message !== null && isLive(view.webContents)) view.webContents.send(channel, message);
  };
  const pushState = () => {
    if (pushScheduled) return;
    pushScheduled = true;
    setImmediate(() => {
      pushScheduled = false;
      if (win.isDestroyed()) return;
      const state = buildState();
      if (isLive(ui.webContents)) pushTo(ui, 'ui:state', pusher.tabsMessage(ui, state));
      if (isLive(indicator.webContents)) pushTo(indicator, 'ui:state', pusher.message(indicator, indicatorState(state)));
      if (host.split && isLive(host.splitView.webContents)) pushTo(host.splitView, 'split:state', pusher.message(host.splitView, splitSides()));
    });
  };
  // The two sides of the split on screen, for its frame: each one's title, site and icon.
  const splitSides = () => {
    const split = tabs?.activeId != null ? tabs.splitOf(tabs.activeId) : null;
    if (!split) return null;
    const shown = new Map(tabs.snapshot().map((tab) => [tab.id, tab]));
    const side = (id) => {
      const tab = shown.get(id);
      if (!tab) return null;
      let site = '';
      try {
        site = tab.url ? new URL(tab.url).host : '';
      } catch {
        site = '';
      }
      return { title: tab.title, site, favicon: tab.favicon, isPrivate: tab.isPrivate };
    };
    return { left: side(split.left), right: side(split.right) };
  };
  const notify = (text, kind = 'info') => {
    if (isLive(ui.webContents)) ui.webContents.send('ui:notice', { text, kind });
  };
  // A failed settings save is shown once a minute at most, not on every change.
  let settingsErrorShownAt = 0;
  settings.onSaveError = (error) => {
    if (Date.now() - settingsErrorShownAt < 60_000) return;
    settingsErrorShownAt = Date.now();
    notify(`Your settings could not be saved (${error.code ?? error.message}). Changes last until the browser closes.`, 'error');
  };
  // The Downloads / Recordings / History / Settings pages live in internal tabs.
  const broadcastToLibrary = (channel, payload) => {
    for (const contents of tabs.internalContents()) contents.send(channel, payload);
  };

  // ---------- Recording ----------
  const recording = createRecordingController({
    settings,
    host,
    ui,
    getTabs: () => tabs,
    getFolder: getRecordingFolder,
    recordingsIndex,
    notify,
    pushState,
    broadcastToLibrary,
    requestConsent: options.autoConsent
      ? async () => ({ granted: true })
      : ({ microphone } = {}) => askRecordingConsent(win, { microphone: microphone ?? settings.data.recordingMicrophone }),
    minuteMs: options.minuteMs,
  });
  const { recorder, stopCapture } = recording;

  // ---------- Updates ----------
  // From GitHub Releases: installed copies update themselves, portable ones are told where to
  // download. Nothing is checked when running from source.
  const mode = options.updateMode ?? updateMode({ isPackaged: app.isPackaged });
  const updates = new UpdateService({
    mode,
    currentVersion: app.getVersion(),
    autoUpdater: mode === 'installer' ? require('electron-updater').autoUpdater : null,
    fetchLatest: () => fetchLatestRelease((url, init) => net.fetch(url, init), RELEASES),
    notify,
    isEnabled: () => settings.data.checkForUpdates,
    canInstall: () => !recorder.active && !recorder.finishing,
  });
  updates.on('change', () => pushState());
  updates.start();

  // ---------- Sessions and tabs ----------
  sessions = new SessionManager(createSessionSetup({
    rendererDir: RENDERER_DIR,
    recording,
    getFolder: getRecordingFolder,
    blocker,
    blockingActiveFor,
    getTabs: () => tabs,
    downloads,
    notify,
    downloadDir: options.downloadDir,
    downloadSaveName: options.downloadSaveName,
    permissionLog,
    certificates,
    cookieClock,
    spellcheck: () => settings.data.spellcheck,
  }));
  sessions.ensure(UI_PARTITION, 'ui');

  let shortcutHandler = () => {};
  const trackInput = (contents) => {
    contents.on('before-input-event', (event, input) => {
      idle?.activity();
      shortcutHandler(event, input, contents);
    });
    contents.on('before-mouse-event', () => idle?.activity());
  };

  tabs = new TabManager({
    host,
    sessions,
    zoom,
    preloadPath: PRELOAD_PATH,
    newTabPage: 'newtab.html',
    warningPage: 'warning.html',
    libraryPage: 'library.html',
    getEngine: () => settings.data.searchEngine,
    getHome: () => settings.data.homePage,
    onBlocked: (_target, reason) => {
      if (reason !== 'empty') notify(BLOCK_MESSAGES[reason] ?? BLOCK_MESSAGES['blocked-scheme'], 'warning');
    },
    canFetchFavicon: (iconUrl, pageUrl, tab) => {
      if (!blockingActiveFor(pageUrl, tab)) return true;
      return !blocker.shouldBlock({ url: iconUrl, pageUrl, resourceType: 'image' });
    },
    onInput: trackInput,
    // The new tab page's tiles: the most visited pages (while history is on, never in private
    // tabs) and the bookmarks bar; a tile the user removes stays away.
    getNewTabTiles: (isPrivate) => newTabTiles({
      entries: history.entries,
      historyOn: settings.data.historyEnabled,
      isPrivate,
      barLinks: settings.data.bookmarks.bar.children.filter((node) => node.type === 'link'),
      hidden: settings.data.newTabHidden,
    }),
    onNewTabHide: (hash) => {
      const url = hiddenFromHash(hash);
      if (url) settings.update({ newTabHidden: addHidden(settings.data.newTabHidden, url) });
    },
  });
  idle = new FullscreenIdle({ host, tabs, idleMs: options.idleMs });

  // ---------- Read aloud ----------
  const playerSend = (channel, payload) => {
    if (isLive(player.webContents)) player.webContents.send(channel, payload);
  };
  readAloud = new ReadAloud({
    tabs,
    settings,
    engine: speech,
    player: playerSend,
    canUseNatural: () => settings.data.speechEngine === 'natural' && speechStore.ready,
    notify: (text, kind) => notify(text, kind),
  });
  // Save as audio: into the downloads folder, listed with the downloads.
  const speechSave = createSpeechSave({
    readAloud, engine: speech, downloads, tabs, settings, folder: () => defaultDownloadDir, notify: (text, kind) => notify(text, kind),
  });
  const speechState = () => ({
    ...readAloud.state(),
    voiceName: voiceById(readAloud.voice)?.name ?? '',
    // Tests play sentences in silence, this many times faster (no sound device needed).
    simulate: options.speechSimulate ?? 0,
  });
  readAloud.on('change', () => {
    host.setPlayer(readAloud.active);
    playerSend('speech:state', speechState());
    pushState();
  });
  speechStore.on('change', (status) => {
    pushState();
    broadcastToLibrary('settings:speech-changed', status);
  });
  speechStore.on('ready', () => {
    if (speechIntro) speechIntro = false;
    notify('The natural voices are ready. Read aloud uses them from the next sentence.');
    pushState();
  });
  // What stops reading: the tab closing, going to another page, crashing or sleeping; going to
  // another tab pauses it when Settings says so.
  tabs.on('closed', (tab) => {
    if (tab.id === readAloud.tabId) readAloud.stop('closed');
    if (tab.view?.webContents) permissionLog.clear(tab.view.webContents.id);
  });
  tabs.on('slept', (tab, contentsId) => {
    if (tab.id === readAloud.tabId) readAloud.stop('slept');
    if (contentsId != null) permissionLog.clear(contentsId);
  });
  tabs.on('navigated', (tab, _url, { inPage = false } = {}) => { if (!inPage && tab.id === readAloud.tabId) readAloud.stop('navigated'); });
  tabs.on('crashed', (tab) => { if (tab.id === readAloud.tabId) readAloud.stop('crashed'); });
  tabs.on('activated', (id) => {
    if (readAloud.active && !settings.data.speechBackground && !tabs.isShown(readAloud.tabId) && id !== readAloud.tabId) readAloud.pause();
  });
  // Reads a tab aloud: the address bar's button and Ctrl+Shift+U start reading the page, or pause
  // and resume it when it is already being read.
  const readTab = (tab, mode = 'page') => {
    if (!tab || tab.kind !== 'web') return;
    if (mode === 'page' && readAloud.active && readAloud.tabId === tab.id) {
      readAloud.toggle();
      return;
    }
    readAloud.start(tab, mode).then((started) => {
      if (started && settings.data.speechEngine === 'natural' && !speechStore.ready && !settings.data.speechAsked) {
        speechIntro = true;
        pushState();
      }
    });
  };

  // Right-click menus: full menu in web pages, only edit commands in the browser's own text boxes.
  const edit = (contents) => (name) => { if (EDIT_COMMANDS.has(name) && isLive(contents)) contents[name](); };
  // A saved video or sound is marked as one on the Downloads page.
  const saveMedia = (contents, url, kind) => {
    if (!isLive(contents)) return;
    const isPrivate = Boolean(findTabByContents(contents)?.isPrivate);
    downloads.expect(url, { kind, isPrivate });
    contents.downloadURL(url);
  };
  tabs.on('created', (tab) => {
    const contents = tab.view.webContents;
    videoFinder.watch(tab);
    readerWatch.watch(tab);
    if (tab.kind === 'web') darkPages.watch(contents);
    attachContextMenu(contents, win, () => ({
      openInNewTab: (url) => tabs.create({ url, isPrivate: tab.isPrivate }),
      copyText: (text) => clipboard.writeText(text),
      saveImage: (url) => { if (isLive(contents)) contents.downloadURL(url); },
      saveMedia: (url, kind) => saveMedia(contents, url, kind),
      copyImage: (x, y) => { if (isLive(contents)) contents.copyImageAt(x, y); },
      edit: edit(contents),
      readAloud: (mode) => readTab(tab, mode),
      replaceMisspelling: (word) => { if (isLive(contents)) contents.replaceMisspelling(word); },
      addToDictionary: (word) => { if (isLive(contents)) contents.session.addWordToSpellCheckerDictionary(word); },
      searchFor: (text) => tabs.create({ url: engineFor(settings.data.searchEngine).url + encodeURIComponent(String(text).slice(0, 500)), isPrivate: tab.isPrivate }),
      searchEngine: () => settings.data.searchEngine,
      navigation: {
        canGoBack: () => isLive(contents) && contents.navigationHistory.canGoBack(),
        canGoForward: () => isLive(contents) && contents.navigationHistory.canGoForward(),
        back: () => { if (isLive(contents)) contents.navigationHistory.goBack(); },
        forward: () => { if (isLive(contents)) contents.navigationHistory.goForward(); },
        reload: () => { if (isLive(contents)) contents.reload(); },
      },
    }));
  });
  for (const view of [ui, find]) {
    attachContextMenu(view.webContents, win, () => ({ edit: edit(view.webContents), searchEngine: () => settings.data.searchEngine }));
  }

  // History is only written when the user has turned it on, and never for private tabs.
  const shouldRecordHistory = (tab) => settings.data.historyEnabled && !tab.isPrivate && tab.kind === 'web';
  tabs.on('navigated', (tab, url, { inPage = false } = {}) => {
    if (shouldRecordHistory(tab)) history.add({ url, title: tab.title, inPage });
    // A new page: what it asks for is its own.
    if (!inPage) permissionLog.clear(tab.view.webContents.id);
  });
  tabs.on('titled', (tab, url, title) => {
    if (shouldRecordHistory(tab)) history.updateTitle(url, title);
  });

  const findState = { contents: null, requestId: 0 };
  tabs.on('found', (tab, result) => {
    if (tab.id !== tabs.activeId || !result.finalUpdate) return;
    if (findState.requestId && result.requestId !== findState.requestId) return;
    if (isLive(find.webContents)) find.webContents.send('find:result', { active: result.activeMatchOrdinal, matches: result.matches });
  });
  host.on('find-change', (open) => {
    if (open) return;
    if (isLive(findState.contents)) findState.contents.stopFindInPage('clearSelection');
    const activeContents = tabs.active?.view?.webContents;
    if (isLive(activeContents) && activeContents !== findState.contents) activeContents.stopFindInPage('clearSelection');
    findState.contents = null;
    findState.requestId = 0;
    if (isLive(activeContents)) activeContents.focus();
  });

  tabs.on('activated', (id) => {
    host.closeFind();
    recording.onTabActivated(id);
  });

  // Sleep or shut down once downloads finish. Tests pass their own `powerAction`.
  const runPowerAction = options.powerAction ?? ((action) => {
    const { execFile } = require('node:child_process');
    const systemRoot = process.env.SystemRoot || 'C:\\Windows';
    const quiet = { windowsHide: true };
    const onDone = (error) => {
      if (error) notify(`Could not ${action === 'sleep' ? 'put the computer to sleep' : 'shut down the computer'}.`, 'error');
    };
    if (action === 'shutdown') {
      execFile(path.join(systemRoot, 'System32', 'shutdown.exe'), ['/s', '/t', '0'], quiet, onDone);
    } else if (action === 'sleep') {
      execFile(path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command',
        "Add-Type -AssemblyName System.Windows.Forms; [void][System.Windows.Forms.Application]::SetSuspendState('Suspend', $false, $false)"], quiet, onDone);
    }
  });
  const whenDone = new WhenDone({ downloads, run: runPowerAction, notify: (text, kind) => notify(text, kind), countdownMs: options.whenDoneCountdownMs });
  whenDone.on('change', (state) => broadcastToLibrary('downloads:when-done', state));

  let downloadTimer = null;
  downloads.on('started', (entry) => { if (!entry.made) notify(`Downloading ${entry.filename}…`); });
  downloads.on('completed', (entry) => {
    // Marked (or not) before anything can open it. Audio the browser made itself didn't come
    // from the internet.
    const markWanted = !entry.made && settings.data.markOfTheWeb;
    const markedOk = !markWanted || setInternetMark(entry.path, true);
    if (!entry.made && !settings.data.markOfTheWeb) setInternetMark(entry.path, false);
    notify(entry.made ? `Audio saved: ${entry.filename}` : `Download complete: ${entry.filename}`);
    // When a SHA-256 checksum is configured, defer auto-open until the hash matches.
    if (entry.openWhenDone && !entry.checksum) {
      if (markedOk) openDownload(entry.id);
      else notify(`Could not mark ${entry.filename} as coming from the internet, so it was not opened automatically.`, 'warning');
    }
  });
  downloads.on('checksum', (entry) => {
    if (!entry.openWhenDone || entry.state !== 'completed') return;
    if (entry.checksum?.result === 'match') {
      const markWanted = !entry.made && settings.data.markOfTheWeb;
      const markedOk = !markWanted || setInternetMark(entry.path, true);
      if (markedOk) openDownload(entry.id);
      else notify(`Could not mark ${entry.filename} as coming from the internet, so it was not opened automatically.`, 'warning');
    } else if (entry.checksum?.result === 'mismatch') {
      notify(`${entry.filename} did not match its SHA-256 checksum and was not opened.`, 'error');
    }
  });
  downloads.on('change', () => {
    if (downloadTimer) return;
    downloadTimer = setTimeout(() => {
      downloadTimer = null;
      broadcastToLibrary('downloads:changed', downloads.list());
      if (isLive(ui.webContents)) ui.webContents.send('downloads:brief', downloads.brief());
    }, DOWNLOAD_BROADCAST_MS);
  });

  // Session restore: only regular web tabs are remembered, and only if the user turned it on.
  // Tabs change often while nothing in the session does (a video's sound, a page's title): the
  // settings file is only written again when the session itself changed.
  let sessionTimer = null;
  const saveSession = () => {
    clearTimeout(sessionTimer);
    sessionTimer = null;
    if (settings.data.restoreTabs) {
      const session = tabs.sessionSnapshot();
      if (JSON.stringify(session) !== JSON.stringify(settings.data.session)) settings.update({ session });
    }
    else if (settings.data.session.urls.length) settings.update({ session: { urls: [], active: 0 } });
  };
  const scheduleSessionSave = () => {
    if (!settings.data.restoreTabs || sessionTimer) return;
    sessionTimer = setTimeout(saveSession, SESSION_SAVE_DELAY_MS);
    sessionTimer.unref?.();
  };
  tabs.on('navigated', scheduleSessionSave);
  tabs.on('activated', scheduleSessionSave);
  // Closing a tab in the background activates nothing, but it still changes the session; so do
  // tab groups and pinning, which only change the tabs' state.
  tabs.on('closed', scheduleSessionSave);
  tabs.on('change', scheduleSessionSave);

  // Pinned tabs are kept for every start, whatever the restore setting.
  let pinnedTimer = null;
  const savePinned = () => {
    clearTimeout(pinnedTimer);
    pinnedTimer = null;
    const urls = tabs.pinnedUrls();
    if (JSON.stringify(urls) !== JSON.stringify(settings.data.pinnedTabs)) settings.update({ pinnedTabs: urls });
  };
  const schedulePinnedSave = () => {
    clearTimeout(pinnedTimer);
    pinnedTimer = setTimeout(savePinned, SESSION_SAVE_DELAY_MS);
    pinnedTimer.unref?.();
  };
  tabs.on('pinned', schedulePinnedSave);
  tabs.on('navigated', (tab) => { if (tab.pinned) schedulePinnedSave(); });
  tabs.on('closed', (tab) => { if (tab.pinned) schedulePinnedSave(); });

  // Backup restore opens the pinned tabs of the backup that aren't open yet.
  const openPinned = (urls) => {
    const open = new Set(tabs.pinnedUrls());
    const missing = urls.filter((url) => !open.has(url));
    for (const url of missing) tabs.create({ url, activate: false, pinned: true });
    if (missing.length) schedulePinnedSave();
    return missing.length;
  };

  // Memory saver: background tabs go to sleep after the time set in Settings (sooner while a
  // video plays full screen, if the user chose that).
  const isTabBusy = (tab) => recording.isRecordingTab(tab.id) || (readAloud.active && readAloud.tabId === tab.id);
  const saverMinutes = () => {
    const minutes = settings.data.memorySaverMinutes;
    if (!settings.data.memoryVideoSleep || !host.mode.htmlFullscreen) return minutes;
    return minutes ? Math.min(minutes, VIDEO_SLEEP_MINUTES) : VIDEO_SLEEP_MINUTES;
  };
  const memorySaver = new MemorySaver({ tabs, minutes: saverMinutes, isBusy: isTabBusy });
  memorySaver.start();

  // What uses memory (Library › Memory, the tabs' cards), putting other tabs to sleep, and the
  // notice for the tab on screen using more than the limit set in Settings.
  const memory = new MemoryMonitor({
    tabs,
    metrics: () => app.getAppMetrics(),
    views: () => [ui, indicator, find, host.splitView, player],
    isBusy: isTabBusy,
  });
  memory.watch({
    limitMB: () => (settings.data.memoryWarn ? settings.data.memoryWarnMB : 0),
    isFullscreen: () => host.mode.fullscreen || host.mode.htmlFullscreen,
    onHeavy: (tab, kb, limitMB) => {
      if (isLive(ui.webContents)) ui.webContents.send('ui:memory-notice', { tabId: tab.id, mb: Math.round(kb / 1024), limitMB });
    },
  });
  // Puts the other tabs to sleep and says what happened.
  const sleepOtherTabs = async (keep) => {
    const result = await memory.sleepOthers(keep);
    notify(sleepSummary(result));
    return result;
  };

  // A finished download opens in its own app; the blocked file types never get this far, but
  // the name is checked again in case the file was swapped for one.
  const openDownload = async (id) => {
    const entry = downloads.entry(id);
    if (!entry || entry.state !== 'completed' || entry.missing || !entry.path || isDangerousFile(entry.path)) return false;
    return (await shell.openPath(entry.path)) === '';
  };

  // ---------- Actions shared by keyboard shortcuts, menus and the interface ----------
  const actions = {
    ...createBookmarkActions({
      settings, bookmarkIcons, keepBookmarkIcons, tabs, host, ui, win, dialog: appDialog, clipboard, notify, pushState, broadcastToLibrary,
    }),
    ...createPageActions({
      tabs, host, zoom, dialog: appDialog, win, documentsDir: () => app.getPath('documents'), getRecordingFolder, notify, pushState, broadcastToLibrary,
    }),
    ...recording.actions,
    isRecording: () => recorder.active,
    notify,
    // Split tabs: a new tab beside the one in use (Ctrl+Shift+L), and a side's ⋯ menu.
    splitWithNewTab: () => {
      const tab = tabs.active;
      if (tab?.splitId) tabs.activate(tabs.splitPartner(tab.id).id);
      else if (tabs.canSplit(tab)) tabs.split(tab.id, null);
      else notify(tab?.pinned ? 'Pinned tabs can’t be split.' : 'This page can’t be split.');
    },
    readAloud: (mode = 'page') => readTab(tabs.active, mode),
    // The first-use panel: download the natural voices, use Windows voices, or just hide it.
    speechIntro: (choice) => {
      speechIntro = false;
      if (choice === 'download') {
        speechIntro = true;
        speechStore.start();
      } else if (choice === 'windows') {
        settings.update({ speechEngine: 'windows' });
        readAloud.settingsChanged();
      }
      settings.update({ speechAsked: true });
      pushState();
    },
    // The Save as audio panel above the bar, what it shows, and starting the file.
    speechPanel: (open) => host.setPlayerPanel(open),
    speechSaveInfo: () => speechSave.info(),
    speechSave: (from) => {
      const result = speechSave.save(from);
      if (result.ok) host.setPlayerPanel(false);
      return result;
    },
    // The player's speed, voice and sleep timer menus.
    speechMenu: (which, x, y) => {
      const at = player.getBounds();
      let template;
      if (which === 'sleep') {
        const sleep = readAloud.sleepState();
        const clock = (seconds) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
        const minutes = (n) => (n === 60 ? '1 hour' : `${n} minutes`);
        template = [
          { label: sleep?.kind === 'time' ? `Stops in ${clock(sleep.secondsLeft)}` : 'Stop reading in', enabled: false },
          ...(sleep?.kind === 'time' ? [
            { label: 'Add 5 minutes', click: () => readAloud.setSleep({ add: 5 }) },
            { label: 'Add 15 minutes', click: () => readAloud.setSleep({ add: 15 }) },
          ] : []),
          { type: 'separator' },
          { label: 'Off', type: 'radio', checked: !sleep, click: () => readAloud.setSleep(0) },
          ...SLEEP_MINUTES.map((n) => ({
            label: minutes(n), type: 'radio', checked: sleep?.kind === 'time' && sleep.minutes === n, click: () => readAloud.setSleep(n),
          })),
          { type: 'separator' },
          { label: 'At the end of this paragraph', type: 'radio', checked: sleep?.kind === 'block', click: () => readAloud.setSleep('block') },
        ];
      } else if (which === 'speed') {
        template = SPEECH_SPEEDS.map((speed) => ({
          label: `${Number.isInteger(speed) ? speed.toFixed(1) : speed}×${speed === 1 ? ' (normal)' : ''}`,
          type: 'radio',
          checked: speed === settings.data.speechSpeed,
          click: () => readAloud.setSpeed(speed),
        }));
      } else {
        const natural = settings.data.speechEngine === 'natural';
        const voiceItem = (voice) => ({
          label: `${voice.name} · ${voice.gender} · ${voice.grade}`,
          type: 'radio',
          checked: natural && voice.id === settings.data.speechVoice,
          click: () => {
            settings.update({ speechEngine: 'natural' });
            readAloud.setVoice(voice.id);
            if (!speechStore.ready) actions.speechIntro('download');
          },
        });
        template = [
          { label: speechStore.ready ? 'American English' : 'American English (natural voices: download first)', enabled: false },
          ...VOICES.filter((voice) => !voice.british).map(voiceItem),
          { type: 'separator' },
          { label: 'British English', enabled: false },
          ...VOICES.filter((voice) => voice.british).map(voiceItem),
          { type: 'separator' },
          {
            label: 'Windows voice', type: 'radio', checked: !natural,
            click: () => { settings.update({ speechEngine: 'windows' }); readAloud.settingsChanged(); },
          },
        ];
      }
      Menu.buildFromTemplate(template).popup({ window: win, x: at.x + x, y: at.y + y });
    },
    splitMenu: (side, x, y) => {
      const split = tabs.activeId !== null ? tabs.splitOf(tabs.activeId) : null;
      if (!split) return;
      const id = split[side];
      const at = host.splitView.getBounds();
      Menu.buildFromTemplate([
        { label: 'Swap sides', click: () => tabs.swapSplit(id) },
        { label: 'Even widths', click: () => tabs.setSplitRatio(id, 0.5) },
        { type: 'separator' },
        { label: 'Open in its own tab', click: () => tabs.unsplit(id) },
        { label: 'Close this side', click: () => tabs.close(id) },
      ]).popup({ window: win, x: at.x + x, y: at.y + y });
    },
  };

  shortcutHandler = createShortcutHandler({ tabs, host, ui, actions });
  for (const view of [ui, indicator, find, host.splitView, player]) trackInput(view.webContents);

  // ---------- IPC ----------
  // Which of the browser's own pages sent an IPC call, or null for anything else.
  const senderRole = (event) => {
    const frame = event.senderFrame;
    if (!frame || frame !== event.sender.mainFrame || !isAppUrl(frame.url)) return null;
    const id = event.sender.id;
    if (isLive(ui.webContents) && id === ui.webContents.id) return 'toolbar';
    if (isLive(indicator.webContents) && id === indicator.webContents.id) return 'indicator';
    if (isLive(find.webContents) && id === find.webContents.id) return 'find';
    if (isLive(host.splitView.webContents) && id === host.splitView.webContents.id) return 'split';
    if (isLive(player.webContents) && id === player.webContents.id) return 'player';
    if (tabs.internalContents().some((contents) => contents.id === id)) return 'library';
    return null;
  };
  const ipc = createIpc(ipcMain, senderRole);

  const context = {
    app, shell, host, dialog: appDialog, blocker, refreshBlockerLists, updates, bookmarkIcons, keepBookmarkIcons, tabs, recorder, settings, history, downloads, recordingsIndex, zoom,
    ui, find, findState, actions, notify, pushState, buildState, getRecordingFolder, broadcastToLibrary, videoFinder, openDownload, saveMedia, clipboard,
    whenDone, defaultDownloadDir, downloadFolders, fetchIn, permissionLog, certificates, cookieClock, blockingActiveFor, toggleReader,
    darkPages, applyPageSettings, openPinned, splitSides,
    readAloud, speechStore, speechState, speech, speechVoices: VOICES, memory, sleepOtherTabs,
    regularSession: () => sessions.ensure(REGULAR_PARTITION),
    showMenu: () => showMainMenu(context),
  };
  registerIpcHandlers(ipc, context);
  if (settings.data.darkPages) nativeTheme.themeSource = 'dark';

  host.on('mode-change', pushState);
  host.setBookmarksBar(settings.data.showBookmarksBar);
  // A bookmarked page's icon is kept for the bookmarks bar and menus (never from private tabs).
  tabs.on('favicon', (tab, url, icon) => {
    if (tab.isPrivate || tab.kind !== 'web' || !bookmarkTree.findLinkByUrl(settings.data.bookmarks, url)) return;
    if (bookmarkIcons.set(url, icon)) {
      pushState();
      broadcastToLibrary('bookmarks:changed');
    }
  });
  tabs.on('change', pushState);

  // ---------- Closing ----------
  // A running recording is stopped through the toolbar first, so its last second is kept.
  let closing = false;
  let tornDown = false;
  const runTeardownOnce = () => {
    if (tornDown) return;
    tornDown = true;
    saveSession();
    savePinned();
    memorySaver.stop();
    memory.stop();
    history.flush();
    bookmarkIcons.flush();
    downloads.shutdown();
    cookieClock.save();
  };
  win.on('close', (event) => {
    runTeardownOnce();
    if (!recorder.active && !recorder.finishing) return;
    event.preventDefault();
    if (closing) return;
    closing = true;
    stopCapture()
      .catch((error) => console.error(`Could not stop the recording: ${error.message}`))
      .finally(() => {
        if (win.isDestroyed()) return;
        if (recorder.active || recorder.finishing) win.destroy();
        else win.close();
      });
  });
  // Starting the app again (it holds the single-instance lock) brings this window forward
  // instead of the second start quitting with nothing on screen.
  const onSecondInstance = () => {
    if (win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  };
  if (!options.skipSingleInstanceLock) app.on('second-instance', onSecondInstance);

  win.on('closed', () => {
    // Saves waiting for a moment have nothing left to save.
    clearTimeout(sessionTimer);
    clearTimeout(pinnedTimer);
    clearTimeout(downloadTimer);
    clearTimeout(blockerFirstTimer);
    clearInterval(blockerInterval);
    memorySaver.stop();
    memory.stop();
    whenDone.cancelCountdown();
    recording.dispose();
    idle?.dispose();
    app.off('web-contents-created', onWebContentsCreated);
    if (!options.skipSingleInstanceLock) app.off('second-instance', onSecondInstance);
    // A closed window leaves the pages of its views running; close them, so a toolbar or tab of a
    // closed window cannot keep calling in (the tests open several windows in one process).
    tabs.shutdown();
    // A sleeping tab has no page to close.
    readAloud.stop('closing');
    if (typeof speech.release === 'function') speech.release();
    const pages = [ui, indicator, find, host.splitView, player, ...[...tabs.tabs.values()].map((tab) => tab.view).filter(Boolean)].map((view) => view.webContents);
    for (const contents of pages) {
      if (contents && !contents.isDestroyed()) contents.close();
    }
    if (options.quitOnClose !== false) app.quit();
  });

  // ---------- First tabs ----------
  // Pinned tabs first, always; then the saved session (with its tab groups) if restoring is on.
  for (const url of settings.data.pinnedTabs) tabs.create({ url, activate: false, pinned: true });
  const restored = settings.data.restoreTabs ? settings.data.session : { urls: [], active: 0, groups: [], splits: [] };
  if (restored.urls.length) {
    const ids = restored.urls.map((url) => tabs.create({ url, activate: false }).id);
    tabs.restoreGroups(restored.groups.map((group) => ({ ...group, tabs: group.tabs.map((place) => ids[place]) })));
    tabs.restoreSplits((restored.splits ?? []).map((split) => ({ left: ids[split.tabs[0]], right: ids[split.tabs[1]], ratio: split.ratio, focused: split.focused })));
    tabs.activate(ids[restored.active] ?? ids[0]);
  } else {
    tabs.create({ url: settings.data.homePage || undefined });
  }
  ui.webContents.once('did-finish-load', () => {
    // The window can be closed before the toolbar has finished loading.
    if (win.isDestroyed()) return;
    host.layout();
    win.show();
    pushState();
    // Downloads that were running when the browser closed go on where they stopped.
    const resumed = settings.data.resumeDownloads ? downloads.resumeSaved() : 0;
    downloads.pump(); // links added to the queue last time
    if (resumed) notify(`Picking up ${resumed} download${resumed === 1 ? '' : 's'} from last time.`);
    else if (savedDownloads) notify(`${savedDownloads} unfinished download${savedDownloads === 1 ? ' is' : 's are'} paused on the Downloads page.`);
  });

  return {
    app, host, tabs, recorder, settings, history, downloads, recordingsIndex, zoom,
    ui, indicator, find, win, idle, actions, saveSession, stopCapture, updates, bookmarkIcons, videoFinder, whenDone,
    permissionLog, certificates, cookieClock, sessions, memorySaver, memory, darkPages, readAloud, speechStore, speech, player,
  };
}

module.exports = { start, prepare };
