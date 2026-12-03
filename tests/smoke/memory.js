'use strict';

// Smoke test for 0.19.0: Library › Memory (each tab's memory, Sleep and Close, the browser's own
// parts), putting other tabs to sleep and being told why some stayed awake, a tab's card in the
// strip, the notice for a tab using a lot of memory, and other tabs sleeping sooner while a video
// plays full screen. Run with: npm run smoke -- memory.js
const http = require('node:http');
const path = require('node:path');
const { app } = require('electron');
const { start, prepare } = require('../../src/main/app');
const { sleep, waitFor, createChecker, makeTempDir } = require('./helpers');

prepare();

const PAGES = {
  '/form': '<!doctype html><title>Q4 plan</title><body><textarea id="t"></textarea></body>',
};

async function main() {
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
  app.on('window-all-closed', () => {});
  const { check, finish } = createChecker();
  const work = makeTempDir('sb-memory-');
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    const url = new URL(req.url, 'http://x');
    const title = decodeURIComponent(url.pathname.split('/').pop() || 'Page');
    res.end(PAGES[url.pathname] ?? `<!doctype html><title>${title}</title><p>${title}</p>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const ctx = await start({ userDataDir: path.join(work, 'profile'), skipSingleInstanceLock: true, blockerFilters: '', quitOnClose: false });
  const { tabs, ui, settings, host, memory, memorySaver } = ctx;
  await waitFor(() => ctx.win.isVisible() && !ui.webContents.isLoading(), 'window ready', 30000);
  const evalIn = (contents, code) => contents.executeJavaScript(code);
  const notices = [];
  const send = ui.webContents.send;
  ui.webContents.send = function counted(channel, ...args) {
    if (channel === 'ui:notice') notices.push(args[0].text);
    return send.call(this, channel, ...args);
  };
  const loaded = (tab) => waitFor(() => tab.view && !tab.view.webContents.isLoading() && tab.view.webContents.getURL().startsWith(base), `tab ${tab.id} loaded`);

  const video = tabs.active;
  video.view.webContents.loadURL(`${base}/page/Video`).catch(() => {});
  const mail = tabs.create({ url: `${base}/page/Mail`, activate: false });
  const news = tabs.create({ url: `${base}/page/News`, activate: false });
  const form = tabs.create({ url: `${base}/form`, activate: false });
  const shop = tabs.create({ url: `${base}/page/Shop`, activate: false });
  for (const tab of [video, mail, news, form, shop]) await loaded(tab);
  await form.view.webContents.executeJavaScript("document.getElementById('t').value = 'A draft not sent yet'");

  // ---------- Library › Memory ----------
  ui.webContents.focus();
  ui.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape', modifiers: ['shift'] });
  await waitFor(() => tabs.active?.kind === 'internal', 'library opened', 5000).catch(() => {});
  const library = tabs.active;
  const page = library?.view.webContents;
  check('Shift+Esc opens Library › Memory', library?.kind === 'internal' && library.page === 'memory');
  await waitFor(async () => page && (await evalIn(page, "document.querySelectorAll('#memTabs .mem-row').length")) >= 6, 'memory rows', 8000).catch(() => {});
  const listed = await evalIn(page, `({
    total: document.getElementById('memTotal').textContent,
    summary: document.getElementById('memSummary').textContent,
    rows: [...document.querySelectorAll('#memTabs .mem-row')].map((row) => ({ name: row.querySelector('.name').textContent, mb: row.querySelector('.mb').textContent, sleep: !row.querySelector('button').disabled })),
    parts: [...document.querySelectorAll('#memParts .mem-part')].map((part) => part.textContent),
    hidden: document.getElementById('page-memory').hidden,
  })`);
  check('it lists every tab with its memory, and the total', !listed.hidden && /\d+(\.\d)? (MB|GB)/.test(listed.total) && /6 tabs awake/.test(listed.summary)
    && ['Video', 'Mail', 'News', 'Q4 plan', 'Shop', 'Library (this page)'].every((name) => listed.rows.some((row) => row.name === name && /\d (MB|KB|GB)/.test(row.mb))),
    JSON.stringify(listed).slice(0, 400));
  check("...and the browser's own parts", ['Graphics', 'Main process', 'Toolbar and panels'].every((name) => listed.parts.some((text) => text.startsWith(name))), listed.parts.join(' | '));
  check('the page on screen (this one) cannot be put to sleep from the list', listed.rows.find((row) => row.name === 'Library (this page)')?.sleep === false);

  const rowButton = (name, which) => evalIn(page, `[...document.querySelectorAll('#memTabs .mem-row')].find((row) => row.querySelector('.name').textContent === ${JSON.stringify(name)})?.querySelector('${which}')?.click()`);
  await rowButton('Shop', 'button');
  await waitFor(() => Boolean(shop.sleeping), 'shop asleep', 5000).catch(() => {});
  await waitFor(async () => /1 asleep/.test(await evalIn(page, "document.getElementById('memSummary').textContent")), 'listed asleep', 5000).catch(() => {});
  check("a tab's Sleep button puts it to sleep, and the page counts it asleep", Boolean(shop.sleeping)
    && /1 tab asleep, using no memory/.test(await evalIn(page, "document.getElementById('memAsleepText').textContent")));
  const closeMe = tabs.create({ url: `${base}/page/Close%20me`, activate: false });
  await loaded(closeMe);
  await waitFor(async () => evalIn(page, "[...document.querySelectorAll('#memTabs .name')].some((name) => name.textContent === 'Close me')"), 'listed', 5000).catch(() => {});
  await rowButton('Close me', '.close');
  await waitFor(() => !tabs.tabs.has(closeMe.id), 'closed', 5000).catch(() => {});
  check("a tab's ✕ closes it", !tabs.tabs.has(closeMe.id));

  // ---------- Sleep background tabs ----------
  notices.length = 0;
  await evalIn(page, "document.getElementById('memSleepBackground').click()");
  await waitFor(() => notices.length > 0, 'told', 8000).catch(() => {});
  check('Sleep background tabs puts the others to sleep, the typed one stays awake', video.sleeping && mail.sleeping && news.sleeping && !form.sleeping,
    JSON.stringify([video, mail, news, form].map((tab) => Boolean(tab.sleeping))));
  check('...and says how many slept and why one stayed awake', /^3 tabs asleep(, about [\d.]+ (MB|GB) freed)?\. “Q4 plan” stayed awake: something is typed in it\.$/.test(notices.at(-1) ?? ''), notices.at(-1));

  // ---------- Put other tabs to sleep, from a tab's menu ----------
  tabs.activate(video.id);
  await loaded(video);
  tabs.activate(mail.id);
  await loaded(mail);
  tabs.activate(news.id);
  await loaded(news);
  notices.length = 0;
  await evalIn(ui.webContents, `window.browserApi.tabs.sleepOthers(${news.id})`);
  await waitFor(() => notices.length > 0, 'told', 8000).catch(() => {});
  check("a tab's menu puts the other tabs to sleep, keeping that one", video.sleeping && mail.sleeping && !news.sleeping && !form.sleeping, notices.at(-1));
  const menuOffered = await evalIn(ui.webContents, `(async () => {
    const tab = state.tabs.find((item) => item.id === ${news.id});
    const node = document.querySelector('.tab[data-id="${news.id}"]');
    const box = node.getBoundingClientRect();
    node.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: box.left + 10, clientY: box.top + 10 }));
    await new Promise((resolve) => setTimeout(resolve, 300));
    const labels = [...document.querySelectorAll('.dark-menu [role="menuitem"]')].map((item) => item.textContent.trim());
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    return labels;
  })()`);
  check('...where it is offered as "Put other tabs to sleep"', menuOffered.some((label) => /Put other tabs to sleep/.test(label)), menuOffered.join(' | '));
  await sleep(300);

  // ---------- A tab's card ----------
  const cardFor = async (id) => evalIn(ui.webContents, `(async () => {
    const node = document.querySelector('.tab[data-id="${id}"]');
    node.dispatchEvent(new MouseEvent('mouseenter'));
    await new Promise((resolve) => setTimeout(resolve, 900));
    const card = document.getElementById('tabCard');
    const shown = { hidden: card.hidden, text: card.innerText, title: node.getAttribute('title') };
    node.dispatchEvent(new MouseEvent('mouseleave'));
    return shown;
  })()`);
  const awakeCard = await cardFor(news.id);
  check("pointing at a tab shows its card with its memory (instead of the tooltip)", !awakeCard.hidden && /News/.test(awakeCard.text) && /Memory: \d+ MB/.test(awakeCard.text) && awakeCard.title === null,
    JSON.stringify(awakeCard));
  const asleepCard = await cardFor(mail.id);
  check('...and for a sleeping tab, that it uses no memory', !asleepCard.hidden && /Asleep, using no memory/.test(asleepCard.text), JSON.stringify(asleepCard));
  check('the card goes when the pointer leaves', await evalIn(ui.webContents, "document.getElementById('tabCard').hidden"));
  settings.update({ memoryHover: false });
  tabs.emit('change');
  await sleep(300);
  const plainCard = await cardFor(news.id);
  check('with the card turned off in Settings, the tab has its tooltip again', plainCard.hidden && plainCard.title === 'News', JSON.stringify(plainCard));
  settings.update({ memoryHover: true });
  tabs.emit('change');

  // ---------- The notice for a tab using a lot of memory ----------
  const uiHeight = () => host.ui.getBounds().height;
  const before = uiHeight();
  const limit = memory.limitMB;
  memory.limitMB = () => 1; // any page uses more than 1 MB
  const told = memory.checkHeavy();
  await waitFor(async () => !(await evalIn(ui.webContents, "document.getElementById('memNotice').hidden")), 'notice', 5000).catch(() => {});
  const noticeText = await evalIn(ui.webContents, "document.getElementById('memNotice').innerText");
  check('a tab using more than the limit gets a notice over its page', told?.id === news.id && /This tab is using \d+ MB of memory, more than the 1 MB you set/.test(noticeText) && uiHeight() >= before + 40,
    `${noticeText} | ${before} -> ${uiHeight()}`);
  check('...only once for the page', memory.checkHeavy() === null);
  await evalIn(ui.webContents, "document.getElementById('memNoticeShow').click()");
  await waitFor(() => tabs.active?.kind === 'internal', 'memory page', 5000).catch(() => {});
  check('Show memory opens Library › Memory, and the notice goes', tabs.active?.kind === 'internal' && tabs.active.page === 'memory'
    && (await evalIn(ui.webContents, "document.getElementById('memNotice').hidden")));
  tabs.activate(news.id);
  memory.warned.clear();
  memory.checkHeavy();
  await waitFor(async () => !(await evalIn(ui.webContents, "document.getElementById('memNotice').hidden")), 'notice again', 5000).catch(() => {});
  tabs.activate(form.id);
  await waitFor(async () => evalIn(ui.webContents, "document.getElementById('memNotice').hidden"), 'notice gone', 5000).catch(() => {});
  check('the notice goes when another tab is shown', await evalIn(ui.webContents, "document.getElementById('memNotice').hidden"));
  await waitFor(() => uiHeight() <= before, 'overlay back', 3000).catch(() => {});
  check('...and the page is uncovered again', uiHeight() <= before, `${uiHeight()} / ${before}`);
  memory.limitMB = limit;

  // ---------- Sleeping sooner while a video plays full screen ----------
  settings.update({ memorySaverMinutes: 30, memoryVideoSleep: false });
  const atFull = (on) => {
    host.mode.htmlFullscreen = on;
    return memorySaver.minutes();
  };
  const normal = atFull(true);
  settings.update({ memoryVideoSleep: true });
  const sooner = atFull(true);
  const after = atFull(false);
  settings.update({ memorySaverMinutes: 0 });
  const offButVideo = atFull(true);
  atFull(false);
  check('with "while a video plays full screen" on, other tabs sleep after 5 minutes, only then', normal === 30 && sooner === 5 && after === 30 && offButVideo === 5,
    JSON.stringify({ normal, sooner, after, offButVideo }));
  settings.update({ memorySaverMinutes: 30, memoryVideoSleep: false });

  // ---------- Settings › Memory ----------
  tabs.openInternal('settings');
  const settingsPage = tabs.active.view.webContents;
  await waitFor(async () => (await evalIn(settingsPage, "document.getElementById('memoryWarnMB').options.length")) === 4, 'settings page', 8000).catch(() => {});
  const shownSettings = await evalIn(settingsPage, `({
    group: document.querySelector('#memoryGroup h3').textContent,
    saver: Boolean(document.querySelector('#memoryGroup #memorySaverMinutes')),
    warn: document.getElementById('memoryWarn').checked,
    limit: document.getElementById('memoryWarnMB').selectedOptions[0].textContent,
    hover: document.getElementById('memoryHover').checked,
    video: document.getElementById('memoryVideoSleep').checked,
  })`);
  check('Settings has a Memory group: memory saver, the notice and its limit, the card, the video option',
    shownSettings.group === 'Memory' && shownSettings.saver && shownSettings.warn && shownSettings.limit === '1.5 GB' && shownSettings.hover && !shownSettings.video, JSON.stringify(shownSettings));
  await evalIn(settingsPage, "document.getElementById('memoryWarn').click()");
  await waitFor(() => settings.data.memoryWarn === false, 'saved', 3000).catch(() => {});
  check('...and changing them is saved (the limit is greyed out with the notice off)', settings.data.memoryWarn === false
    && (await evalIn(settingsPage, "document.getElementById('memoryWarnMB').disabled")));

  ctx.win.destroy();
  server.close();
  const ok = finish();
  app.exit(ok ? 0 : 1);
}

main().catch((error) => {
  console.error('SMOKE ERROR', error);
  app.exit(2);
});
