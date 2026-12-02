'use strict';

// What each of the browser's own views was last sent, so that an update which changes nothing
// they show is not sent at all. A page playing a video changes the tabs' state every few seconds
// for hours (its sound comes and goes, the shield counts its trackers): without this, each one
// sent every tab's details, icons included, and the toolbar drew the whole tab strip again.
//
// Tab icons are data: URLs of a few KB each: a tab's `favicon` is only in a message when it
// changed since the last one that view was sent (`withIcons` puts the others back on the
// view's side). `forget(view)` starts a view over, when its page loads again.
class StatePusher {
  constructor() {
    this.sent = new Map(); // view -> { text, icons: Map(tab id -> favicon) }
  }

  forget(view) {
    this.sent.delete(view);
  }

  // The toolbar's message for `state` ({ tabs: [{ id, favicon, ... }], ... }), or null when it
  // would change nothing.
  tabsMessage(view, state) {
    const last = this.sent.get(view);
    const icons = new Map();
    let iconsChanged = !last;
    const bare = [];
    const tabs = state.tabs.map((tab) => {
      const { favicon, ...rest } = tab;
      icons.set(tab.id, favicon);
      bare.push(rest);
      if (last && last.icons.get(tab.id) === favicon) return rest;
      iconsChanged = true;
      return tab;
    });
    const text = JSON.stringify({ ...state, tabs: bare });
    if (!iconsChanged && last.text === text) return null;
    this.sent.set(view, { text, icons });
    return { ...state, tabs };
  }

  // Any other view's message: `value` itself, or null when it is what that view was sent last.
  message(view, value) {
    const text = JSON.stringify(value) ?? 'undefined';
    if (this.sent.get(view)?.text === text) return null;
    this.sent.set(view, { text, icons: new Map() });
    return value;
  }
}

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

module.exports = { StatePusher, withIcons };
