'use strict';

const { IdleTracker } = require('./idle-tracker');
const { isLive } = require('./live');

const DEFAULT_IDLE_MS = 5000;
const CURSOR_CSS = '*, *::before, *::after { cursor: none !important; }';

// In full screen, after a period without mouse or keyboard activity, hides the top bar
// and the mouse pointer. Any activity brings the pointer back. Uses user-origin CSS so
// nothing is injected into web pages' JavaScript world and page CSP cannot block it.
class FullscreenIdle {
  constructor({ host, tabs, idleMs = DEFAULT_IDLE_MS, checkMs = 250 }) {
    this.host = host;
    this.tabs = tabs;
    this.checkMs = checkMs;
    this.cursorHidden = false;
    this.cssKeys = new Map(); // WebContents -> inserted CSS key
    this.timer = null;
    this.tracker = new IdleTracker({
      idleMs,
      onIdle: () => this.handleIdle(),
      onActive: () => this.showCursor(),
    });
    this.onModeChange = () => this.sync();
    this.onTabViewChange = () => {
      if (this.cursorHidden) this.hideTabCursor();
    };
    host.on('mode-change', this.onModeChange);
    tabs.on('activated', this.onTabViewChange);
    tabs.on('navigated', this.onTabViewChange);
  }

  get immersive() {
    return this.host.mode.fullscreen || this.host.mode.htmlFullscreen;
  }

  sync() {
    if (this.immersive) {
      if (this.tracker.enable()) {
        this.timer = setInterval(() => this.tracker.check(), this.checkMs);
        this.timer.unref?.();
      }
    } else {
      this.tracker.disable();
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  activity() {
    this.tracker.activity();
  }

  handleIdle() {
    if (this.host.mode.revealed) {
      this.host.setRevealed(false);
      // Move keyboard focus off the hidden address bar.
      const activeContents = this.tabs.active?.view?.webContents;
      if (isLive(activeContents)) activeContents.focus();
    }
    this.hideCursor();
  }

  applyCursorCss(contents) {
    if (!isLive(contents) || this.cssKeys.has(contents)) return;
    // Reserve slot so concurrent calls don't leak duplicate keys.
    this.cssKeys.set(contents, null);
    contents.insertCSS(CURSOR_CSS, { cssOrigin: 'user' }).then((key) => {
      if (this.cursorHidden && this.cssKeys.has(contents) && isLive(contents)) {
        this.cssKeys.set(contents, key);
      } else if (isLive(contents)) {
        contents.removeInsertedCSS(key).catch(() => {});
      }
    }).catch(() => {
      if (this.cssKeys.get(contents) === null) this.cssKeys.delete(contents);
    });
  }

  hideCursor() {
    this.cursorHidden = true;
    this.hideTabCursor();
    for (const view of this.host.overlays ?? []) {
      this.applyCursorCss(view.webContents);
    }
  }

  hideTabCursor() {
    const active = this.tabs.active;
    if (active?.view?.webContents) this.applyCursorCss(active.view.webContents);
    const partner = active && typeof this.tabs.splitPartner === 'function' ? this.tabs.splitPartner(active.id) : null;
    if (partner?.view?.webContents) this.applyCursorCss(partner.view.webContents);
  }

  showCursor() {
    this.cursorHidden = false;
    for (const [contents, key] of this.cssKeys) {
      if (key && isLive(contents)) contents.removeInsertedCSS(key).catch(() => {});
    }
    this.cssKeys.clear();
  }

  dispose() {
    this.tracker.disable();
    clearInterval(this.timer);
    this.timer = null;
    this.showCursor();
    this.host.off?.('mode-change', this.onModeChange);
    this.tabs.off?.('activated', this.onTabViewChange);
    this.tabs.off?.('navigated', this.onTabViewChange);
  }
}

module.exports = { FullscreenIdle, DEFAULT_IDLE_MS, CURSOR_CSS };
