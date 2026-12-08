'use strict';

// Keyboard shortcuts, handled in the main process because there is no application menu.
// `source` is the web contents the key was pressed in.
function createShortcutHandler({ tabs, host, ui, actions }) {
  return function onBeforeInput(event, input, source) {
    if (input.type !== 'keyDown') return;
    // On Windows, AltGr is reported as control+alt; exclude it from Ctrl shortcuts.
    const ctrl = (input.control || input.meta) && !input.alt;
    const key = input.key.toLowerCase();
    const inPage = Boolean(source) && source === tabs.active?.view?.webContents;
    // In full screen a page gets Esc for itself (to close its own pop-ups, say); holding Esc,
    // or pressing it in the browser's own bars, leaves full screen. F11 always does.
    const escapeLeavesFullscreen = !inPage || input.isAutoRepeat;
    const recordingActive = actions.isRecording ? actions.isRecording() : true;
    let handled = true;

    if (input.key === 'F11') host.toggleFullscreen();
    // Shift+Esc: what uses memory (Library › Memory).
    else if (input.key === 'Escape' && input.shift && !ctrl && !input.alt) actions.openLibrary('memory');
    else if (input.key === 'Escape' && host.mode.findOpen) host.closeFind();
    // Esc in the address bar closes its suggestion list first.
    else if (input.key === 'Escape' && host.mode.suggestionsHeight > 0 && !inPage) handled = false;
    else if (input.key === 'Escape' && host.mode.fullscreen && !host.mode.htmlFullscreen && escapeLeavesFullscreen) host.exitFullscreen();
    else if (ctrl && input.shift && key === 'n') tabs.create({ isPrivate: true });
    else if (ctrl && input.shift && key === 'a') {
      // Search the open tabs: a list in the toolbar, which takes the keyboard.
      if (!host.mode.htmlFullscreen) {
        host.setRevealed(true);
        ui.webContents.focus();
        ui.webContents.send('ui:tab-search');
      } else {
        handled = false;
      }
    }
    else if (ctrl && input.shift && key === 't') tabs.reopenClosed();
    else if (ctrl && input.shift && key === 'o') actions.openLibrary('bookmarks');
    else if (ctrl && input.shift && key === 'b') actions.toggleBookmarksBar();
    else if (ctrl && input.shift && key === 'e') actions.toggleRecording();
    else if (ctrl && input.shift && key === 'm' && recordingActive) actions.addMarker();
    else if ((ctrl && input.shift && key === 'r') || (ctrl && input.key === 'F5')) tabs.reloadIgnoringCache();
    else if (ctrl && input.shift && key === 'p' && recordingActive) actions.togglePause();
    else if (ctrl && input.shift && key === 's') actions.screenshot();
    else if (ctrl && input.shift && key === 'f') actions.fullScreenshot();
    // Read aloud: start, or pause and resume.
    else if (ctrl && input.shift && key === 'u') actions.readAloud();
    // A new tab beside this one, as a split.
    else if (ctrl && input.shift && key === 'l') actions.splitWithNewTab();
    else if (ctrl && !input.shift && key === 't') tabs.create();
    // A pinned tab isn't closed by the shortcut (closed by accident, it would be gone for good):
    // its right-click menu closes it.
    else if (ctrl && !input.shift && key === 'w') {
      if (tabs.active?.pinned) actions.notify?.('Pinned tabs close from their right-click menu.');
      else tabs.close(tabs.activeId);
    }
    else if (ctrl && !input.shift && key === 'f') actions.find();
    else if (ctrl && !input.shift && key === 'p') actions.print();
    else if (ctrl && !input.shift && key === 'h') actions.openLibrary('history');
    else if (ctrl && !input.shift && key === 'j') actions.openLibrary('downloads');
    else if (ctrl && !input.alt && (input.key === '+' || input.key === '=')) actions.zoom(1);
    else if (ctrl && !input.alt && (input.key === '-' || input.key === '_')) actions.zoom(-1);
    else if (ctrl && !input.alt && input.key === '0') actions.zoom(0);
    else if (ctrl && !input.shift && key === 'l') {
      if (!host.mode.htmlFullscreen) {
        host.setRevealed(true);
        ui.webContents.focus();
        ui.webContents.send('ui:focus-address');
      } else {
        handled = false;
      }
    } else if (ctrl && !input.shift && key === 'd') actions.openStar();
    else if ((ctrl && !input.shift && key === 'r') || input.key === 'F5') tabs.reload();
    else if (input.alt && input.key === 'ArrowLeft') tabs.back();
    else if (input.alt && input.key === 'ArrowRight') tabs.forward();
    else if (ctrl && input.key === 'Tab') tabs.activateRelative(input.shift ? -1 : 1);
    else handled = false;

    if (handled) event.preventDefault();
  };
}

module.exports = { createShortcutHandler };
