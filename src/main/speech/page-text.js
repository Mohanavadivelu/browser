// @ts-check
'use strict';

// The scripts read aloud runs on a page, in the reader's isolated world (never the page's own
// world, and never with the browser's bridge). One finds the text to read; the other marks the
// sentence being read in reading mode, with the CSS Custom Highlight API (nothing is added to the
// article, and the page's own scripts can't see it).
const { librarySource, READER_WORLD } = require('../reader');

const BLOCKS = 'p, li, h1, h2, h3, h4, h5, h6, blockquote, pre, figcaption, dt, dd, td, th';
const MAX_BLOCKS = 4000;

// Evaluates to { title, blocks: [text], highlightable } for `mode`: 'page' (the article, or the
// whole page when there is none), 'selection', or 'here' (from the selection to the end).
function collectScript(mode) {
  return `${librarySource()}
;(() => {
  const mode = ${JSON.stringify(mode)};
  const reader = window.__sbReader;
  const clean = (text) => String(text || '').replace(/\\s+/g, ' ').trim();
  const lines = (text) => String(text || '').split(/\\n+/).map(clean).filter(Boolean).slice(0, ${MAX_BLOCKS});
  // The innermost blocks of text: a list item's paragraph, not the list.
  const blocksOf = (root) => {
    const found = [...root.querySelectorAll(${JSON.stringify(BLOCKS)})].filter((node) => !node.querySelector(${JSON.stringify(BLOCKS)}) && clean(node.textContent));
    return found.length ? found.slice(0, ${MAX_BLOCKS}) : [root];
  };
  reader.speech = null;
  const selection = window.getSelection();
  if (mode === 'selection') return { title: document.title, blocks: lines(selection ? selection.toString() : ''), highlightable: false };
  if (mode === 'here' && selection && selection.rangeCount) {
    const start = selection.getRangeAt(0);
    const range = document.createRange();
    range.setStart(start.startContainer, start.startOffset);
    range.setEndAfter(document.body.lastChild || document.body);
    return { title: document.title, blocks: lines(range.toString()), highlightable: false };
  }
  // Reading mode is open: its article, whose sentences can be marked as they are read.
  const overlay = reader.overlay;
  if (overlay && overlay.body) {
    const elements = blocksOf(overlay.body);
    reader.speech = { elements };
    return { title: document.title, blocks: elements.map((node) => clean(node.textContent)), highlightable: true };
  }
  // Otherwise the article as reading mode would find it, else the page's text.
  try {
    const article = new reader.Readability(document.cloneNode(true)).parse();
    if (article && article.content) {
      const parsed = new DOMParser().parseFromString(article.content, 'text/html');
      const blocks = blocksOf(parsed.body).map((node) => clean(node.textContent)).filter(Boolean);
      if (article.title && clean(article.title) !== blocks[0]) blocks.unshift(clean(article.title));
      return { title: article.title || document.title, blocks, highlightable: false };
    }
  } catch (error) {
    // No article: the page's text below.
  }
  return { title: document.title, blocks: lines(document.body ? document.body.innerText : ''), highlightable: false };
})()`;
}

// Marks characters [start, end) of block `block` (offsets in its text with spaces collapsed) and
// brings them into view; with block -1, takes the mark away.
function highlightScript(block, start, end) {
  return `(() => {
  const reader = window.__sbReader;
  const speech = reader && reader.speech;
  if (typeof CSS === 'undefined' || !CSS.highlights) return false;
  if (${block} < 0 || !speech || !reader.overlay) { CSS.highlights.delete('sb-reading'); return false; }
  const element = speech.elements[${block}];
  if (!element || !element.isConnected) return false;
  // Where each character of the collapsed text is in the element's text nodes.
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const places = [];
  let lastSpace = true;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.nodeValue;
    for (let i = 0; i < text.length; i += 1) {
      if (/\\s/.test(text[i])) {
        if (!lastSpace) places.push([node, i]);
        lastSpace = true;
      } else {
        places.push([node, i]);
        lastSpace = false;
      }
    }
  }
  const from = places[${start}];
  const to = places[Math.min(${end}, places.length) - 1];
  if (!from || !to) return false;
  const range = document.createRange();
  range.setStart(from[0], from[1]);
  range.setEnd(to[0], to[1] + 1);
  CSS.highlights.set('sb-reading', new Highlight(range));
  const box = range.getBoundingClientRect();
  const page = reader.overlay.page;
  if (page && (box.top < 90 || box.bottom > window.innerHeight - 150)) page.scrollBy({ top: box.top - window.innerHeight / 3, behavior: 'smooth' });
  return true;
})()`;
}

async function collectText(contents, mode) {
  const result = await contents.executeJavaScriptInIsolatedWorld(READER_WORLD, [{ code: collectScript(mode) }]);
  if (!result || !Array.isArray(result.blocks)) return { title: '', blocks: [], highlightable: false };
  return {
    title: typeof result.title === 'string' ? result.title.slice(0, 300) : '',
    blocks: result.blocks.filter((block) => typeof block === 'string').map((block) => block.slice(0, 20000)).slice(0, MAX_BLOCKS),
    highlightable: result.highlightable === true,
  };
}

function highlight(contents, block, start, end) {
  const safe = (n) => (Number.isInteger(n) ? n : -1);
  return contents.executeJavaScriptInIsolatedWorld(READER_WORLD, [{ code: highlightScript(safe(block), Math.max(0, safe(start)), Math.max(0, safe(end))) }]).catch(() => false);
}

module.exports = { collectText, highlight, collectScript, highlightScript };
