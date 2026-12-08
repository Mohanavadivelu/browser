'use strict';

// Library › Memory: how much memory the browser uses, each tab's share (with Sleep and Close),
// the tabs asleep, and the browser's own parts. Read every MEMORY_REFRESH_MS while the page is
// open and on screen. Rows are kept and brought up to date in place, so a button is never
// swapped from under a click.
const MEMORY_REFRESH_MS = 2000;
let memoryTimer = null;
let memoryLoadSeq = 0;
let memoryAsleepShown = false;
const memoryRows = new Map(); // tab id -> { node, parts }
const sleepingIds = new Set();

const formatKB = (kb) => formatBytes(kb * 1024);

function stopMemory() {
  memoryLoadSeq += 1;
  clearTimeout(memoryTimer);
  memoryTimer = null;
}

async function loadMemory() {
  stopMemory();
  if (current !== 'memory' || document.visibilityState === 'hidden') return;
  const seq = ++memoryLoadSeq;
  let snapshot = null;
  try {
    snapshot = await api.memory.snapshot();
  } catch {
    snapshot = null;
  }
  if (seq !== memoryLoadSeq || current !== 'memory' || document.visibilityState === 'hidden') return;
  if (snapshot) renderMemory(snapshot);
  memoryTimer = setTimeout(loadMemory, MEMORY_REFRESH_MS);
}

function memoryRow(tab) {
  const node = element('div', 'row mem-row');
  const fav = tab.favicon ? element('img', 'fav') : element('span', 'fav', (tab.title || '?').trim().charAt(0).toUpperCase());
  if (tab.favicon) {
    fav.src = tab.favicon;
    fav.alt = '';
  }
  const main = element('div', 'main');
  const name = element('div', 'name');
  const meta = element('div', 'meta');
  main.append(name, meta);
  const tags = element('div', 'mem-tags');
  const meter = element('div', 'mem-meter');
  const bar = element('div', 'meter');
  const fill = element('span');
  bar.append(fill);
  const mb = element('span', 'num mb');
  meter.append(bar, mb);
  const cpu = element('span', 'num cpu');
  const actions = element('div', 'actions');
  const sleep = button('Sleep', async () => {
    sleepingIds.add(tab.id);
    sleep.disabled = true;
    try {
      await api.memory.sleep(tab.id).catch(() => null);
    } finally {
      sleepingIds.delete(tab.id);
    }
    loadMemory();
  });
  const close = button('✕', async () => {
    close.disabled = true;
    await api.memory.close(tab.id).catch(() => null);
    loadMemory();
  }, 'close');
  close.setAttribute('aria-label', 'Close tab');
  close.title = 'Close tab';
  actions.append(sleep, close);
  node.append(fav, main, tags, meter, cpu, actions);
  return { node, parts: { fav, name, meta, tags, fill, mb, cpu, sleep, close } };
}

function updateMemoryRow(row, tab, largest) {
  const { fav, name, meta, tags, fill, mb, cpu, sleep } = row.parts;
  if (tab.favicon && fav.tagName !== 'IMG') {
    const img = element('img', 'fav');
    img.src = tab.favicon;
    img.alt = '';
    fav.replaceWith(img);
    row.parts.fav = img;
  } else if (tab.favicon && fav.tagName === 'IMG' && fav.src !== tab.favicon) {
    fav.src = tab.favicon;
  } else if (!tab.favicon && fav.tagName === 'IMG') {
    const letter = element('span', 'fav', (tab.title || '?').trim().charAt(0).toUpperCase());
    fav.replaceWith(letter);
    row.parts.fav = letter;
  }
  name.textContent = tab.title;
  meta.textContent = tab.site;
  const labels = [];
  if (tab.playing) labels.push(['Playing', 'playing']);
  if (tab.pinned) labels.push(['Pinned', '']);
  if (tab.isPrivate) labels.push(['Private', '']);
  if (tab.shown) labels.push(['On screen', '']);
  if (tab.shared) labels.push([`Shared with ${tab.shared} other tab${tab.shared === 1 ? '' : 's'}`, '']);
  const key = JSON.stringify(labels);
  if (tags.dataset.key !== key) {
    tags.dataset.key = key;
    tags.replaceChildren(...labels.map(([label, kind]) => element('span', `mem-tag${kind ? ` ${kind}` : ''}`, label)));
  }
  fill.style.width = `${largest ? Math.max(2, Math.round((tab.kb / largest) * 100)) : 0}%`;
  mb.textContent = formatKB(tab.kb);
  cpu.textContent = `${tab.cpu}%`;
  row.node.classList.toggle('on-screen', tab.shown);
  // The browser's own page, pinned tabs, and a page on screen cannot sleep.
  const canSleep = !tab.internal && !tab.shown && !tab.pinned && !sleepingIds.has(tab.id);
  sleep.disabled = !canSleep;
  sleep.title = tab.internal ? 'The browser\'s own page'
    : tab.shown ? 'It is on screen'
    : tab.pinned ? 'Pinned tabs stay awake'
    : tab.playing ? 'Stops the sound; the tab opens where it was'
    : 'Frees its memory; the tab opens where it was';
}

function renderMemory(snapshot) {
  $('memTotal').textContent = formatKB(snapshot.totalKB);
  const asleep = snapshot.asleep.length;
  const awake = snapshot.tabs.length;
  $('memSummary').textContent = `used by Simple Browser · ${awake} tab${awake === 1 ? '' : 's'} awake${asleep ? `, ${asleep} asleep` : ''}`;
  $('memSystem').textContent = snapshot.system.totalKB ? `This computer: ${formatKB(snapshot.system.totalKB)}, ${formatKB(snapshot.system.freeKB)} free` : '';
  const share = (kb) => `${snapshot.totalKB ? (kb / snapshot.totalKB) * 100 : 0}%`;
  $('memBarTabs').style.width = share(snapshot.tabsKB);
  $('memBarGraphics').style.width = share(snapshot.graphicsKB);
  $('memBarOwn').style.width = share(snapshot.ownKB);
  $('memTabsKB').textContent = formatKB(snapshot.tabsKB);
  $('memGraphicsKB').textContent = formatKB(snapshot.graphicsKB);
  $('memOwnKB').textContent = formatKB(snapshot.ownKB);

  const largest = Math.max(0, ...snapshot.tabs.map((tab) => tab.kb));
  const nodes = [];
  const seen = new Set();
  for (const tab of snapshot.tabs) {
    seen.add(tab.id);
    if (!memoryRows.has(tab.id)) memoryRows.set(tab.id, memoryRow(tab));
    const row = memoryRows.get(tab.id);
    updateMemoryRow(row, tab, largest);
    nodes.push(row.node);
  }
  for (const id of [...memoryRows.keys()]) if (!seen.has(id)) memoryRows.delete(id);
  const list = $('memTabs');
  if (nodes.length !== list.children.length || nodes.some((node, i) => list.children[i] !== node)) list.replaceChildren(...nodes);

  $('memAsleep').hidden = asleep === 0;
  $('memAsleepText').textContent = `${asleep} tab${asleep === 1 ? '' : 's'} asleep, using no memory.`;
  $('memAsleepToggle').textContent = memoryAsleepShown ? 'Hide them' : 'Show them';
  $('memAsleepList').hidden = !memoryAsleepShown;
  if (memoryAsleepShown) {
    $('memAsleepList').replaceChildren(...snapshot.asleep.map((tab) => element('li', '', tab.site ? `${tab.title} · ${tab.site}` : tab.title)));
  }

  $('memPartsKB').textContent = formatKB(snapshot.graphicsKB + snapshot.ownKB);
  $('memParts').replaceChildren(...snapshot.parts.map((part) => {
    const box = element('div', 'mem-part');
    box.append(element('div', 'meta', part.name), element('div', 'num', part.loaded ? formatKB(part.kb) : 'Not loaded'));
    box.lastChild.style.textAlign = 'left';
    return box;
  }));
}

async function memorySaverLine() {
  try {
    const { memorySaverMinutes: minutes } = await api.settings.get();
    const time = minutes < 60 ? `${minutes} minutes` : `${minutes / 60} hour${minutes === 60 ? '' : 's'}`;
    $('memSaverLine').textContent = minutes ? `Memory saver puts tabs to sleep after ${time} in the background.` : 'Memory saver is off.';
  } catch {
    $('memSaverLine').textContent = '';
  }
}

function bindMemory() {
  $('memSleepBackground').addEventListener('click', async () => {
    $('memSleepBackground').disabled = true;
    await api.memory.sleepBackground().catch(() => null);
    $('memSleepBackground').disabled = false;
    loadMemory();
  });
  $('memAsleepToggle').addEventListener('click', () => {
    memoryAsleepShown = !memoryAsleepShown;
    loadMemory();
  });
  $('memSettings').addEventListener('click', () => show('settings'));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && current === 'memory') loadMemory();
  });
}
