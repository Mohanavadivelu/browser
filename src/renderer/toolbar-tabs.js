'use strict';

// The tab strip: drawing the tabs (pinned ones small, at the start; sleeping ones dimmed; tab
// groups behind a coloured chip that folds them away; the two sides of a split tab joined in one
// place), dragging them to a new place (or onto half of the page, to show them side by side),
// and the right-click menus of tabs and group chips.

// The tab being dragged to a new place; the strip is not rebuilt while a drag is under way.
const TAB_DRAG_TYPE = 'application/x-simple-browser-tab';
let draggingTab = null;

const groupById = (id) => state.groups?.find((group) => group.id === id) ?? null;
const groupLabel = (group) => group.name || `${group.count} tab${group.count === 1 ? '' : 's'}`;

function crashMark() {
  const mark = document.createElementNS(SVG, 'svg');
  mark.setAttribute('viewBox', '0 0 24 24');
  mark.setAttribute('class', 'fav crashed');
  mark.setAttribute('aria-hidden', 'true');
  for (const d of ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M12 7.5v5.5', 'M12 16.5v.01']) {
    const path = document.createElementNS(SVG, 'path');
    path.setAttribute('d', d);
    mark.append(path);
  }
  return mark;
}

const splitOf = (tab) => (tab?.split ? tab.split.id : null);
const splitPartnerOf = (tab) => (tab?.split ? state.tabs.find((other) => other.split?.id === tab.split.id && other.id !== tab.id) ?? null : null);

function splitIcon(filled) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'split-icon');
  svg.setAttribute('aria-hidden', 'true');
  const frameRect = document.createElementNS(SVG, 'rect');
  for (const [key, value] of Object.entries({ x: 3, y: 5, width: 18, height: 14, rx: 2 })) frameRect.setAttribute(key, String(value));
  const line = document.createElementNS(SVG, 'path');
  line.setAttribute('d', 'M12 5v14');
  svg.append(frameRect, line);
  if (filled) {
    const half = document.createElementNS(SVG, 'rect');
    for (const [key, value] of Object.entries({ x: filled === 'left' ? 3 : 12, y: 5, width: 9, height: 14 })) half.setAttribute(key, String(value));
    half.setAttribute('class', 'filled');
    svg.append(half);
  }
  return svg;
}

function tabNode(tab, { inSplit = false } = {}) {
  const group = tab.groupId && !inSplit ? groupById(tab.groupId) : null;
  const classes = ['tab'];
  if (inSplit) classes.push('split-member');
  if (tab.id === state.activeId) classes.push('active');
  if (tab.isPrivate) classes.push('private');
  if (tab.pinned) classes.push('pinned');
  if (tab.sleeping) classes.push('sleeping');
  if (group) classes.push('grouped', `group-${group.color}`);
  const node = element('div', classes.join(' '));
  node.dataset.id = String(tab.id);
  node.draggable = true;
  if (tab.crashed) {
    // The page in this tab crashed: a warning mark instead of the site's icon.
    node.append(crashMark());
  } else if (tab.favicon) {
    const icon = element('img', 'fav');
    icon.src = tab.favicon;
    icon.alt = '';
    icon.draggable = false;
    node.append(icon);
  } else {
    node.append(element('span', 'fav'));
  }
  const notes = [];
  if (tab.pinned) notes.push('pinned');
  if (tab.sleeping) notes.push('asleep to save memory: it wakes when you open it');
  const label = notes.length ? `${tab.title} (${notes.join('; ')})` : tab.title;
  // With memory shown when the pointer rests on a tab, its card takes the tooltip's place.
  if (!state.memoryHover) node.title = label;
  if (!tab.pinned) node.append(element('span', 'title', tab.title));
  else node.setAttribute('aria-label', label);
  if (tab.isPrivate) node.append(element('span', 'private-tag', 'Private'));
  if (tab.audible || tab.muted) {
    const sound = element('button', 'sound', tab.muted ? '🔇' : '🔊');
    sound.title = tab.muted ? 'Unmute this tab' : 'Mute this tab';
    sound.addEventListener('click', (event) => { event.stopPropagation(); api.tabs.toggleMute(tab.id); });
    node.append(sound);
  }
  // A pinned tab has no ×, so it isn't closed by accident; its menu closes it. A split's sides
  // share one ×, for both.
  if (!tab.pinned && !inSplit) {
    const close = element('button', 'close', '✕');
    close.title = 'Close tab';
    close.addEventListener('click', (event) => { event.stopPropagation(); api.tabs.close(tab.id); });
    node.append(close);
  }
  const currentTab = () => state?.tabs.find((other) => other.id === tab.id) ?? tab;
  node.addEventListener('click', () => { hideTabCard(); api.tabs.activate(tab.id); });
  node.addEventListener('mouseenter', () => scheduleTabCard(currentTab(), node));
  node.addEventListener('mouseleave', hideTabCard);
  node.addEventListener('auxclick', (event) => { if (event.button === 1 && !tab.pinned) api.tabs.close(tab.id); });
  node.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    hideTabCard();
    openTabMenu(currentTab(), event.clientX, event.clientY);
  });
  node.addEventListener('dragstart', (event) => {
    hideTabCard();
    draggingTab = tab.id;
    event.dataTransfer.setData(TAB_DRAG_TYPE, String(tab.id));
    event.dataTransfer.effectAllowed = 'move';
    (node.closest('.split-pair') ?? node).classList.add('dragging');
    showSplitDrop();
  });
  node.addEventListener('dragend', endTabDrag);
  return node;
}

// A split tab: its two sides in one place, the side in use highlighted, and one × for both.
function splitNode(left, right) {
  const group = left.groupId ? groupById(left.groupId) : null;
  const shown = left.id === state.activeId || right.id === state.activeId;
  const node = element('div', `split-pair${shown ? ' active' : ''}${group ? ` grouped group-${group.color}` : ''}`);
  node.dataset.split = left.split.id;
  node.setAttribute('role', 'group');
  node.setAttribute('aria-label', `Split tab: ${left.title} and ${right.title}`);
  const close = element('button', 'close', '✕');
  close.title = 'Close both sides';
  close.addEventListener('click', (event) => { event.stopPropagation(); api.tabs.closeSplit(left.id); });
  node.append(splitIcon(null), tabNode(left, { inSplit: true }), element('span', 'split-sep'), tabNode(right, { inSplit: true }), close);
  return node;
}

function groupChip(group) {
  const chip = element('button', `group-chip group-${group.color}${group.collapsed ? ' collapsed' : ''}`);
  chip.type = 'button';
  chip.dataset.group = group.id;
  chip.append(element('span', 'group-dot'), element('span', 'group-name', groupLabel(group)));
  if (group.collapsed) chip.append(element('span', 'group-count', String(group.count)));
  chip.setAttribute('aria-expanded', String(!group.collapsed));
  chip.title = `${group.name ? `${group.name}: ` : ''}${group.count} tab${group.count === 1 ? '' : 's'}. Click to ${group.collapsed ? 'show' : 'fold away'}; right-click for more.`;
  chip.addEventListener('click', () => api.tabs.updateGroup(group.id, { collapsed: !group.collapsed }));
  chip.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    openGroupMenu(group, event.clientX, event.clientY);
  });
  // A tab dropped on the chip joins the group.
  chip.addEventListener('dragover', (event) => {
    if (draggingTab === null) return;
    event.preventDefault();
    event.stopPropagation();
    chip.classList.add('drop-into');
  });
  chip.addEventListener('dragleave', () => chip.classList.remove('drop-into'));
  chip.addEventListener('drop', (event) => {
    if (draggingTab === null) return;
    event.preventDefault();
    event.stopPropagation();
    api.tabs.addToGroup(draggingTab, group.id);
    endTabDrag();
  });
  return chip;
}

// What the strip shows, and the node drawn for each part of it: a tab, a split or a group's chip,
// under a key made of everything its node is drawn from. A part whose key is unchanged keeps its
// node (and its icon's decoded image); the strip is only touched when a key changed. A video's
// page updates the tabs' state every few seconds for hours, mostly with nothing new to draw.
let stripKeys = [];
let stripNodes = new Map();

// Only fields actually drawn in tabNode() / splitNode(), so frequent blocked/zoom/loading ticks
// don't rebuild tab DOM nodes or dismiss hover cards.
function tabVisualKey(tab) {
  return [
    tab.id, tab.title, tab.favicon, tab.crashed, tab.isPrivate, tab.pinned,
    tab.sleeping, tab.audible, tab.muted, tab.groupId, tab.split?.id ?? null, tab.split?.side ?? null,
  ];
}

function renderTabs({ fresh = false } = {}) {
  if (draggingTab !== null) return;
  const strip = $('tabs');
  const parts = [];
  let previousGroup = null;
  const colorOf = (tab) => (tab.groupId ? groupById(tab.groupId)?.color ?? '' : '');
  for (const tab of state.tabs) {
    const group = tab.groupId ? groupById(tab.groupId) : null;
    if (group && group.id !== previousGroup) parts.push({ key: `g${JSON.stringify(group)}`, draw: () => groupChip(group) });
    previousGroup = group?.id ?? null;
    if (group?.collapsed) continue;
    // A split's right side is drawn with its left side.
    if (tab.split?.side === 'right' && splitPartnerOf(tab)) continue;
    const partner = tab.split ? splitPartnerOf(tab) : null;
    if (partner) {
      const activeSide = tab.id === state.activeId ? 'left' : partner.id === state.activeId ? 'right' : '';
      parts.push({ key: `s${JSON.stringify([tabVisualKey(tab), tabVisualKey(partner), activeSide, colorOf(tab), state.memoryHover])}`, draw: () => splitNode(tab, partner) });
    } else {
      parts.push({ key: `t${JSON.stringify([tabVisualKey(tab), tab.id === state.activeId, colorOf(tab), state.memoryHover])}`, draw: () => tabNode(tab) });
    }
  }
  const keys = parts.map((part) => part.key);
  if (fresh) stripNodes = new Map();
  else if (keys.length === stripKeys.length && keys.every((key, i) => key === stripKeys[i])) return;
  const nodes = new Map();
  for (const part of parts) nodes.set(part.key, stripNodes.get(part.key) ?? part.draw());
  stripKeys = keys;
  stripNodes = nodes;
  strip.replaceChildren(...nodes.values());
  followTabCard();
}

// ---------- Menus ----------
// The tabs that may be shown beside `tab`: web pages, not pinned, not split, and private only
// with private.
function splitCandidates(tab) {
  return state.tabs.filter((other) => other.id !== tab.id && other.kind === 'web' && !other.pinned && !other.split && other.isPrivate === tab.isPrivate);
}

function splitItems(tab) {
  if (tab.split) {
    return [
      { separator: true },
      { label: 'Swap sides', onSelect: () => api.tabs.swapSplit(tab.id) },
      { label: 'Open in its own tab', onSelect: () => api.tabs.unsplit(tab.id) },
    ];
  }
  if (tab.kind !== 'web' || tab.pinned) return [];
  return [{ separator: true }, {
    label: 'Split with another tab',
    icon: splitIcon(null),
    submenu: () => [
      ...splitCandidates(tab).map((other) => ({ label: other.title || other.url || 'New tab', icon: other.favicon || undefined, onSelect: () => api.tabs.split(tab.id, other.id, 'right') })),
      { separator: true },
      { label: 'New tab (Ctrl+Shift+L)', onSelect: () => api.tabs.split(tab.id, 0, 'right') },
    ],
  }];
}

async function openTabMenu(tab, x, y) {
  const items = [];
  const web = tab.kind === 'web';
  if (web && !tab.isPrivate && !tab.split) items.push({ label: tab.pinned ? 'Unpin tab' : 'Pin tab', onSelect: () => api.tabs.pin(tab.id, !tab.pinned) });
  items.push(...splitItems(tab));
  if (web && !tab.pinned) {
    items.push({ separator: true }, { label: 'Add to a new group', onSelect: () => newGroupFor(tab.id) });
    const others = (state.groups ?? []).filter((group) => group.id !== tab.groupId);
    if (others.length) {
      items.push({
        label: 'Add to group',
        submenu: () => others.map((group) => ({ label: groupLabel(group), icon: element('span', `group-dot group-${group.color}`), onSelect: () => api.tabs.addToGroup(tab.id, group.id) })),
      });
    }
    if (tab.groupId) items.push({ label: 'Remove from group', onSelect: () => api.tabs.removeFromGroup(tab.id) });
  }
  const shown = tab.id === state.activeId || splitPartnerOf(tab)?.id === state.activeId;
  const sleepItems = [];
  if (web && !tab.pinned && !tab.sleeping && !shown) sleepItems.push({ label: 'Put to sleep now', onSelect: () => api.tabs.sleep(tab.id) });
  // Every other web tab that can sleep (the main process says which stayed awake, and why).
  if (state.tabs.some((other) => other.id !== tab.id && other.kind === 'web' && !other.sleeping)) {
    sleepItems.push({ label: 'Put other tabs to sleep', onSelect: () => api.tabs.sleepOthers(tab.id) });
  }
  if (sleepItems.length) items.push({ separator: true }, ...sleepItems);
  if (tab.split) {
    items.push({ separator: true }, { label: 'Close this side', onSelect: () => api.tabs.close(tab.id) }, { label: 'Close both sides', onSelect: () => api.tabs.closeSplit(tab.id) });
  } else {
    items.push({ separator: true }, { label: 'Close tab', onSelect: () => api.tabs.close(tab.id) });
  }
  DarkMenu.open(items, { ...(await menuOptions()), x, y });
}

async function openGroupMenu(group, x, y) {
  const items = [
    { label: 'Name and colour…', onSelect: () => openGroupEditor(group.id) },
    { label: group.collapsed ? 'Show its tabs' : 'Fold away', onSelect: () => api.tabs.updateGroup(group.id, { collapsed: !group.collapsed }) },
    { separator: true },
    { label: 'Ungroup', onSelect: () => api.tabs.ungroup(group.id) },
    { label: `Close the group's ${group.count} tab${group.count === 1 ? '' : 's'}`, danger: true, onSelect: () => api.tabs.closeGroup(group.id) },
  ];
  DarkMenu.open(items, { ...(await menuOptions()), x, y });
}

// A new group opens its name and colour panel as soon as the toolbar knows of it.
async function newGroupFor(tabId) {
  const groupId = await api.tabs.newGroup(tabId);
  for (let tries = 0; groupId && tries < 20; tries += 1) {
    if (groupById(groupId)) {
      openGroupEditor(groupId);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// ---------- Dragging ----------
// Where a dropped tab goes: before the first other tab shown whose middle is right of the
// pointer, as a place among all the tabs (folded-away ones included).
function stripItemIds(node) {
  if (node.classList.contains('split-pair')) {
    return [...node.querySelectorAll('.tab')].map((child) => Number(child.dataset.id));
  }
  return [Number(node.dataset.id)];
}

function dropIndex(clientX) {
  // Target top-level tabs and split pairs so a drop never lands between the two sides of a split.
  const unit = draggingUnit();
  const others = [...$('tabs').querySelectorAll(':scope > .tab, :scope > .split-pair')]
    .filter((node) => !stripItemIds(node).some((id) => unit.includes(id)));
  const at = others.findIndex((node) => {
    const box = node.getBoundingClientRect();
    return clientX < box.left + box.width / 2;
  });
  const index = at === -1 ? others.length : at;
  const order = state.tabs.map((tab) => tab.id).filter((id) => !unit.includes(id));
  const target = others[index] ? stripItemIds(others[index])[0] : null;
  return { others, index, place: target === null ? order.length : order.indexOf(target) };
}

function markDropPlace(clientX) {
  const { others, index } = dropIndex(clientX);
  others.forEach((node, i) => {
    node.classList.toggle('drop-before', i === index);
    node.classList.toggle('drop-after', index === others.length && i === others.length - 1);
  });
}

function draggingUnit() {
  const tab = state?.tabs.find((other) => other.id === draggingTab);
  const partner = splitPartnerOf(tab);
  return partner ? [draggingTab, partner.id] : [draggingTab];
}

function endTabDrag() {
  draggingTab = null;
  hideSplitDrop();
  // Drawn afresh: the dragged tab and the places it could go are marked on their nodes.
  if (state) renderTabs({ fresh: true });
}

// ---------- Dropping a tab on half of the page ----------
// While a tab is dragged, the page below shows two halves: dropped on one, the tab is shown on
// that side, beside the page in use (when that page can be split, and the tab can).
function splitDropTarget() {
  const shown = activeTab();
  const dragged = state?.tabs.find((tab) => tab.id === draggingTab);
  if (!shown || !dragged || shown.id === dragged.id) return null;
  if (shown.kind !== 'web' || shown.pinned || shown.split || dragged.kind !== 'web' || dragged.pinned || dragged.split) return null;
  return dragged.isPrivate === shown.isPrivate ? { shown, dragged } : null;
}

async function showSplitDrop() {
  const target = splitDropTarget();
  if (!target) return;
  const box = $('splitDrop');
  for (const half of box.querySelectorAll('.split-drop-half')) {
    half.querySelector('span').textContent = `Show “${target.dragged.title || 'this tab'}” on the ${half.dataset.side}`;
    half.classList.remove('over');
  }
  const windowHeight = await requestOverlay('splitdrop', 4000);
  if (draggingTab !== target.dragged.id) return;
  box.style.top = `${chromeHeight()}px`;
  box.style.height = `${Math.max(0, windowHeight - chromeHeight())}px`;
  box.hidden = false;
}

function hideSplitDrop() {
  if ($('splitDrop').hidden && overlayHeights.splitdrop === 0) return;
  $('splitDrop').hidden = true;
  requestOverlay('splitdrop', 0);
}

for (const half of document.querySelectorAll('#splitDrop .split-drop-half')) {
  half.addEventListener('dragover', (event) => {
    if (draggingTab === null || !event.dataTransfer.types.includes(TAB_DRAG_TYPE)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    half.classList.add('over');
  });
  half.addEventListener('dragleave', () => half.classList.remove('over'));
  half.addEventListener('drop', (event) => {
    if (draggingTab === null) return;
    event.preventDefault();
    const target = splitDropTarget();
    if (target) api.tabs.split(target.shown.id, target.dragged.id, half.dataset.side);
    endTabDrag();
  });
}

$('tabs').addEventListener('dragover', (event) => {
  if (draggingTab === null || !event.dataTransfer.types.includes(TAB_DRAG_TYPE)) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'move';
  markDropPlace(event.clientX);
});
$('tabs').addEventListener('drop', (event) => {
  if (draggingTab === null) return;
  event.preventDefault();
  const id = Number(event.dataTransfer.getData(TAB_DRAG_TYPE));
  const { place } = dropIndex(event.clientX);
  if (id === draggingTab) api.tabs.move(id, place);
  endTabDrag();
});
