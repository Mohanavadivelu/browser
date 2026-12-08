'use strict';

// Shared by the toolbar's scripts (loaded first): the bridge, the state from the main
// process, small DOM helpers, and the room the toolbar's view takes below the bars.

const api = window.browserApi;
const $ = (id) => document.getElementById(id);

let state = null;
let addressFocused = false;
let pointerInside = false;
let noticeTimer;
let hideTimer;

// The tabs' icons received so far: an update only carries a tab's icon when it changed (see
// StatePusher in the main process; this copy of withIcons is checked against its own there).
const tabIcons = new Map();

// On the view's side: the tabs of `next` with the icons that were left out put back, from those
// received before (`icons`, a Map kept by the view, brought up to date here). A full state, such
// as the one asked for at start, has every tab's icon.
function withIcons(next, icons) {
  if (!next || !Array.isArray(next.tabs)) return next;
  const open = new Set();
  for (const tab of next.tabs) {
    open.add(tab.id);
    if ('favicon' in tab) icons.set(tab.id, tab.favicon);
    else tab.favicon = icons.get(tab.id) ?? '';
  }
  for (const id of [...icons.keys()]) if (!open.has(id)) icons.delete(id);
  return next;
}

function activeTabUrl(view) {
  return view.tabs.find((tab) => tab.id === view.activeId)?.url ?? '';
}

function activeTab() {
  return state?.tabs.find((tab) => tab.id === state.activeId) ?? null;
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// ---------- Room below the bars ----------
// The suggestion list, the star's popover and the shield's panel hang below the bars, over the
// page; the toolbar's view grows by the most any of them needs.
// Resolves to the window's height, so a menu knows how far down it can reach.
const overlayHeights = { suggestions: 0, star: 0, shield: 0, downloads: 0, videos: 0, site: 0, tabsearch: 0, group: 0, menu: 0, splitdrop: 0, speech: 0 };
function requestOverlay(name, height) {
  const safe = Number.isFinite(height) ? height : 0;
  overlayHeights[name] = Math.max(0, Math.min(Math.ceil(safe), 4000));
  return api.window.setSuggestionsHeight(Math.max(...Object.values(overlayHeights)));
}

const chromeHeight = () => document.querySelector('.chrome').offsetHeight;

const SVG = 'http://www.w3.org/2000/svg';
function folderIcon(muted) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', `folder-icon${muted ? ' muted' : ''}`);
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z');
  svg.append(path);
  return svg;
}
