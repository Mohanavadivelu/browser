'use strict';

const { EventEmitter } = require('node:events');
const { contentPreferences, uiPreferences } = require('./sandbox/web-preferences');
const {
  attachNavigationGuards, isAllowedUrl, resolveInput, internalUrl,
} = require('./security/navigation');
const { isCertificateError } = require('./security/certificates');
const { appUrl, isAppUrl } = require('./app-scheme');
const { BlockedLog } = require('./blocker');
const { isLive } = require('./live');
const { snapRatio } = require('./split-view');

const MAX_CLOSED = 25;
// The shield's count of blocked requests is passed on at most this often.
const BLOCKED_CHANGE_MS = 1000;
// Tab groups: a name and one of these colours.
const { GROUP_COLORS } = require('./storage/settings');
const MAX_GROUP_NAME = 60;
// An isolated world for asking a page, before it sleeps, whether something was typed into it,
// and where it is scrolled to (to put it back there when it wakes).
const SLEEP_CHECK_WORLD = 1210;
const TYPED_CHECK = `(() => {
  const at = { x: Math.round(window.scrollX), y: Math.round(window.scrollY) };
  for (const field of document.querySelectorAll('input, textarea')) {
    if (field.type === 'hidden' || field.type === 'submit' || field.type === 'button') continue;
    if (field.type === 'checkbox' || field.type === 'radio' ? field.checked !== field.defaultChecked : field.value !== field.defaultValue) return { typed: true, ...at };
  }
  for (const box of document.querySelectorAll('[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]')) {
    if (box.textContent.trim()) return { typed: true, ...at };
  }
  return { typed: false, ...at };
})()`;

// One sandboxed view per tab. Regular tabs share a saved profile; private tabs are isolated.
// "Internal" tabs show the app's own History / Downloads / Recordings / Settings pages.
class TabManager extends EventEmitter {
  constructor({
    host, sessions, newTabPage, warningPage, crashedPage = 'crashed.html', libraryPage, preloadPath, zoom,
    getEngine, getHome, onBlocked, onInput, fetchFavicon = require('./favicons').fetchFavicon,
    canFetchFavicon = () => true,
    getNewTabTiles = () => null, onNewTabHide = () => {}, WebContentsView,
  }) {
    super();
    this.WebContentsView = WebContentsView ?? null;
    this.fetchFavicon = fetchFavicon;
    this.canFetchFavicon = canFetchFavicon;
    this.host = host;
    this.sessions = sessions;
    this.newTabPage = newTabPage;
    this.warningPage = warningPage;
    this.crashedPage = crashedPage;
    // The new tab page's tiles ({ top, bookmarks }), and hiding one the user removed.
    this.getNewTabTiles = getNewTabTiles;
    this.onNewTabHide = onNewTabHide;
    this.libraryPage = libraryPage;
    this.preloadPath = preloadPath;
    this.zoom = zoom;
    this.getEngine = getEngine;
    this.getHome = getHome;
    this.onBlocked = onBlocked;
    this.onInput = onInput;
    this.tabs = new Map();
    this.order = [];
    this.groups = new Map();
    this.nextGroupId = 1;
    // Split tabs: two tabs shown side by side ({ id, left, right, ratio, focused }). The two
    // sit next to each other in `order`, left first, and move, group and close as one.
    this.splits = new Map();
    this.nextSplitId = 1;
    // Regular web pages closed recently, newest last, for "Reopen closed tab". Private tabs
    // are never kept.
    this.closed = [];
    this.activeId = null;
    this.nextId = 1;
  }

  create({ url, isPrivate = false, activate = true, index, pinned = false } = {}) {
    const id = this.nextId++;
    const view = this.newWebView(id, isPrivate);
    const tab = {
      id, view, isPrivate, kind: 'web', title: '', favicon: '', loading: false,
      pinned: pinned && !isPrivate, groupId: null, splitId: null, sleeping: null, inactiveSince: Date.now(),
    };
    // Pinned tabs stay together at the start of the strip; others come after them.
    const pinnedCount = this.pinnedCount();
    let place = tab.pinned ? pinnedCount : Math.max(pinnedCount, Math.min(index ?? this.order.length, this.order.length));
    if (!tab.pinned && index !== undefined) {
      const before = this.tabs.get(this.order[place - 1]);
      const after = this.tabs.get(this.order[place]);
      if (before?.splitId && before.splitId === after?.splitId) place += 1;
      const beforeGroup = this.tabs.get(this.order[place - 1])?.groupId;
      const afterGroup = this.tabs.get(this.order[place])?.groupId;
      if (beforeGroup && beforeGroup === afterGroup) {
        while (place < this.order.length && this.tabs.get(this.order[place])?.groupId === beforeGroup) place += 1;
      }
    }
    this.register(tab, place);
    this.normalizeSplits();
    this.wireCommon(tab);
    this.wireWeb(tab);
    this.emit('created', tab);

    if (url && isAllowedUrl(url)) view.webContents.loadURL(url).catch(() => {});
    else this.loadNewTabPage(view.webContents, tab.isPrivate);

    if (activate || this.activeId === null) this.activate(id);
    this.emit('change');
    return tab;
  }

  createView(options) {
    const View = this.WebContentsView ?? require('electron').WebContentsView;
    return new View(options);
  }

  newWebView(id, isPrivate) {
    const partition = this.sessions.partitionFor(id, isPrivate);
    this.sessions.ensure(partition, isPrivate ? 'private' : 'web');
    const view = this.createView({ webPreferences: contentPreferences(partition) });
    view.setBackgroundColor('#ffffff');
    view.setVisible(false);
    return view;
  }

  pinnedCount() {
    return this.order.filter((id) => this.tabs.get(id)?.pinned).length;
  }

  loadNewTabPage(contents, isPrivate = false) {
    const query = { engine: this.getEngine() };
    const tiles = this.getNewTabTiles(isPrivate);
    if (tiles) query.tiles = JSON.stringify(tiles);
    contents.loadURL(appUrl(this.newTabPage, { query })).catch(() => {});
  }

  register(tab, index = this.order.length) {
    this.tabs.set(tab.id, tab);
    this.order.splice(Math.max(0, Math.min(index, this.order.length)), 0, tab.id);
    this.host.addContentView(tab.view);
  }

  // Opens (or switches the existing internal tab to) one of the app's own pages.
  openInternal(page) {
    const existing = [...this.tabs.values()].find((tab) => tab.kind === 'internal');
    if (existing) {
      existing.page = page;
      if (isLive(existing.view?.webContents)) existing.view.webContents.send('library:show', page);
      this.activate(existing.id);
      return existing;
    }
    const id = this.nextId++;
    const view = this.createView({ webPreferences: uiPreferences(this.preloadPath) });
    view.setBackgroundColor('#1a1b1e');
    view.setVisible(false);
    const tab = { id, view, isPrivate: false, kind: 'internal', page, title: '', favicon: '', loading: false, groupId: null };
    this.register(tab);
    this.wireCommon(tab);

    // These pages have the app bridge, so they must never leave the app's own files.
    const contents = view.webContents;
    contents.on('will-navigate', (event) => event.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.loadURL(appUrl(this.libraryPage, { hash: page })).catch(() => {});
    this.activate(id);
    this.emit('change');
    return tab;
  }

  abortFavicon(tab) {
    if (tab?.faviconAbort) {
      tab.faviconAbort.abort();
      tab.faviconAbort = null;
    }
  }

  wireCommon(tab) {
    const contents = tab.view.webContents;
    const changed = () => this.emit('change');
    this.onInput(contents);
    // A page can close its own tab (window.close() in a sign-in popup, say): the tab goes too,
    // or it would stay listed with no page behind it. Not while the window itself is closing.
    // (Not when the browser closed the page itself to put the tab to sleep: the tab has no view
    // then. The view is compared, as a closed page's view no longer holds it.)
    const view = tab.view;
    contents.once('destroyed', () => {
      if (!this.shuttingDown && this.tabs.get(tab.id) === tab && tab.view === view) this.close(tab.id);
    });

    contents.on('did-start-loading', () => { tab.loading = true; changed(); });
    contents.on('did-stop-loading', () => { tab.loading = false; changed(); });
    contents.on('page-title-updated', (_event, title) => {
      tab.title = title;
      this.emit('titled', tab, contents.getURL(), title);
      changed();
    });
    // The icon is fetched here, through the tab's own session, and passed on as a data: URL.
    contents.on('page-favicon-updated', (_event, favicons) => {
      this.abortFavicon(tab);
      const pageUrl = contents.getURL();
      const source = favicons.find((icon) => isAllowedUrl(icon)) ?? '';
      tab.faviconSource = source;
      if (!source) {
        tab.favicon = '';
        changed();
        return;
      }
      const abort = new AbortController();
      tab.faviconAbort = abort;
      this.fetchFavicon(contents.session, source, {
        signal: abort.signal,
        pageUrl,
        shouldFetch: (iconUrl) => this.canFetchFavicon(iconUrl, pageUrl, tab),
      }).then((dataUrl) => {
        if (tab.faviconAbort !== abort || tab.faviconSource !== source || !isLive(contents) || contents.getURL() !== pageUrl) return;
        tab.faviconAbort = null;
        tab.favicon = dataUrl;
        if (dataUrl) this.emit('favicon', tab, pageUrl, dataUrl);
        changed();
      });
    });
    contents.on('audio-state-changed', changed);
    // A page's own full screen (a video) fills the whole window, even from one side of a split.
    contents.on('enter-html-full-screen', () => this.host.setHtmlFullscreen(true, tab.view));
    contents.on('leave-html-full-screen', () => this.host.setHtmlFullscreen(false, tab.view));
    contents.on('render-process-gone', (_event, details) => {
      console.error(`Tab ${tab.id} renderer gone: ${details.reason}`);
      // The browser's own pages (History, Settings...) simply load again.
      if (tab.kind === 'internal' && details.reason !== 'clean-exit' && !this.shuttingDown && isLive(contents)) contents.reload();
    });
  }

  // A web page that crashed shows the crash page in its tab, with the page's own address kept in
  // the address bar. Reload and Close tab on it set the crash page's #hash (it has no bridge to
  // the browser); only the crash page itself can do that, so no web page can close a tab this way.
  isCrashPage(url) {
    return isAppUrl(url) && new URL(url).pathname === `/${this.crashedPage}`;
  }

  tabUrl(tab) {
    if (!tab) return '';
    if (tab.sleeping) return tab.sleeping.url;
    const contents = tab.view?.webContents;
    if (!isLive(contents)) return tab.crashed?.url ?? '';
    const url = contents.getURL();
    if (tab.crashed && this.isCrashPage(url)) return tab.crashed.url;
    return url;
  }

  showCrash(tab, reason) {
    const contents = tab.view.webContents;
    if (this.shuttingDown || !isLive(contents)) return;
    if (this.host.htmlFullscreenView === tab.view) this.host.setHtmlFullscreen(false, tab.view);
    const current = contents.getURL();
    // A crash of the crash page (or of a page not loaded yet) keeps what is known already.
    const url = this.isCrashPage(current) ? tab.crashed?.url ?? '' : current;
    tab.crashed = { url: isAllowedUrl(url) ? url : '', reason };
    tab.loading = false;
    contents.loadURL(appUrl(this.crashedPage, { query: { url: tab.crashed.url, reason } })).catch(() => {});
    this.emit('crashed', tab, tab.crashed);
    this.emit('change');
  }

  wireWeb(tab) {
    const contents = tab.view.webContents;
    const changed = () => this.emit('change');

    attachNavigationGuards(contents, {
      openInNewTab: (url, options = {}) => this.create({ url, isPrivate: tab.isPrivate, activate: options.activate ?? true }),
      onBlocked: this.onBlocked,
    });
    contents.on('render-process-gone', (_event, details) => {
      if (details.reason !== 'clean-exit') this.showCrash(tab, details.reason);
    });
    contents.on('did-navigate', (_event, url) => {
      if (!this.isCrashPage(url)) tab.crashed = null;
      this.abortFavicon(tab);
      tab.favicon = '';
      tab.faviconSource = '';
      tab.blocked = 0; // a new page: count and list its own blocked requests
      tab.blockedLog?.clear();
      this.zoom?.apply(tab);
      this.emit('navigated', tab, url);
      changed();
    });
    contents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
      // The new tab page's × on a tile sets #hide=<address> on itself: the tile stays hidden. Only
      // the new tab page can do that (a web page can't change another page's address).
      if (isMainFrame && !tab.isPrivate && isAppUrl(url) && new URL(url).pathname === `/${this.newTabPage}`) {
        this.onNewTabHide(new URL(url).hash);
        return;
      }
      if (isMainFrame && tab.crashed && this.isCrashPage(url)) {
        const action = new URL(url).hash;
        if (action === '#close') setImmediate(() => this.close(tab.id));
        else if ((action === '#reload' || action.startsWith('#reload-')) && tab.crashed.url) contents.loadURL(tab.crashed.url).catch(() => {});
        return;
      }
      if (isMainFrame) {
        this.zoom?.apply(tab);
        this.emit('navigated', tab, url, { inPage: true });
      }
      changed();
    });
    contents.on('did-fail-load', (_event, code, _description, url, isMainFrame) => {
      if (isMainFrame && isCertificateError(code)) {
        contents.loadURL(appUrl(this.warningPage, { query: { url, code: String(code) } })).catch(() => {});
      }
    });
    contents.on('zoom-changed', (_event, direction) => {
      this.zoom?.change(tab, direction === 'in' ? 1 : -1);
      changed();
    });
    contents.on('found-in-page', (_event, result) => this.emit('found', tab, result));
    // Clicking into the other side of a split makes it the side in use.
    contents.on('focus', () => {
      if (tab.splitId && this.activeId !== tab.id && this.splitPartner(tab.id)?.id === this.activeId) this.activate(tab.id);
    });
  }

  // The window is closing: its pages are closed with it, and their tabs are no longer replaced.
  shutdown() {
    this.shuttingDown = true;
  }

  get active() {
    return this.tabs.get(this.activeId) ?? null;
  }

  internalContents() {
    return [...this.tabs.values()]
      .filter((tab) => tab.kind === 'internal' && isLive(tab.view?.webContents))
      .map((tab) => tab.view.webContents);
  }

  activate(id) {
    const tab = this.tabs.get(id);
    if (!tab) return;
    if (tab.sleeping) this.wake(tab);
    // A tab of a split shows the other side too.
    const partner = this.splitPartner(id);
    if (partner?.sleeping) this.wake(partner);
    const previous = this.tabs.get(this.activeId);
    const prevPartner = previous ? this.splitPartner(previous.id) : null;
    const now = Date.now();
    if (previous && previous !== tab && previous !== partner) previous.inactiveSince = now;
    if (prevPartner && prevPartner !== tab && prevPartner !== partner) prevPartner.inactiveSince = now;
    tab.inactiveSince = null;
    if (partner) partner.inactiveSince = null;
    // A tab in a collapsed group opens the group.
    const group = tab.groupId ? this.groups.get(tab.groupId) : null;
    if (group?.collapsed) group.collapsed = false;
    this.activeId = id;
    const split = this.splitOf(id);
    if (split) split.focused = split.left === id ? 'left' : 'right';
    for (const other of this.tabs.values()) other.view?.setVisible(other === tab || other === partner);
    this.showSplit();
    if (isLive(tab.view?.webContents)) tab.view.webContents.focus();
    this.emit('activated', id);
    this.emit('change');
  }

  activateRelative(step) {
    if (this.order.length < 2) return;
    const index = this.order.indexOf(this.activeId);
    this.activate(this.order[(index + step + this.order.length) % this.order.length]);
  }

  close(id) {
    const tab = this.tabs.get(id);
    if (!tab) return;
    // Closing one side of a split leaves the other as a tab of its own, shown if this one was.
    const partner = this.splitPartner(id);
    if (partner) this.unsplit(id, { keepShown: true });
    const index = this.order.indexOf(id);
    const contents = tab.view?.webContents;
    const alive = isLive(contents);
    const url = this.tabUrl(tab);
    if (tab.kind === 'web' && !tab.isPrivate && isAllowedUrl(url)) {
      this.closed.push({ url, index });
      if (this.closed.length > MAX_CLOSED) this.closed.shift();
    }
    this.abortFavicon(tab);
    this.order.splice(index, 1);
    this.tabs.delete(id);
    if (tab.view) this.host.removeContentView(tab.view);
    if (alive) contents.close();
    if (tab.groupId) this.dropEmptyGroup(tab.groupId);
    if (tab.isPrivate) this.sessions.releasePrivate(id).catch((error) => console.error(error));
    this.emit('closed', tab);

    if (this.order.length === 0) {
      this.activeId = null;
      this.create();
      return;
    }
    if (this.activeId === id) this.activate(partner && this.tabs.has(partner.id) ? partner.id : this.order[Math.min(index, this.order.length - 1)]);
    this.emit('change');
  }

  // Opens the most recently closed regular page again, where its tab was. Null if none is left.
  reopenClosed() {
    const last = this.closed.pop();
    return last ? this.create({ url: last.url, index: last.index }) : null;
  }

  // Moves a tab to another place in the tab strip: pinned tabs within the pinned block, others
  // after it. Dropped between two tabs of a group, a tab joins it; dragged away from its own
  // group, it leaves it.
  // A split moves as one: `index` is then a place among the tabs other than its two.
  move(id, index) {
    if (!this.tabs.has(id)) return false;
    const split = this.splitOf(id);
    const ids = split ? [split.left, split.right] : [id];
    const tab = this.tabs.get(ids[0]);
    this.order = this.order.filter((other) => !ids.includes(other));
    const pinnedCount = this.pinnedCount();
    const low = tab.pinned ? 0 : pinnedCount;
    const high = tab.pinned ? pinnedCount : this.order.length;
    let at = Math.max(low, Math.min(index, high));
    if (!tab.pinned) {
      const before = this.tabs.get(this.order[at - 1]);
      const after = this.tabs.get(this.order[at]);
      if (before?.splitId && before.splitId === after?.splitId) at += 1;
      if (tab.kind !== 'web') {
        const beforeGroup = this.tabs.get(this.order[at - 1])?.groupId;
        const afterGroup = this.tabs.get(this.order[at])?.groupId;
        if (beforeGroup && beforeGroup === afterGroup) {
          while (at < this.order.length && this.tabs.get(this.order[at])?.groupId === beforeGroup) at += 1;
        }
      }
    }
    this.order.splice(at, 0, ...ids);
    if (!tab.pinned) this.followNeighbours(tab);
    this.normalizeSplits();
    this.emit('change');
    return true;
  }

  followNeighbours(tab) {
    if (tab.kind !== 'web') return;
    const at = this.order.indexOf(tab.id);
    // A split's neighbour after it is the one after its right side.
    const end = tab.splitId ? this.order.indexOf(this.splitPartner(tab.id)?.id ?? tab.id) : at;
    const before = this.tabs.get(this.order[at - 1])?.groupId ?? null;
    const after = this.tabs.get(this.order[Math.max(at, end) + 1])?.groupId ?? null;
    if (before && before === after) {
      const old = tab.groupId;
      tab.groupId = before;
      if (old && old !== before) this.dropEmptyGroup(old);
    } else if (tab.groupId && before !== tab.groupId && after !== tab.groupId) {
      const old = tab.groupId;
      tab.groupId = null;
      this.dropEmptyGroup(old);
    }
  }

  // ---------- Pinned tabs ----------
  // Small, at the start of the strip, kept for the next start; only regular web tabs.
  pin(id, pinned) {
    const tab = this.tabs.get(id);
    // A tab of a split is separated first (from its menu) before it can be pinned.
    if (!tab || tab.kind !== 'web' || tab.isPrivate || tab.pinned === pinned || tab.splitId) return false;
    const from = this.order.indexOf(id);
    this.order.splice(from, 1);
    if (pinned && tab.groupId) {
      const old = tab.groupId;
      tab.groupId = null;
      this.dropEmptyGroup(old);
    }
    tab.pinned = pinned;
    // Pinned: last of the pinned block. Unpinned: first after it.
    this.order.splice(this.pinnedCount(), 0, id);
    this.emit('pinned', tab);
    this.emit('change');
    return true;
  }

  // The pinned tabs' addresses, in order, for the next start.
  pinnedUrls() {
    return this.order.map((id) => this.tabs.get(id))
      .filter((tab) => tab.pinned && (tab.sleeping || tab.crashed || isLive(tab.view?.webContents)))
      .map((tab) => this.tabUrl(tab))
      .filter((url) => isAllowedUrl(url));
  }

  // ---------- Tab groups ----------
  // A group's tabs always sit next to each other. A group with no tabs left goes away.
  groupMembers(groupId) {
    return this.order.filter((id) => this.tabs.get(id)?.groupId === groupId);
  }

  newGroup(tabId, { name = '', color } = {}) {
    tabId = this.splitLead(tabId);
    const tab = this.tabs.get(tabId);
    if (!tab || tab.kind !== 'web' || tab.pinned) return null;
    const used = new Set([...this.groups.values()].map((group) => group.color));
    const id = `g${this.nextGroupId++}`;
    const group = {
      id,
      name: String(name).trim().slice(0, MAX_GROUP_NAME),
      color: GROUP_COLORS.includes(color) ? color : GROUP_COLORS.find((choice) => !used.has(choice)) ?? GROUP_COLORS[0],
      collapsed: false,
    };
    this.groups.set(id, group);
    const old = tab.groupId;
    const ids = this.unitOf(tabId);
    if (old) {
      const remaining = this.groupMembers(old).filter((memberId) => !ids.includes(memberId));
      if (remaining.length > 0) {
        this.order = this.order.filter((otherId) => !ids.includes(otherId));
        this.order.splice(this.order.indexOf(remaining.at(-1)) + 1, 0, ...ids);
      }
    }
    for (const memberId of ids) this.tabs.get(memberId).groupId = id;
    this.normalizeSplits();
    if (old) this.dropEmptyGroup(old);
    this.emit('change');
    return id;
  }

  // Puts the tab at the end of the group.
  addToGroup(tabId, groupId) {
    tabId = this.splitLead(tabId);
    const tab = this.tabs.get(tabId);
    if (!tab || tab.kind !== 'web' || tab.pinned || !this.groups.has(groupId) || tab.groupId === groupId) return false;
    const old = tab.groupId;
    const ids = this.unitOf(tabId);
    this.order = this.order.filter((id) => !ids.includes(id));
    const members = this.groupMembers(groupId);
    this.order.splice(this.order.indexOf(members.at(-1)) + 1, 0, ...ids);
    for (const id of ids) this.tabs.get(id).groupId = groupId;
    if (old) this.dropEmptyGroup(old);
    this.emit('change');
    return true;
  }

  // Takes the tab out, just after the group.
  removeFromGroup(tabId) {
    tabId = this.splitLead(tabId);
    const tab = this.tabs.get(tabId);
    const groupId = tab?.groupId;
    if (!groupId) return false;
    const ids = this.unitOf(tabId);
    const orig = this.order.indexOf(ids[0]);
    this.order = this.order.filter((id) => !ids.includes(id));
    for (const id of ids) this.tabs.get(id).groupId = null;
    const members = this.groupMembers(groupId);
    const at = members.length ? this.order.indexOf(members.at(-1)) + 1 : orig;
    this.order.splice(at, 0, ...ids);
    this.dropEmptyGroup(groupId);
    this.emit('change');
    return true;
  }

  updateGroup(groupId, { name, color, collapsed } = {}) {
    const group = this.groups.get(groupId);
    if (!group) return false;
    if (typeof name === 'string') group.name = name.trim().slice(0, MAX_GROUP_NAME);
    if (GROUP_COLORS.includes(color)) group.color = color;
    if (typeof collapsed === 'boolean') {
      group.collapsed = collapsed;
      // The page shown can't be hidden: another tab outside the group takes over.
      if (collapsed && this.tabs.get(this.activeId)?.groupId === groupId) {
        const outside = this.order.find((id) => this.tabs.get(id).groupId !== groupId);
        if (outside) this.activate(outside);
        else group.collapsed = false;
      }
    }
    this.emit('change');
    return true;
  }

  ungroup(groupId) {
    if (!this.groups.has(groupId)) return false;
    for (const tab of this.tabs.values()) if (tab.groupId === groupId) tab.groupId = null;
    this.groups.delete(groupId);
    this.emit('change');
    return true;
  }

  closeGroup(groupId) {
    const members = this.groupMembers(groupId);
    if (members.length === 0) return 0;
    const memberSet = new Set(members);
    if (memberSet.has(this.activeId)) {
      const outside = this.order.find((id) => !memberSet.has(id));
      if (outside) this.activate(outside);
    }
    // Close inactive members first so closing the active tab never wakes another member of the group.
    const ordered = [...members].sort((a, b) => (a === this.activeId ? 1 : b === this.activeId ? -1 : 0));
    for (const id of ordered) this.close(id);
    return members.length;
  }

  dropEmptyGroup(groupId) {
    if (this.groupMembers(groupId).length === 0) this.groups.delete(groupId);
  }

  groupsSnapshot() {
    return [...this.groups.values()].map((group) => ({ ...group, count: this.groupMembers(group.id).length }));
  }

  // Groups from a saved session: { name, color, collapsed, tabs: [tab ids] }.
  restoreGroups(saved) {
    for (const entry of saved) {
      const ids = entry.tabs.filter((id) => this.tabs.get(id)?.kind === 'web' && !this.tabs.get(id).pinned);
      if (ids.length === 0) continue;
      const groupId = this.newGroup(ids[0], entry);
      for (const id of ids.slice(1)) this.addToGroup(id, groupId);
      if (entry.collapsed) this.updateGroup(groupId, { collapsed: true });
    }
  }

  // ---------- Sleeping tabs ----------
  // A sleeping tab has no page: its process is closed, which frees its memory. Its history
  // (with each page's scroll position and form values), title, icon, zoom and muting are kept,
  // and it wakes where it was when it is shown again.
  async canSleep(id, { isBusy = () => false } = {}) {
    const tab = this.tabs.get(id);
    if (!tab || tab.kind !== 'web' || tab.sleeping || tab.pinned || tab.crashed || this.isShown(id)) return false;
    const contents = tab.view?.webContents;
    if (!isLive(contents) || contents.isLoading() || contents.isCurrentlyAudible() || isBusy(tab)) return false;
    if (!/^https?:/i.test(contents.getURL())) return false;
    return this.pageCanSleep(id);
  }

  // Whether the page in tab `id` has nothing typed into it and not sent (never risked); notes
  // where it is scrolled to, for when it wakes.
  async pageCanSleep(id) {
    const tab = this.tabs.get(id);
    const contents = tab?.view?.webContents;
    if (!isLive(contents)) return false;
    try {
      const page = await contents.executeJavaScriptInIsolatedWorld(SLEEP_CHECK_WORLD, [{ code: TYPED_CHECK }]);
      if (page?.typed !== false) return false;
      tab.scrolledTo = { x: Number(page.x) || 0, y: Number(page.y) || 0 };
      return true;
    } catch {
      return false;
    }
  }

  sleep(id) {
    const tab = this.tabs.get(id);
    const contents = tab?.view?.webContents;
    if (!tab || tab.kind !== 'web' || tab.sleeping || tab.pinned || tab.crashed || this.isShown(id) || !isLive(contents)) return false;
    const url = contents.getURL();
    if (!/^https?:/i.test(url)) return false;
    const history = contents.navigationHistory;
    const contentsId = contents.id;
    tab.sleeping = {
      entries: history.getAllEntries(),
      index: history.getActiveIndex(),
      url,
      zoom: contents.getZoomFactor(),
      muted: contents.isAudioMuted(),
      scroll: tab.scrolledTo ?? null,
      since: Date.now(),
    };
    const { view } = tab;
    this.abortFavicon(tab);
    tab.view = null; // before the page goes, so its closing doesn't close the tab
    this.host.removeContentView(view);
    contents.close();
    this.emit('slept', tab, contentsId);
    this.emit('change');
    return true;
  }

  wake(tab) {
    const { entries, index, url, zoom, muted, scroll } = tab.sleeping;
    const view = this.newWebView(tab.id, tab.isPrivate);
    tab.view = view;
    tab.sleeping = null;
    tab.loading = true;
    this.host.addContentView(view);
    this.wireCommon(tab);
    this.wireWeb(tab);
    this.emit('created', tab);
    const contents = view.webContents;
    contents.setAudioMuted(muted);
    contents.setZoomFactor(zoom);
    contents.navigationHistory.restore({ entries, index }).catch(() => contents.loadURL(url).catch(() => {}));
    // Chromium puts the page back where it was when it can; when it comes back at the top, the
    // place noted before it slept is used.
    if (scroll && (scroll.x || scroll.y)) {
      contents.once('did-finish-load', () => {
        if (!isLive(contents)) return;
        contents.executeJavaScriptInIsolatedWorld(SLEEP_CHECK_WORLD, [{
          code: `if (window.scrollX === 0 && window.scrollY === 0) window.scrollTo(${scroll.x}, ${scroll.y})`,
        }]).catch(() => {});
      });
    }
    this.emit('woke', tab);
  }

  // One more ad or tracker request blocked in the tab showing `contentsId`; `request` (url,
  // resourceType, kind) goes into the tab's list for the shield's panel.
  countBlocked(contentsId, request) {
    for (const tab of this.tabs.values()) {
      const contents = tab.view?.webContents;
      if (!contents || contents.isDestroyed() || contents.id !== contentsId) continue;
      tab.blocked = (tab.blocked ?? 0) + 1;
      if (request) (tab.blockedLog ??= new BlockedLog()).add(request);
      // A page that plays a video sends trackers' requests every few seconds, for hours: the
      // shield's count is told at most once a BLOCKED_CHANGE_MS, not once per request.
      if (!this.blockedChangeTimer) {
        this.blockedChangeTimer = setTimeout(() => {
          this.blockedChangeTimer = null;
          this.emit('change');
        }, BLOCKED_CHANGE_MS);
        this.blockedChangeTimer.unref?.();
      }
      return;
    }
  }

  toggleMute(id) {
    const tab = this.tabs.get(id);
    if (tab?.sleeping) {
      tab.sleeping.muted = !tab.sleeping.muted;
      this.emit('change');
      return tab.sleeping.muted;
    }
    const contents = tab?.view?.webContents;
    if (!contents || contents.isDestroyed()) return null;
    contents.setAudioMuted(!contents.isAudioMuted());
    this.emit('change');
    return contents.isAudioMuted();
  }

  // Address-bar input: internal pages open in their own tab; web addresses never load inside
  // an internal tab (those have the app bridge), so they open a new regular tab instead.
  navigate(input) {
    const resolved = resolveInput(input, this.getEngine());
    if (!resolved.ok) {
      this.onBlocked(String(input), resolved.reason);
      return resolved;
    }
    if (resolved.internal) this.openInternal(resolved.internal);
    else this.open(resolved.url);
    return resolved;
  }

  open(url) {
    const tab = this.active;
    if (!tab || tab.kind === 'internal' || !isLive(tab.view?.webContents)) this.create({ url });
    else tab.view.webContents.loadURL(url).catch(() => {});
  }

  goHome() {
    const home = this.getHome();
    if (home) {
      this.open(home);
      return;
    }
    const tab = this.active;
    if (!tab || tab.kind === 'internal' || !isLive(tab.view?.webContents)) this.create();
    else this.loadNewTabPage(tab.view.webContents, tab.isPrivate);
  }

  back() {
    const contents = this.active?.view?.webContents;
    if (!isLive(contents)) return;
    const history = contents.navigationHistory;
    if (history?.canGoBack()) history.goBack();
  }

  forward() {
    const contents = this.active?.view?.webContents;
    if (!isLive(contents)) return;
    const history = contents.navigationHistory;
    if (history?.canGoForward()) history.goForward();
  }

  reload() {
    const tab = this.active;
    const contents = tab?.view?.webContents;
    if (!isLive(contents)) return;
    if (tab.crashed && this.isCrashPage(contents.getURL()) && tab.crashed.url) {
      contents.loadURL(tab.crashed.url).catch(() => {});
      return;
    }
    contents.reload();
  }

  // Reloads without the cache, like Ctrl+Shift+R in other browsers.
  reloadIgnoringCache() {
    const tab = this.active;
    const contents = tab?.view?.webContents;
    if (!isLive(contents)) return;
    if (tab.crashed && this.isCrashPage(contents.getURL()) && tab.crashed.url) {
      contents.loadURL(tab.crashed.url).catch(() => {});
      return;
    }
    contents.reloadIgnoringCache();
  }

  stop() {
    const contents = this.active?.view?.webContents;
    if (isLive(contents)) contents.stop();
  }

  snapshot() {
    return this.order.map((id) => {
      const tab = this.tabs.get(id);
      if (tab.sleeping) return this.sleepingSnapshot(tab);
      const contents = tab.view?.webContents;
      const internal = tab.kind === 'internal';
      if (!isLive(contents)) {
        const url = this.tabUrl(tab);
        return {
          id,
          kind: tab.kind,
          title: tab.title || (internal ? 'Simple Browser' : url || 'New tab'),
          url: internal ? internalUrl(tab.page) : isAppUrl(url) ? '' : url,
          crashed: Boolean(tab.crashed),
          favicon: tab.favicon,
          loading: false,
          isPrivate: tab.isPrivate,
          zoom: 1,
          blocked: tab.blocked ?? 0,
          audible: false,
          muted: false,
          canGoBack: false,
          canGoForward: false,
          pinned: Boolean(tab.pinned),
          groupId: tab.groupId ?? null,
          split: this.splitInfo(id),
          sleeping: false,
          readerable: false,
        };
      }
      const url = contents.getURL();
      // A crashed page's tab shows the page's address, not the crash page's.
      const crashed = Boolean(tab.crashed) && this.isCrashPage(url);
      return {
        id,
        kind: tab.kind,
        title: tab.title || (internal ? 'Simple Browser' : isAppUrl(url) ? 'New tab' : url),
        url: internal ? internalUrl(tab.page) : crashed ? tab.crashed.url : isAppUrl(url) ? '' : url,
        crashed,
        favicon: tab.favicon,
        loading: tab.loading,
        isPrivate: tab.isPrivate,
        zoom: Math.round(contents.getZoomFactor() * 100) / 100,
        blocked: tab.blocked ?? 0,
        audible: contents.isCurrentlyAudible(),
        muted: contents.isAudioMuted(),
        canGoBack: contents.navigationHistory.canGoBack(),
        canGoForward: contents.navigationHistory.canGoForward(),
        pinned: Boolean(tab.pinned),
        groupId: tab.groupId ?? null,
        split: this.splitInfo(id),
        sleeping: false,
        readerable: Boolean(tab.readerable) && !crashed,
      };
    });
  }

  sleepingSnapshot(tab) {
    const { url, zoom, muted, index, entries } = tab.sleeping;
    return {
      id: tab.id,
      kind: tab.kind,
      title: tab.title || url,
      url,
      crashed: false,
      favicon: tab.favicon,
      loading: false,
      isPrivate: tab.isPrivate,
      zoom: Math.round(zoom * 100) / 100,
      blocked: tab.blocked ?? 0,
      audible: false,
      muted,
      canGoBack: index > 0,
      canGoForward: index < entries.length - 1,
      pinned: Boolean(tab.pinned),
      groupId: tab.groupId ?? null,
      split: this.splitInfo(tab.id),
      sleeping: true,
      readerable: false,
    };
  }

  // Open regular web pages, for restoring the session on the next start.
  sessionSnapshot() {
    const urls = [];
    let active = 0;
    const grouped = new Map(); // group id -> indexes into urls
    const placeOf = new Map(); // tab id -> index into urls
    for (const id of this.order) {
      const tab = this.tabs.get(id);
      if (tab.kind !== 'web' || tab.isPrivate || tab.pinned) continue;
      // A page already closed (the window going) has nothing to keep.
      if (!tab.sleeping && !tab.crashed && !isLive(tab.view?.webContents)) continue;
      const url = this.tabUrl(tab);
      if (!isAllowedUrl(url)) continue;
      if (id === this.activeId) active = urls.length;
      if (tab.groupId) {
        if (!grouped.has(tab.groupId)) grouped.set(tab.groupId, []);
        grouped.get(tab.groupId).push(urls.length);
      }
      placeOf.set(id, urls.length);
      urls.push(url);
    }
    const groups = [...grouped].map(([groupId, tabs]) => {
      const { name, color, collapsed } = this.groups.get(groupId);
      return { name, color, collapsed, tabs };
    });
    // A split is kept when both its sides are.
    const splits = [...this.splits.values()]
      .filter((split) => placeOf.has(split.left) && placeOf.has(split.right))
      .map((split) => ({ tabs: [placeOf.get(split.left), placeOf.get(split.right)], ratio: split.ratio, focused: split.focused }));
    return { urls, active, groups, splits };
  }

  // ---------- Split tabs ----------
  splitOf(id) {
    const splitId = this.tabs.get(id)?.splitId;
    return splitId ? this.splits.get(splitId) ?? null : null;
  }

  // The other side of a split, or null.
  splitPartner(id) {
    const split = this.splitOf(id);
    if (!split) return null;
    return this.tabs.get(split.left === id ? split.right : split.left) ?? null;
  }

  // The left side of a split for either of its tabs (it stands for the pair in the strip).
  splitLead(id) {
    return this.splitOf(id)?.left ?? id;
  }

  unitOf(id) {
    const split = this.splitOf(id);
    return split ? [split.left, split.right] : [id];
  }

  // Whether the tab's page is on screen: the active tab, or the other side of its split.
  isShown(id) {
    return id === this.activeId || this.splitPartner(id)?.id === this.activeId;
  }

  splitInfo(id) {
    const split = this.splitOf(id);
    return split ? { id: split.id, side: split.left === id ? 'left' : 'right' } : null;
  }

  splitsSnapshot() {
    return [...this.splits.values()].map(({ id, left, right, ratio, focused }) => ({ id, left, right, ratio, focused }));
  }

  // Whether a tab may be one side of a split: a web page, not pinned, not split already.
  canSplit(tab) {
    return Boolean(tab) && tab.kind === 'web' && !tab.pinned && !tab.splitId;
  }

  // Shows `otherId` (or, with null, a new tab) beside `id`, on the `side` given (`other` goes
  // there), and makes it the side in use. Both must be web tabs, not pinned, and both private or
  // both not. Returns the split's id, or null.
  split(id, otherId = null, { side = 'right', activate = true, ratio = 0.5 } = {}) {
    const tab = this.tabs.get(id);
    if (!this.canSplit(tab) || otherId === id) return null;
    let other;
    if (otherId === null) {
      other = this.create({ isPrivate: tab.isPrivate, activate: false, index: this.order.indexOf(id) + 1 });
    } else {
      other = this.tabs.get(otherId);
      if (!this.canSplit(other) || other.isPrivate !== tab.isPrivate) return null;
    }
    // The new side joins the tab's group (or leaves its own) and moves beside `tab` so `side: 'left'`
    // never pulls `tab` out of its group or position.
    const oldGroup = other.groupId;
    other.groupId = tab.groupId;
    this.order.splice(this.order.indexOf(other.id), 1);
    const tabAt = this.order.indexOf(tab.id);
    this.order.splice(side === 'left' ? tabAt : tabAt + 1, 0, other.id);
    const splitId = `s${this.nextSplitId++}`;
    const [left, right] = side === 'left' ? [other, tab] : [tab, other];
    this.splits.set(splitId, { id: splitId, left: left.id, right: right.id, ratio: snapRatio(ratio), focused: side === 'left' ? 'left' : 'right' });
    tab.splitId = splitId;
    other.splitId = splitId;
    this.normalizeSplits();
    if (oldGroup && oldGroup !== other.groupId) this.dropEmptyGroup(oldGroup);
    this.emit('split', splitId);
    if (activate) this.activate(other.id);
    else if (this.isShown(tab.id) || this.isShown(other.id)) this.activate(this.activeId);
    this.emit('change');
    return splitId;
  }

  // The two sides become tabs of their own, next to each other. The one given stays in use (or
  // with `keepShown`, when it is about to close, the other does).
  unsplit(id, { keepShown = false } = {}) {
    const split = this.splitOf(id);
    if (!split) return false;
    const shown = this.isShown(id);
    this.splits.delete(split.id);
    for (const side of [split.left, split.right]) {
      const tab = this.tabs.get(side);
      if (tab) tab.splitId = null;
    }
    if (shown && !keepShown) this.activate(id);
    else if (shown) this.showSplit();
    this.emit('change');
    return true;
  }

  swapSplit(id) {
    const split = this.splitOf(id);
    if (!split) return false;
    [split.left, split.right] = [split.right, split.left];
    split.focused = split.focused === 'left' ? 'right' : 'left';
    split.ratio = snapRatio(1 - split.ratio);
    this.normalizeSplits();
    this.showSplit();
    this.emit('change');
    return true;
  }

  setSplitRatio(id, ratio) {
    const split = this.splitOf(id);
    if (!split) return false;
    split.ratio = snapRatio(ratio);
    this.showSplit();
    this.emit('change');
    return true;
  }

  // Both sides close (the × on the split's place in the strip).
  closeSplit(id) {
    const split = this.splitOf(id);
    if (!split) return 0;
    const { left, right } = split;
    this.close(right);
    this.close(left);
    return 2;
  }

  // Splits from a saved session: { left, right, ratio, focused } with tab ids.
  restoreSplits(saved) {
    for (const entry of saved) {
      const left = this.tabs.get(entry.left);
      const right = this.tabs.get(entry.right);
      if (!this.canSplit(left) || !this.canSplit(right) || left.isPrivate !== right.isPrivate) continue;
      const splitId = `s${this.nextSplitId++}`;
      this.splits.set(splitId, { id: splitId, left: left.id, right: right.id, ratio: snapRatio(entry.ratio), focused: entry.focused === 'right' ? 'right' : 'left' });
      left.splitId = splitId;
      right.splitId = splitId;
      right.groupId = left.groupId;
    }
    this.normalizeSplits();
    if (this.activeId !== null) this.activate(this.activeId);
  }

  // Keeps each split's two sides together, left first, in the left side's group.
  normalizeSplits() {
    for (const split of this.splits.values()) {
      const left = this.tabs.get(split.left);
      const right = this.tabs.get(split.right);
      if (!left || !right) continue;
      this.order.splice(this.order.indexOf(right.id), 1);
      this.order.splice(this.order.indexOf(left.id) + 1, 0, right.id);
      if (right.groupId !== left.groupId) {
        const old = right.groupId;
        right.groupId = left.groupId;
        if (old) this.dropEmptyGroup(old);
      }
    }
  }

  // Tells the window which split (if any) is on screen.
  showSplit() {
    const split = this.activeId !== null ? this.splitOf(this.activeId) : null;
    const left = split && this.tabs.get(split.left);
    const right = split && this.tabs.get(split.right);
    this.host.setSplit?.(left?.view && right?.view ? { left: left.view, right: right.view, ratio: split.ratio, focused: split.focused } : null);
  }
}

module.exports = { TabManager, GROUP_COLORS, BLOCKED_CHANGE_MS };
