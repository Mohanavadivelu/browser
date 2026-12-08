// Reading mode, run in an isolated world of the page (never the page's own scripts' world, and
// never with the browser's bridge): it shows the page's article, as Mozilla's Readability finds
// it, over the page in a calm layout, or closes it again if it is open. The article only ever
// holds the page's own content, cleaned of scripts, frames, forms and event handlers, inside a
// closed shadow root. It evaluates to true (opened), false (closed) or null (no article found).
/* global Readability */
(() => {
  const reader = window.__sbReader;
  if (reader.overlay) {
    reader.overlay.close();
    return false;
  }
  const article = new reader.Readability(document.cloneNode(true)).parse();
  if (!article || !article.content) return null;

  // The article, cleaned with a strict tag and attribute allowlist (parsed inert first).
  const parsed = new DOMParser().parseFromString(article.content, 'text/html');
  const DROP_TAGS = new Set([
    'script', 'style', 'link', 'meta', 'iframe', 'frame', 'frameset', 'object', 'embed',
    'applet', 'form', 'input', 'button', 'select', 'textarea', 'noscript', 'base', 'svg',
    'math', 'template', 'head', 'title',
  ]);
  const ALLOWED_TAGS = new Set([
    'p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre', 'code',
    'em', 'i', 'strong', 'b', 'u', 's', 'del', 'ins', 'mark', 'sub', 'sup', 'small',
    'abbr', 'cite', 'q', 'time', 'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'figure', 'figcaption',
    'img', 'picture', 'source', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
    'caption', 'colgroup', 'col', 'a', 'div', 'section', 'article', 'aside', 'header',
    'footer', 'main', 'span', 'details', 'summary', 'ruby', 'rt', 'rp', 'wbr', 'audio', 'video',
  ]);
  const ALLOWED_ATTRS = {
    a: new Set(['href', 'title']),
    img: new Set(['src', 'srcset', 'alt', 'title', 'width', 'height']),
    source: new Set(['src', 'srcset', 'media', 'type']),
    video: new Set(['src', 'poster', 'controls', 'width', 'height']),
    audio: new Set(['src', 'controls']),
    th: new Set(['colspan', 'rowspan', 'scope']),
    td: new Set(['colspan', 'rowspan']),
    time: new Set(['datetime']),
    details: new Set(['open']),
    abbr: new Set(['title']),
    q: new Set(['cite']),
    blockquote: new Set(['cite']),
  };
  const GLOBAL_ATTRS = new Set(['lang', 'dir']);
  const safeUrl = (raw, { allowMailto = false, allowDataImage = false } = {}) => {
    const cleaned = String(raw ?? '').replace(/[\u0000-\u001f\u007f]+/g, '').trim();
    if (!cleaned) return '';
    if (allowDataImage && /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,[a-z0-9+/=\s]+$/i.test(cleaned)) return cleaned;
    try {
      const parsedUrl = new URL(cleaned, location.href);
      if (parsedUrl.protocol === 'http:' || parsedUrl.protocol === 'https:') return parsedUrl.href;
      if (allowMailto && parsedUrl.protocol === 'mailto:') return parsedUrl.href;
    } catch {
      return '';
    }
    return '';
  };
  const sanitizeSrcset = (raw) => String(raw ?? '')
    .split(',')
    .map((part) => part.trim())
    .map((part) => {
      const pieces = part.split(/\s+/);
      const url = safeUrl(pieces[0], { allowDataImage: true });
      if (!url) return '';
      const descriptor = pieces[1] && /^\d+(?:\.\d+)?[wx]$/i.test(pieces[1]) ? ` ${pieces[1]}` : '';
      return `${url}${descriptor}`;
    })
    .filter(Boolean)
    .join(', ');
  const cleanTree = (parent) => {
    for (const child of [...parent.childNodes]) {
      if (child.nodeType === Node.COMMENT_NODE) {
        child.remove();
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      const tag = child.tagName.toLowerCase();
      if (DROP_TAGS.has(tag) || tag.includes('-')) {
        child.remove();
        continue;
      }
      cleanTree(child);
      if (!ALLOWED_TAGS.has(tag)) {
        child.replaceWith(...child.childNodes);
        continue;
      }
      const allowed = ALLOWED_ATTRS[tag];
      for (const attribute of [...child.attributes]) {
        const name = attribute.name.toLowerCase();
        if (!GLOBAL_ATTRS.has(name) && !allowed?.has(name)) {
          child.removeAttribute(attribute.name);
          continue;
        }
        if (name === 'href') {
          const ok = safeUrl(attribute.value, { allowMailto: tag === 'a' });
          if (ok) child.setAttribute('href', ok);
          else child.removeAttribute(attribute.name);
        } else if (name === 'src' || name === 'poster') {
          const ok = safeUrl(attribute.value, { allowDataImage: tag === 'img' || tag === 'source' });
          if (ok) child.setAttribute(name, ok);
          else child.removeAttribute(attribute.name);
        } else if (name === 'srcset') {
          const ok = sanitizeSrcset(attribute.value);
          if (ok) child.setAttribute('srcset', ok);
          else child.removeAttribute(attribute.name);
        } else if (name === 'cite') {
          const ok = safeUrl(attribute.value);
          if (ok) child.setAttribute('cite', ok);
          else child.removeAttribute(attribute.name);
        }
      }
      if (tag === 'a' && child.hasAttribute('href')) child.setAttribute('rel', 'noopener noreferrer');
    }
  };
  cleanTree(parsed.body);

  const host = document.createElement('simple-browser-reader');
  const root = host.attachShadow({ mode: 'closed' });
  const SIZES = [15, 17, 19, 21, 24, 27];
  const THEMES = ['light', 'sepia', 'dark'];
  let size = reader.size ?? 2;
  let theme = reader.theme ?? 'light';

  const OVERLAY_CSS = `
    :host { all: initial; }
    .sbr-page { position: fixed; inset: 0; z-index: 2147483647; overflow-y: auto; font: 400 19px/1.65 Georgia, "Iowan Old Style", "Times New Roman", serif; }
    .sbr-page.sbr-light { background: #fbfbf9; color: #202124; }
    .sbr-page.sbr-sepia { background: #f4ecd8; color: #3b2f1e; }
    .sbr-page.sbr-dark { background: #1e1f22; color: #dcdde0; }
    .sbr-bar { position: sticky; top: 0; display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 10px 16px; font: 13px "Segoe UI", system-ui, sans-serif; }
    .sbr-light .sbr-bar { background: rgba(251, 251, 249, .95); border-bottom: 1px solid #e3e3df; }
    .sbr-sepia .sbr-bar { background: rgba(244, 236, 216, .95); border-bottom: 1px solid #e0d3b5; }
    .sbr-dark .sbr-bar { background: rgba(30, 31, 34, .95); border-bottom: 1px solid #3c3d42; }
    .sbr-bar .sbr-site { flex: 1; min-width: 120px; opacity: .75; }
    button { min-width: 36px; height: 34px; padding: 0 12px; border: 1px solid currentColor; border-radius: 6px; background: none; color: inherit; font: inherit; cursor: pointer; opacity: .85; }
    button:hover { opacity: 1; }
    button:focus-visible { outline: 2px solid #4c8dff; outline-offset: 2px; }
    button[aria-pressed="true"] { background: rgba(127, 127, 127, .2); }
    article { max-width: 680px; margin: 0 auto; padding: 32px 24px 80px; }
    h1.sbr-title { margin: 0 0 8px; font-size: 1.8em; line-height: 1.2; }
    .sbr-byline { margin: 0 0 28px; font: 14px "Segoe UI", system-ui, sans-serif; opacity: .7; }
    .sbr-content img, .sbr-content video, .sbr-content figure { max-width: 100%; height: auto; }
    .sbr-content pre { overflow-x: auto; padding: 12px; border-radius: 6px; background: rgba(127, 127, 127, .12); font-size: .85em; }
    .sbr-content a { color: #2a62c9; }
    .sbr-dark .sbr-content a { color: #8ab4ff; }
    .sbr-content blockquote { margin: 1em 0; padding-left: 1em; border-left: 3px solid rgba(127, 127, 127, .4); opacity: .9; }
    ::highlight(sb-reading) { background-color: rgba(76, 141, 255, 0.32); }
    @media print {
      .sbr-page { position: static; overflow: visible; background: #fff !important; color: #000 !important; }
      .sbr-bar { display: none; }
    }
  `;
  let fallbackStyle = null;
  if (typeof CSSStyleSheet === 'function' && 'adoptedStyleSheets' in root) {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(OVERLAY_CSS);
    root.adoptedStyleSheets = [sheet];
  } else {
    fallbackStyle = document.createElement('style');
    fallbackStyle.textContent = OVERLAY_CSS;
  }

  const page = document.createElement('div');
  page.className = `sbr-page sbr-${theme}`;
  page.setAttribute('role', 'dialog');
  page.setAttribute('aria-label', 'Reading mode');
  page.tabIndex = -1;
  const bar = document.createElement('div');
  bar.className = 'sbr-bar';
  const site = document.createElement('span');
  site.className = 'sbr-site';
  site.textContent = `Reading mode · ${article.siteName || location.hostname}`;
  const button = (label, title, onClick) => {
    const node = document.createElement('button');
    node.type = 'button';
    node.textContent = label;
    node.title = title;
    node.setAttribute('aria-label', title);
    node.addEventListener('click', onClick);
    return node;
  };
  const body = document.createElement('article');
  const applySize = () => { body.style.fontSize = `${SIZES[size]}px`; };
  const smaller = button('A−', 'Smaller text', () => { size = Math.max(0, size - 1); reader.size = size; applySize(); });
  const larger = button('A+', 'Larger text', () => { size = Math.min(SIZES.length - 1, size + 1); reader.size = size; applySize(); });
  const themeButtons = THEMES.map((name) => {
    const node = button(name[0].toUpperCase() + name.slice(1), `${name[0].toUpperCase() + name.slice(1)} page`, () => {
      theme = name;
      reader.theme = name;
      page.className = `sbr-page sbr-${name}`;
      for (const other of themeButtons) other.setAttribute('aria-pressed', String(other === node));
    });
    node.setAttribute('aria-pressed', String(name === theme));
    return node;
  });
  const print = button('Print', 'Print the article', () => window.print());
  const close = button('Close', 'Close reading mode (Esc)', () => reader.overlay.close());
  bar.append(site, smaller, larger, ...themeButtons, print, close);

  const title = document.createElement('h1');
  title.className = 'sbr-title';
  title.textContent = article.title || document.title;
  const byline = document.createElement('p');
  byline.className = 'sbr-byline';
  const pubDate = article.publishedTime ? new Date(article.publishedTime) : null;
  const dateText = pubDate && !Number.isNaN(pubDate.getTime()) ? pubDate.toLocaleDateString() : '';
  byline.textContent = [article.byline, dateText].filter(Boolean).join(' · ');
  const content = document.createElement('div');
  content.className = 'sbr-content';
  content.append(...[...parsed.body.childNodes].map((node) => document.importNode(node, true)));
  body.append(title);
  if (byline.textContent) body.append(byline);
  body.append(content);
  applySize();
  page.append(bar, body);
  if (fallbackStyle) root.append(fallbackStyle);
  root.append(page);

  // Only the article prints, and the page under it doesn't scroll. Use constructable stylesheets
  // when supported so strict page style-src CSPs don't block reading mode print styles.
  const PRINT_CSS = '@media print { body { display: none !important; } }';
  let printSheet = null;
  let printStyle = null;
  if (typeof CSSStyleSheet === 'function' && 'adoptedStyleSheets' in document) {
    printSheet = new CSSStyleSheet();
    printSheet.replaceSync(PRINT_CSS);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, printSheet];
  } else {
    printStyle = document.createElement('style');
    printStyle.textContent = PRINT_CSS;
    (document.head || document.documentElement).append(printStyle);
  }
  const overflow = document.documentElement.style.overflow;
  document.documentElement.style.overflow = 'hidden';
  document.documentElement.append(host);
  const onKey = (event) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      reader.overlay.close();
    }
  };
  window.addEventListener('keydown', onKey, true);
  // Read aloud finds the article's paragraphs here, and marks the sentence it is reading.
  reader.overlay = {
    body,
    page,
    close() {
      window.removeEventListener('keydown', onKey, true);
      if (typeof CSS !== 'undefined' && CSS.highlights) CSS.highlights.delete('sb-reading');
      if (typeof reader.speechCleanup === 'function') reader.speechCleanup();
      reader.speech = null;
      host.remove();
      if (printSheet) document.adoptedStyleSheets = document.adoptedStyleSheets.filter((sheet) => sheet !== printSheet);
      printStyle?.remove();
      document.documentElement.style.overflow = overflow;
      reader.overlay = null;
    },
  };
  page.focus();
  return true;
})();
