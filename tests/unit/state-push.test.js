'use strict';

// Updates to the browser's own views: nothing is sent when nothing they show changed, and tab
// icons only when they changed (the toolbar puts the others back).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { StatePusher, withIcons } = require('../../src/main/state-push');
const { sanitizeSettings } = require('../../src/main/storage/settings');

const ICON_A = `data:image/png;base64,${'A'.repeat(4000)}`;
const ICON_B = `data:image/png;base64,${'B'.repeat(4000)}`;
const stateOf = (tabs, extra = {}) => ({ activeId: tabs[0]?.id ?? null, tabs, ...extra });
const tab = (id, more = {}) => ({ id, title: `Tab ${id}`, favicon: ICON_A, audible: false, blocked: 0, ...more });
const clone = (value) => JSON.parse(JSON.stringify(value));

test('the toolbar is not sent an update that changes nothing, and icons only once', () => {
  const pusher = new StatePusher();
  const ui = {};
  const first = pusher.tabsMessage(ui, stateOf([tab(1), tab(2)]));
  assert.equal(first.tabs[0].favicon, ICON_A, 'the first update has every icon');
  assert.equal(pusher.tabsMessage(ui, stateOf([tab(1), tab(2)])), null, 'the same state again is not sent');

  const sound = pusher.tabsMessage(ui, stateOf([tab(1, { audible: true }), tab(2)]));
  assert.equal(sound.tabs[0].audible, true);
  assert.ok(sound.tabs.every((item) => !('favicon' in item)), 'icons that did not change are left out');
  assert.ok(JSON.stringify(sound).length < 400, 'so the update is small');

  const icon = pusher.tabsMessage(ui, stateOf([tab(1, { audible: true }), tab(2, { favicon: ICON_B })]));
  assert.equal('favicon' in icon.tabs[0], false);
  assert.equal(icon.tabs[1].favicon, ICON_B, 'a changed icon is sent');

  pusher.forget(ui);
  const again = pusher.tabsMessage(ui, stateOf([tab(1, { audible: true }), tab(2, { favicon: ICON_B })]));
  assert.ok(again.tabs.every((item) => 'favicon' in item), 'a view that loaded again is sent everything');
});

test('the toolbar puts the icons back: it sees every state as built', () => {
  const pusher = new StatePusher();
  const ui = {};
  const icons = new Map();
  const states = [
    stateOf([tab(1), tab(2)]),
    stateOf([tab(1, { title: 'Playing' }), tab(2)]),
    stateOf([tab(1, { title: 'Playing' }), tab(2, { favicon: '' })]),
    stateOf([tab(2, { favicon: '' }), tab(3, { favicon: ICON_B })]),
    stateOf([tab(2, { favicon: ICON_A }), tab(3, { favicon: ICON_B })], { fullscreen: true }),
  ];
  for (const state of states) {
    const message = pusher.tabsMessage(ui, clone(state));
    if (message === null) continue;
    const seen = withIcons(clone(message), icons);
    assert.deepEqual(seen, state);
  }
  assert.deepEqual([...icons.keys()], [2, 3], 'icons of closed tabs are dropped');
  // The state asked for at start has every icon, and gives the toolbar them all.
  const fresh = new Map();
  withIcons(clone(states[0]), fresh);
  assert.equal(fresh.get(1), ICON_A);
});

test('the toolbar\'s own copy of withIcons is the same as this one', () => {
  const unix = (text) => text.replace(/\r\n/g, '\n');
  const source = unix(fs.readFileSync(path.join(__dirname, '../../src/renderer/toolbar-base.js'), 'utf8'));
  assert.ok(source.includes(unix(withIcons.toString())), 'toolbar-base.js has its own withIcons, which must be kept the same');
});

test('other views are sent a message only when it changed', () => {
  const pusher = new StatePusher();
  const indicator = {};
  const recording = { active: true, paused: false, baseMs: 0 };
  assert.deepEqual(pusher.message(indicator, { recording }), { recording });
  assert.equal(pusher.message(indicator, { recording: { ...recording } }), null);
  assert.ok(pusher.message(indicator, { recording: { ...recording, paused: true } }));
});

test('the saved session reads back as it was written, so an unchanged one is not written again', () => {
  const session = {
    urls: ['https://a.example/', 'https://b.example/', 'https://c.example/'],
    active: 1,
    groups: [{ name: 'Work', color: 'blue', collapsed: false, tabs: [0, 1] }],
    splits: [{ tabs: [1, 2], ratio: 0.5, focused: 'right' }],
  };
  assert.equal(JSON.stringify(sanitizeSettings({ session }).session), JSON.stringify(session));
});

test('the toolbar keeps unchanged tabs\' nodes, and the bookmarks bar is drawn only on change', () => {
  const tabsSource = fs.readFileSync(path.join(__dirname, '../../src/renderer/toolbar-tabs.js'), 'utf8');
  assert.match(tabsSource, /stripNodes\.get\(part\.key\) \?\? part\.draw\(\)/);
  assert.match(tabsSource, /renderTabs\(\{ fresh: true \}\)/, 'a drag ends with the strip drawn afresh');
  const appSource = fs.readFileSync(path.join(__dirname, '../../src/renderer/app.js'), 'utf8');
  assert.match(appSource, /renderBookmarksWhenChanged\(\)/);
  assert.match(appSource, /withIcons\(update, tabIcons\)/);
});
