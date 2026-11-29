// @ts-check
'use strict';

// The scripts read aloud runs on a page, in the reader's isolated world (never the page's own
// world, and never with the browser's bridge). One finds the text to read, and which of the
// page's own paragraphs each piece of it is; the other marks the sentence being read with the
// CSS Custom Highlight API (nothing is added to the page, and the page's own scripts can't see
// it) and scrolls to keep it in view, unless the reader has scrolled somewhere else.
const { librarySource, READER_WORLD } = require('../reader');

const BLOCKS = 'p, li, h1, h2, h3, h4, h5, h6, blockquote, pre, figcaption, dt, dd, td, th';
const MAX_BLOCKS = 4000;
const MATCH_WINDOW = 400; // how far ahead a paragraph of the article is looked for on the page

// The colours the sentence being read can be marked in (Settings › Read aloud).
const HIGHLIGHT_COLORS = Object.freeze({
  blue: 'rgba(76, 141, 255, 0.32)',
  yellow: 'rgba(253, 214, 99, 0.6)',
  green: 'rgba(52, 195, 143, 0.38)',
});
const highlightColor = (name) => HIGHLIGHT_COLORS[name] ?? HIGHLIGHT_COLORS.blue;

// Evaluates to { title, blocks: [text], highlightable } for `mode`: 'page' (the article, or the
// whole page when there is none), 'selection', or 'here' (from the selection to the end). Each
// block that is one of the page's paragraphs, word for word, can be marked as it is read.
function collectScript(mode) {
  return `${librarySource()}
;(() => {
  const mode = ${JSON.stringify(mode)};
  const reader = window.__sbReader;
  const clean = (text) => String(text || '').replace(/\\s+/g, ' ').trim();
  const lines = (text) => String(text || '').split(/\\n+/).map(clean).filter(Boolean).slice(0, ${MAX_BLOCKS});
  // The innermost blocks of text: a list item's paragraph, not the list.
  const innermost = (root) => [...root.querySelectorAll(${JSON.stringify(BLOCKS)})].filter((node) => !node.querySelector(${JSON.stringify(BLOCKS)}) && clean(node.textContent));
  const blocksOf = (root) => {
    const found = innermost(root);
    return found.length ? found.slice(0, ${MAX_BLOCKS}) : [root];
  };
  if (typeof reader.speechCleanup === 'function') reader.speechCleanup();
  reader.speech = null;
  const overlay = reader.overlay && reader.overlay.body ? reader.overlay : null;
  // Follows the reading, until the reader scrolls (the page's own scrolling is told apart by
  // the time: what read aloud scrolls itself is ignored for a moment).
  const listen = (speech) => {
    const scrolled = () => { if (Date.now() > speech.autoUntil) speech.userScrolled = true; };
    const targets = [document, overlay && overlay.page].filter(Boolean);
    for (const target of targets) target.addEventListener('scroll', scrolled, { capture: true, passive: true });
    reader.speechCleanup = () => {
      for (const target of targets) target.removeEventListener('scroll', scrolled, { capture: true });
      reader.speechCleanup = null;
    };
  };
  const ready = (elements) => {
    const speech = { elements, scroller: overlay ? overlay.page : null, userScrolled: false, autoUntil: 0 };
    reader.speech = speech;
    listen(speech);
    return elements.some(Boolean);
  };
  // The page's own paragraph for each block of text, in order (null where there is none).
  const attach = (texts) => {
    const root = overlay ? overlay.body : document.body;
    if (!root) return [];
    const live = innermost(root).slice(0, ${MAX_BLOCKS * 2});
    const liveTexts = live.map((node) => clean(node.textContent));
    let from = 0;
    return texts.map((text) => {
      const end = Math.min(live.length, from + ${MATCH_WINDOW});
      for (let at = from; at < end; at += 1) {
        if (liveTexts[at] === text) {
          from = at + 1;
          return live[at];
        }
      }
      return null;
    });
  };
  const result = (title, blocks) => ({ title, blocks, highlightable: ready(attach(blocks)) });
  const selection = window.getSelection();
  if (mode === 'selection') return result(document.title, lines(selection ? selection.toString() : ''));
  if (mode === 'here' && selection && selection.rangeCount) {
    const start = selection.getRangeAt(0);
    const range = document.createRange();
    range.setStart(start.startContainer, start.startOffset);
    range.setEndAfter(document.body.lastChild || document.body);
    return result(document.title, lines(range.toString()));
  }
  // Reading mode is open: its article.
  if (overlay) {
    const elements = blocksOf(overlay.body);
    return { title: document.title, blocks: elements.map((node) => clean(node.textContent)), highlightable: ready(elements) };
  }
  // Otherwise the article as reading mode would find it, else the page's text.
  try {
    const article = new reader.Readability(document.cloneNode(true)).parse();
    if (article && article.content) {
      const parsed = new DOMParser().parseFromString(article.content, 'text/html');
      const blocks = blocksOf(parsed.body).map((node) => clean(node.textContent)).filter(Boolean);
      if (article.title && clean(article.title) !== blocks[0]) blocks.unshift(clean(article.title));
      return result(article.title || document.title, blocks);
    }
  } catch (error) {
    // No article: the page's text below.
  }
  return result(document.title, lines(document.body ? document.body.innerText : ''));
})()`;
}

// Marks characters [start, end) of block `block` (offsets in its text with spaces collapsed)
// in `color`, and with `follow`, brings them into view unless the reader scrolled away (then
// `away` is true while the sentence is out of view; `force` scrolls back to it anyway). With
// block -1, takes the mark away and stops listening. Evaluates to { ok, away }.
function highlightScript(block, start, end, { color = HIGHLIGHT_COLORS.blue, follow = true, force = false } = {}) {
  return `(() => {
  const reader = window.__sbReader;
  const speech = reader && reader.speech;
  if (typeof CSS === 'undefined' || !CSS.highlights) return { ok: false, away: false };
  if (${block} < 0 || !speech) {
    CSS.highlights.delete('sb-reading');
    if (reader && typeof reader.speechCleanup === 'function') reader.speechCleanup();
    return { ok: false, away: false };
  }
  const element = speech.elements[${block}];
  if (!element || !element.isConnected) { CSS.highlights.delete('sb-reading'); return { ok: false, away: false }; }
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
  if (!from || !to) return { ok: false, away: false };
  const range = document.createRange();
  range.setStart(from[0], from[1]);
  range.setEnd(to[0], to[1] + 1);
  CSS.highlights.set('sb-reading', new Highlight(range));
  // Reading mode's article is in a shadow root, with its own style for the mark.
  const root = element.getRootNode();
  if (root instanceof ShadowRoot) {
    let style = root.getElementById('sb-reading-color');
    if (!style) {
      style = document.createElement('style');
      style.id = 'sb-reading-color';
      root.append(style);
    }
    const rule = '::highlight(sb-reading) { background-color: ' + ${JSON.stringify(color)} + '; }';
    if (style.textContent !== rule) style.textContent = rule;
  }
  const box = range.getBoundingClientRect();
  const height = window.innerHeight;
  const visible = box.bottom > 0 && box.top < height && (box.width > 0 || box.height > 0);
  if (${force} || (speech.userScrolled && visible)) speech.userScrolled = false;
  if (!${follow}) return { ok: true, away: false };
  if (speech.userScrolled) return { ok: true, away: !visible };
  if (box.top < 90 || box.bottom > height - 150) {
    // The nearest box that scrolls: reading mode's page, a scrolling part of the page, or the page.
    let scroller = speech.scroller;
    for (let node = element.parentElement; !scroller && node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
      const overflow = getComputedStyle(node).overflowY;
      if ((overflow === 'auto' || overflow === 'scroll' || overflow === 'overlay') && node.scrollHeight > node.clientHeight + 1) scroller = node;
    }
    const top = scroller && scroller !== speech.scroller ? scroller.getBoundingClientRect().top : 0;
    speech.autoUntil = Date.now() + 1500;
    (scroller || window).scrollBy({ top: box.top - top - height / 3, behavior: 'smooth' });
  }
  return { ok: true, away: false };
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

// Marks a sentence; resolves to { ok, away }.
async function highlight(contents, block, start, end, options = {}) {
  const safe = (n) => (Number.isInteger(n) ? n : -1);
  const code = highlightScript(safe(block), Math.max(0, safe(start)), Math.max(0, safe(end)), {
    color: highlightColor(options.color),
    follow: options.follow !== false,
    force: options.force === true,
  });
  try {
    const result = await contents.executeJavaScriptInIsolatedWorld(READER_WORLD, [{ code }]);
    return { ok: result?.ok === true, away: result?.away === true };
  } catch {
    return { ok: false, away: false };
  }
}

// The mark's colour on the page itself (a stylesheet of the browser's, which the page can't
// see); resolves to its key, to take it away again.
function paintHighlight(contents, color) {
  return contents.insertCSS(`::highlight(sb-reading) { background-color: ${highlightColor(color)}; }`, { cssOrigin: 'user' }).catch(() => null);
}

function unpaintHighlight(contents, key) {
  if (key) contents.removeInsertedCSS(key).catch(() => {});
}

module.exports = { collectText, highlight, collectScript, highlightScript, paintHighlight, unpaintHighlight, HIGHLIGHT_COLORS, highlightColor };
