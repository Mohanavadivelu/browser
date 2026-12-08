'use strict';

// Memory in the tab strip: a tab's card, shown when the pointer rests on it (its title, site and
// memory, or that it is asleep; Settings › Memory can turn it off), and the notice for the tab
// on screen using more memory than the limit set in Settings.
const TAB_CARD_DELAY_MS = 500;
let tabCardTimer = null;
let tabCardNode = null; // the tab the card is (or is about to be) shown for
let tabCardSeq = 0;
let memNoticeTab = null;
let memNoticeUrl = '';

function formatMB(kb) {
  if (kb <= 0) return '0 MB';
  const mb = kb / 1024;
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.max(1, Math.round(mb))} MB`;
}

function tabCardSite(url) {
  try {
    return /^https?:$/.test(new URL(url).protocol) ? new URL(url).host : '';
  } catch {
    return '';
  }
}

function scheduleTabCard(tab, node) {
  if (!state?.memoryHover || draggingTab !== null) return;
  hideTabCard();
  tabCardNode = node;
  const seq = ++tabCardSeq;
  tabCardTimer = setTimeout(async () => {
    const memory = await api.tabs.memory(tab.id).catch(() => null);
    if (seq !== tabCardSeq || tabCardNode !== node || !node.isConnected) return;
    showTabCard(tab, node, memory);
  }, TAB_CARD_DELAY_MS);
}

function showTabCard(tab, node, memory) {
  const card = $('tabCard');
  $('tabCardTitle').textContent = tab.title;
  const site = tabCardSite(tab.url);
  $('tabCardSite').textContent = site;
  $('tabCardSite').hidden = !site;
  const asleep = tab.sleeping || memory?.asleep;
  $('tabCardMemIcon').hidden = asleep;
  $('tabCardSleepIcon').hidden = !asleep;
  const text = $('tabCardText');
  if (asleep) {
    text.textContent = 'Asleep, using no memory. It opens where you left it.';
  } else if (memory) {
    text.replaceChildren('Memory: ', element('strong', '', formatMB(memory.kb)),
      memory.shared ? ` (shared with ${memory.shared} other tab${memory.shared === 1 ? '' : 's'})` : '');
  } else {
    text.textContent = '';
  }
  $('tabCardState').textContent = asleep ? ''
    : tab.muted ? 'Muted'
    : (memory?.playing || tab.audible) ? 'Playing sound'
    : '';
  card.hidden = false;
  const box = node.getBoundingClientRect();
  const left = Math.max(8, Math.min(box.left, window.innerWidth - card.offsetWidth - 8));
  card.style.left = `${left}px`;
  card.style.top = `${box.bottom + 6}px`;
  requestOverlay('tabcard', card.getBoundingClientRect().bottom + 8 - chromeHeight());
}

function hideTabCard() {
  clearTimeout(tabCardTimer);
  tabCardTimer = null;
  tabCardNode = null;
  tabCardSeq += 1;
  if (!$('tabCard').hidden) {
    $('tabCard').hidden = true;
    requestOverlay('tabcard', 0);
  }
}

// After the strip is drawn: a card whose tab is no longer there goes too.
function followTabCard() {
  if (tabCardNode && (!tabCardNode.isConnected || state?.fullscreen || state?.htmlFullscreen)) hideTabCard();
}

// ---------- The notice for a tab using a lot of memory ----------
function showMemNotice({ tabId, mb, limitMB }) {
  if (tabId !== state?.activeId && tabId !== splitPartnerOf(activeTab())?.id) return;
  memNoticeTab = tabId;
  memNoticeUrl = state?.tabs.find((tab) => tab.id === tabId)?.url ?? '';
  const amount = (value) => (value >= 1024 ? `${(value / 1024).toFixed(1)} GB` : `${value} MB`);
  $('memNoticeText').replaceChildren(
    element('strong', '', `This tab is using ${amount(mb)} of memory`),
    `, more than the ${amount(limitMB)} you set. Reloading it often frees most of it, but anything not saved in it is lost.`,
  );
  const notice = $('memNotice');
  notice.hidden = false;
  notice.style.top = `${chromeHeight()}px`;
  requestOverlay('memnotice', notice.offsetHeight);
}

function hideMemNotice() {
  if (memNoticeTab === null) return;
  memNoticeTab = null;
  memNoticeUrl = '';
  $('memNotice').hidden = true;
  requestOverlay('memnotice', 0);
}

// Another tab on screen, or the noticed tab navigated: the notice was about the page before.
function followMemNotice() {
  if (state?.fullscreen || state?.htmlFullscreen) hideTabCard();
  if (memNoticeTab === null) return;
  const tab = state?.tabs.find((other) => other.id === memNoticeTab);
  const shown = tab && (tab.id === state?.activeId || splitPartnerOf(activeTab())?.id === tab.id);
  if (!shown || tab.url !== memNoticeUrl || state.fullscreen || state.htmlFullscreen) hideMemNotice();
  else $('memNotice').style.top = `${chromeHeight()}px`;
}

$('memNoticeReload').addEventListener('click', () => {
  hideMemNotice();
  api.nav.reload();
});
$('memNoticeSleep').addEventListener('click', () => {
  const id = memNoticeTab;
  hideMemNotice();
  if (id !== null) api.tabs.sleepOthers(id);
});
$('memNoticeShow').addEventListener('click', () => {
  hideMemNotice();
  api.memory.open();
});
$('memNoticeClose').addEventListener('click', hideMemNotice);
api.onMemoryNotice(showMemNotice);
