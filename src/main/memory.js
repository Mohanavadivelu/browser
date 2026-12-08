'use strict';

const os = require('node:os');
const { isLive } = require('./live');

// What uses memory: each tab's page (its process), and the browser's own parts, from Electron's
// list of processes (app.getAppMetrics: memory in KB, CPU in % since the last call). Tabs of one
// site can share a process: each is shown the process's memory, marked shared, and counted once
// in the total.
const WARN_CHECK_MS = 30 * 1000;
// With "while a video plays full screen", other tabs sleep after this long in the background.
const VIDEO_SLEEP_MINUTES = 5;

// Why a tab stayed awake, in the words the browser uses.
const REASONS = Object.freeze({
  playing: 'it is playing sound',
  typed: 'something is typed in it',
  pinned: 'it is pinned',
  loading: 'it is still loading',
  shown: 'it is on screen',
  busy: 'it is being recorded or read aloud',
  other: 'it cannot sleep',
});

// The browser's own processes, by what they do.
function partName(metric) {
  const name = `${metric.name ?? ''} ${metric.serviceName ?? ''}`;
  if (metric.type === 'Browser') return 'Main process';
  if (metric.type === 'GPU') return 'Graphics';
  if (/speech/i.test(name)) return 'Read-aloud voices';
  if (/network/i.test(name)) return 'Network';
  if (/audio/i.test(name)) return 'Sound';
  if (/video capture/i.test(name)) return 'Camera and screen capture';
  if (metric.type === 'Tab') return 'Toolbar and panels';
  return 'Other';
}

const PART_ORDER = ['Graphics', 'Toolbar and panels', 'Main process', 'Network', 'Sound', 'Camera and screen capture', 'Read-aloud voices', 'Other'];

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

// `metrics()`: app.getAppMetrics; `views()`: the browser's own views (toolbar, panels), whose
// processes are the browser's; `isBusy(tab)`: a tab being recorded.
class MemoryMonitor {
  constructor({ tabs, metrics, views = () => [], isBusy = () => false, system = os }) {
    Object.assign(this, { tabs, metrics, views, isBusy, system });
    this.warned = new Set(); // tab ids told about already (until their page changes)
    this.timer = null;
  }

  // Everything the Memory page shows: { totalKB, tabsKB, graphicsKB, ownKB, tabs, asleep, parts, system }.
  snapshot() {
    const metrics = this.metrics();
    const byPid = new Map(metrics.map((metric) => [metric.pid, metric]));
    const tabPids = new Map(); // pid -> tab ids
    const awake = [];
    const asleep = [];
    for (const id of this.tabs.order) {
      const tab = this.tabs.tabs.get(id);
      if (!tab) continue;
      if (tab.sleeping) {
        asleep.push({ id, title: tab.title || tab.sleeping.url, site: hostOf(tab.sleeping.url), favicon: tab.favicon ?? '' });
        continue;
      }
      const contents = tab.view?.webContents;
      if (!isLive(contents)) continue;
      const pid = contents.getOSProcessId();
      if (!tabPids.has(pid)) tabPids.set(pid, []);
      tabPids.get(pid).push(id);
      const url = contents.getURL();
      awake.push({ id, pid, tab, contents, url });
    }
    const tabs = awake.map(({ id, pid, tab, contents, url }) => {
      const metric = byPid.get(pid);
      const internal = tab.kind === 'internal';
      return {
        id,
        title: internal ? 'Library (this page)' : tab.title || url,
        site: internal ? '' : hostOf(url),
        favicon: tab.favicon ?? '',
        kb: metric?.memory.workingSetSize ?? 0,
        cpu: Math.round((metric?.cpu.percentCPUUsage ?? 0) * 10) / 10,
        shared: (tabPids.get(pid)?.length ?? 1) - 1,
        internal,
        playing: contents.isCurrentlyAudible(),
        pinned: Boolean(tab.pinned),
        isPrivate: Boolean(tab.isPrivate),
        shown: this.tabs.isShown(id),
        active: id === this.tabs.activeId,
      };
    }).sort((a, b) => b.kb - a.kb || a.id - b.id);

    const ownPids = new Set(this.views().map((view) => view?.webContents).filter(isLive).map((contents) => contents.getOSProcessId()));
    const parts = new Map();
    let tabsKB = 0;
    let graphicsKB = 0;
    let ownKB = 0;
    for (const metric of metrics) {
      const kb = metric.memory.workingSetSize;
      if (tabPids.has(metric.pid)) {
        tabsKB += kb;
        continue;
      }
      // Renderers that are neither a tab nor one of the browser's views (a page's worker, say)
      // are counted with "Other".
      const name = metric.type === 'Tab' && !ownPids.has(metric.pid) ? 'Other' : partName(metric);
      if (name === 'Graphics') graphicsKB += kb;
      else ownKB += kb;
      parts.set(name, (parts.get(name) ?? 0) + kb);
    }
    const speechLoaded = parts.has('Read-aloud voices');
    return {
      totalKB: tabsKB + graphicsKB + ownKB,
      tabsKB,
      graphicsKB,
      ownKB,
      tabs,
      asleep,
      parts: PART_ORDER.filter((name) => parts.has(name) || (name === 'Read-aloud voices' && !speechLoaded))
        .map((name) => ({ name, kb: parts.get(name) ?? 0, loaded: parts.has(name) })),
      system: { totalKB: Math.round(this.system.totalmem() / 1024), freeKB: Math.round(this.system.freemem() / 1024) },
    };
  }

  // One tab's memory, for its card in the tab strip: { kb, shared, playing, asleep } or null.
  tabMemory(id) {
    const tab = this.tabs.tabs.get(id);
    if (!tab) return null;
    if (tab.sleeping) return { kb: 0, shared: 0, playing: false, asleep: true };
    const contents = tab.view?.webContents;
    if (!isLive(contents)) return null;
    const pid = contents.getOSProcessId();
    const metric = this.metrics().find((item) => item.pid === pid);
    let shared = 0;
    for (const other of this.tabs.tabs.values()) {
      if (other.id !== id && !other.sleeping && isLive(other.view?.webContents) && other.view.webContents.getOSProcessId() === pid) shared += 1;
    }
    return { kb: metric?.memory.workingSetSize ?? 0, shared, playing: contents.isCurrentlyAudible(), asleep: false };
  }

  // Why tab `id` cannot sleep now, or null when it can. `allowPlaying`: asked for that tab by
  // name (its Sleep button), a tab playing sound may sleep; typed text never risks being lost.
  async whyAwake(id, { allowPlaying = false } = {}) {
    const tab = this.tabs.tabs.get(id);
    if (!tab || tab.sleeping) return null;
    const contents = tab.view?.webContents;
    if (tab.kind !== 'web' || !isLive(contents) || tab.crashed || !/^https?:/i.test(contents.getURL())) return 'other';
    if (this.tabs.isShown(id)) return 'shown';
    if (tab.pinned) return 'pinned';
    if (this.isBusy(tab)) return 'busy';
    if (contents.isLoading()) return 'loading';
    if (contents.isCurrentlyAudible() && !allowPlaying) return 'playing';
    return (await this.tabs.pageCanSleep(id)) ? null : 'typed';
  }

  // Puts tab `id` to sleep: { ok, reason }.
  async sleep(id, options = {}) {
    const reason = await this.whyAwake(id, options);
    if (reason) return { ok: false, reason };
    return { ok: this.tabs.sleep(id), reason: null };
  }

  // Puts every web tab to sleep except `keep` (ids) and those that must stay awake. Returns
  // { slept, freedKB, stayed: [{ id, title, reason }] }; tabs that never sleep (the browser's own
  // pages, new tab pages) are left out of `stayed`.
  async sleepOthers(keep = []) {
    const metrics = this.metrics();
    const byPid = new Map(metrics.map((metric) => [metric.pid, metric.memory.workingSetSize]));
    const pidGroups = new Map(); // pid -> { kb, remaining: Set<tabId> }
    const tabPid = new Map(); // tabId -> pid
    for (const id of this.tabs.order) {
      const tab = this.tabs.tabs.get(id);
      const contents = tab?.view?.webContents;
      if (!tab || tab.sleeping || !isLive(contents)) continue;
      const pid = contents.getOSProcessId();
      tabPid.set(id, pid);
      if (!pidGroups.has(pid)) pidGroups.set(pid, { kb: byPid.get(pid) ?? 0, remaining: new Set() });
      pidGroups.get(pid).remaining.add(id);
    }
    let slept = 0;
    let freedKB = 0;
    const stayed = [];
    for (const id of [...this.tabs.order]) {
      const tab = this.tabs.tabs.get(id);
      if (!tab || tab.sleeping || keep.includes(id) || tab.kind !== 'web') continue;
      const reason = await this.whyAwake(id);
      if (reason === 'other' || reason === 'shown') continue;
      if (reason) {
        const url = isLive(tab.view?.webContents) ? tab.view.webContents.getURL() : '';
        stayed.push({ id, title: tab.title || url, reason });
        continue;
      }
      if (this.tabs.sleep(id)) {
        slept += 1;
        const pid = tabPid.get(id);
        const group = pid != null ? pidGroups.get(pid) : null;
        if (group) {
          group.remaining.delete(id);
          if (group.remaining.size === 0) freedKB += group.kb;
        }
      }
    }
    return { slept, freedKB, stayed };
  }

  // Starts looking, every WARN_CHECK_MS, whether a tab on screen uses more than `limitMB()`
  // (0: don't look); `onHeavy(tab, kb, limitMB)` hears about each tab once, until its page changes.
  watch({ limitMB, onHeavy, isFullscreen = () => false }) {
    this.stop();
    this.limitMB = limitMB;
    this.onHeavy = onHeavy;
    this.isFullscreen = isFullscreen;
    this.onNavigated = (tab, _url, { inPage = false } = {}) => { if (!inPage) this.warned.delete(tab.id); };
    this.onClosed = (tab) => this.warned.delete(tab.id);
    this.tabs.on('navigated', this.onNavigated);
    this.tabs.on('closed', this.onClosed);
    this.timer = setInterval(() => this.checkHeavy(), WARN_CHECK_MS);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
    if (this.onNavigated) {
      this.tabs.off('navigated', this.onNavigated);
      this.onNavigated = null;
    }
    if (this.onClosed) {
      this.tabs.off('closed', this.onClosed);
      this.onClosed = null;
    }
  }

  // Returns the tab it told about, if any.
  checkHeavy() {
    const limit = this.limitMB?.() ?? 0;
    if (!limit || this.isFullscreen?.()) return null;
    const active = this.tabs.active;
    if (!active) return null;
    const partner = this.tabs.splitPartner?.(active.id) ?? null;
    for (const tab of partner ? [active, partner] : [active]) {
      if (tab.kind !== 'web' || tab.sleeping || this.warned.has(tab.id)) continue;
      const memory = this.tabMemory(tab.id);
      if (!memory || memory.kb < limit * 1024) continue;
      this.warned.add(tab.id);
      this.onHeavy?.(tab, memory.kb, limit);
      return tab;
    }
    return null;
  }
}

// "3 tabs asleep, about 760 MB freed. “Q4 plan” stayed awake: something is typed in it."
function sleepSummary({ slept, freedKB, stayed }) {
  const mb = (kb) => (kb >= 1024 * 1024 ? `${(kb / 1024 / 1024).toFixed(1)} GB` : `${Math.max(1, Math.round(kb / 1024))} MB`);
  const parts = [];
  if (slept) parts.push(`${slept} tab${slept === 1 ? '' : 's'} asleep${freedKB > 0 ? `, about ${mb(freedKB)} freed` : ''}.`);
  else parts.push(stayed.length ? 'No tabs could sleep.' : 'There were no other tabs to put to sleep.');
  if (stayed.length === 1) {
    parts.push(`“${stayed[0].title}” stayed awake: ${REASONS[stayed[0].reason] ?? REASONS.other}.`);
  } else if (stayed.length > 1) {
    const counts = new Map();
    for (const item of stayed) counts.set(item.reason, (counts.get(item.reason) ?? 0) + 1);
    const why = [...counts].map(([reason, count]) => `${count === 1 ? 'one' : count}: ${(REASONS[reason] ?? REASONS.other).replace(/^it is /, '').replace(/^something is typed in it$/, 'something typed')}`);
    parts.push(`${stayed.length} stayed awake (${why.join('; ')}).`);
  }
  return parts.join(' ');
}

module.exports = { MemoryMonitor, sleepSummary, partName, VIDEO_SLEEP_MINUTES, REASONS, WARN_CHECK_MS };
