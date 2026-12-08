'use strict';

const { isAllowedUrl, engineFor } = require('./security/navigation');

const MAX_LABEL_TEXT = 30;
const MAX_SEARCH_TEXT = 500;
const MAX_SUGGESTIONS = 5;

const menuLabel = (value) => String(value).replace(/[\r\n\t]+/g, ' ').replace(/&/g, '&&');

function trimSeparators(items) {
  const result = [];
  for (const item of items) {
    if (item.type === 'separator' && (result.length === 0 || result.at(-1).type === 'separator')) continue;
    result.push(item);
  }
  if (result.at(-1)?.type === 'separator') result.pop();
  return result;
}

// Builds the right-click menu for a page. `actions` does the work; only http(s) links, images,
// videos and sounds are ever offered, so a page cannot place a dangerous address in the menu.
function buildContextMenuTemplate(params, actions) {
  const items = [];
  const separator = () => items.push({ type: 'separator' });
  const flags = params.editFlags ?? {};

  const link = params.linkURL && isAllowedUrl(params.linkURL) ? params.linkURL : '';
  if (link) {
    items.push(
      { label: 'Open link in new tab', click: () => actions.openInNewTab(link) },
      { label: 'Copy link address', click: () => actions.copyText(link) },
    );
    separator();
  }

  const image = params.mediaType === 'image' && params.srcURL && isAllowedUrl(params.srcURL) ? params.srcURL : '';
  if (image) {
    items.push(
      { label: 'Save image as…', click: () => actions.saveImage(image) },
      { label: 'Copy image', click: () => actions.copyImage(params.x, params.y) },
      { label: 'Copy image address', click: () => actions.copyText(image) },
    );
    separator();
  }

  // Only a plain file can be saved: a video played from pieces (a blob: address, as streaming
  // sites use) or protected by the site is never offered.
  const mediaKind = params.mediaType === 'video' || params.mediaType === 'audio' ? params.mediaType : '';
  const media = mediaKind && params.srcURL && isAllowedUrl(params.srcURL) && actions.saveMedia ? params.srcURL : '';
  if (media) {
    items.push(
      { label: `Save ${mediaKind} as…`, click: () => actions.saveMedia(media, mediaKind) },
      { label: `Copy ${mediaKind} address`, click: () => actions.copyText(media) },
      { label: `Open ${mediaKind} in new tab`, click: () => actions.openInNewTab(media) },
    );
    separator();
  }

  // Spell checking: a misspelled word in a text box offers what it may have meant, and to add it
  // to the dictionary.
  if (params.isEditable && params.misspelledWord && actions.replaceMisspelling) {
    const suggestions = (params.dictionarySuggestions ?? []).slice(0, MAX_SUGGESTIONS);
    if (suggestions.length) {
      for (const word of suggestions) items.push({ label: menuLabel(word), click: () => actions.replaceMisspelling(word) });
    } else {
      items.push({ label: 'No spelling suggestions', enabled: false });
    }
    items.push({ label: 'Add to dictionary', click: () => actions.addToDictionary(params.misspelledWord) });
    separator();
  }

  if (params.isEditable) {
    items.push(
      { label: 'Cut', enabled: flags.canCut !== false, click: () => actions.edit('cut') },
      { label: 'Copy', enabled: flags.canCopy !== false, click: () => actions.edit('copy') },
      { label: 'Paste', enabled: flags.canPaste !== false, click: () => actions.edit('paste') },
      { label: 'Select all', enabled: flags.canSelectAll !== false, click: () => actions.edit('selectAll') },
    );
  } else if (params.selectionText?.trim()) {
    const text = params.selectionText.trim().slice(0, MAX_SEARCH_TEXT);
    const collapsed = text.replace(/[\r\n\t]+/g, ' ');
    const short = collapsed.length > MAX_LABEL_TEXT ? `${collapsed.slice(0, MAX_LABEL_TEXT)}…` : collapsed;
    if (actions.readAloud) {
      items.push(
        { label: 'Read selection aloud', click: () => actions.readAloud('selection') },
        { label: 'Read the page from here', click: () => actions.readAloud('here') },
      );
      separator();
    }
    items.push(
      { label: 'Copy', click: () => actions.edit('copy') },
      { label: `Search ${engineFor(actions.searchEngine?.()).name} for “${menuLabel(short)}”`, click: () => actions.searchFor(text) },
    );
  }

  if (!params.isEditable && actions.navigation) {
    separator();
    const nav = actions.navigation;
    items.push(
      { label: 'Back', enabled: nav.canGoBack(), click: () => nav.back() },
      { label: 'Forward', enabled: nav.canGoForward(), click: () => nav.forward() },
      { label: 'Reload', click: () => nav.reload() },
    );
  }
  return trimSeparators(items);
}

// Shows the menu for a page or for the browser's own text boxes.
function attachContextMenu(contents, win, makeActions) {
  const { Menu } = require('electron');
  contents.on('context-menu', (_event, params) => {
    if (contents.isDestroyed() || win.isDestroyed()) return;
    const template = buildContextMenuTemplate(params, makeActions(contents));
    if (template.length === 0) return;
    Menu.buildFromTemplate(template).popup({ window: win });
  });
}

module.exports = { buildContextMenuTemplate, attachContextMenu };
