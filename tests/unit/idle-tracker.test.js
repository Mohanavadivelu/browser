'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { IdleTracker } = require('../../src/main/idle-tracker');

function createTracker(idleMs = 5000) {
  const clock = { time: 0 };
  const events = [];
  const tracker = new IdleTracker({
    idleMs,
    now: () => clock.time,
    onIdle: () => events.push('idle'),
    onActive: () => events.push('active'),
  });
  return { tracker, clock, events };
}

test('goes idle only after the full idle period without activity', () => {
  const { tracker, clock, events } = createTracker();
  tracker.enable();
  clock.time = 4999;
  tracker.check();
  assert.deepEqual(events, []);
  clock.time = 5000;
  tracker.check();
  assert.deepEqual(events, ['idle']);
  tracker.check();
  assert.deepEqual(events, ['idle']);
});

test('activity restarts the countdown and wakes an idle tracker', () => {
  const { tracker, clock, events } = createTracker();
  tracker.enable();
  clock.time = 4000;
  tracker.activity();
  clock.time = 8000;
  tracker.check();
  assert.deepEqual(events, []);
  clock.time = 9000;
  tracker.check();
  tracker.activity();
  assert.deepEqual(events, ['idle', 'active']);
});

test('FullscreenIdle hides cursor via user-origin CSS on active tab, split partner, and overlays without main-world JS', async () => {
  const { EventEmitter } = require('node:events');
  const { FullscreenIdle } = require('../../src/main/fullscreen-idle');
  const makeContents = () => {
    const inserted = [];
    const removed = [];
    return {
      inserted,
      removed,
      focused: false,
      isDestroyed: () => false,
      focus: function () { this.focused = true; },
      insertCSS: async (css, opts) => { inserted.push({ css, opts }); return `k-${inserted.length}`; },
      removeInsertedCSS: async (key) => { removed.push(key); },
    };
  };
  const host = new EventEmitter();
  host.mode = { fullscreen: true, htmlFullscreen: false, revealed: true };
  host.setRevealed = (v) => { host.mode.revealed = v; };
  const overlayContents = makeContents();
  host.overlays = [{ webContents: overlayContents }];
  const left = { id: 1, view: { webContents: makeContents() } };
  const right = { id: 2, view: { webContents: makeContents() } };
  const tabs = new EventEmitter();
  tabs.active = left;
  tabs.splitPartner = (id) => (id === 1 ? right : null);

  const idle = new FullscreenIdle({ host, tabs, idleMs: 5000, checkMs: 1000 });
  idle.handleIdle();
  await new Promise((r) => setImmediate(r));
  assert.equal(host.mode.revealed, false);
  assert.equal(left.view.webContents.focused, true);
  assert.equal(left.view.webContents.inserted[0].opts.cssOrigin, 'user');
  assert.equal(right.view.webContents.inserted.length, 1);
  assert.equal(overlayContents.inserted.length, 1);
  idle.showCursor();
  assert.deepEqual(left.view.webContents.removed, ['k-1']);
  assert.deepEqual(right.view.webContents.removed, ['k-1']);
  assert.deepEqual(overlayContents.removed, ['k-1']);
  idle.dispose();
});

test('enabling twice does not reset the countdown', () => {
  const { tracker, clock, events } = createTracker();
  assert.equal(tracker.enable(), true);
  clock.time = 3000;
  assert.equal(tracker.enable(), false);
  clock.time = 5000;
  tracker.check();
  assert.deepEqual(events, ['idle']);
});

test('disabling while idle restores activity and stops tracking', () => {
  const { tracker, clock, events } = createTracker();
  tracker.enable();
  clock.time = 6000;
  tracker.check();
  tracker.disable();
  assert.deepEqual(events, ['idle', 'active']);
  clock.time = 20000;
  tracker.check();
  tracker.activity();
  assert.deepEqual(events, ['idle', 'active']);
});

test('FullscreenIdle hides cursor via user-origin CSS on active tab, split partner, and overlays without main-world JS', async () => {
  const { EventEmitter } = require('node:events');
  const { FullscreenIdle } = require('../../src/main/fullscreen-idle');
  const makeContents = () => {
    const inserted = [];
    const removed = [];
    return {
      inserted,
      removed,
      focused: false,
      isDestroyed: () => false,
      focus: function () { this.focused = true; },
      insertCSS: async (css, opts) => { inserted.push({ css, opts }); return `k-${inserted.length}`; },
      removeInsertedCSS: async (key) => { removed.push(key); },
    };
  };
  const host = new EventEmitter();
  host.mode = { fullscreen: true, htmlFullscreen: false, revealed: true };
  host.setRevealed = (v) => { host.mode.revealed = v; };
  const overlayContents = makeContents();
  host.overlays = [{ webContents: overlayContents }];
  const left = { id: 1, view: { webContents: makeContents() } };
  const right = { id: 2, view: { webContents: makeContents() } };
  const tabs = new EventEmitter();
  tabs.active = left;
  tabs.splitPartner = (id) => (id === 1 ? right : null);

  const idle = new FullscreenIdle({ host, tabs, idleMs: 5000, checkMs: 1000 });
  idle.handleIdle();
  await new Promise((r) => setImmediate(r));
  assert.equal(host.mode.revealed, false);
  assert.equal(left.view.webContents.focused, true);
  assert.equal(left.view.webContents.inserted[0].opts.cssOrigin, 'user');
  assert.equal(right.view.webContents.inserted.length, 1);
  assert.equal(overlayContents.inserted.length, 1);
  idle.showCursor();
  assert.deepEqual(left.view.webContents.removed, ['k-1']);
  assert.deepEqual(right.view.webContents.removed, ['k-1']);
  assert.deepEqual(overlayContents.removed, ['k-1']);
  idle.dispose();
});
