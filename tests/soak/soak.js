'use strict';

// Soak test: the browser left playing a video for a long time, with many tabs open. It runs the
// real app (with a temporary profile) against local pages: 20 tabs, each with its own icon, a
// bookmarks bar, and one tab playing a video whose page does what a video site does: a tracker's
// request every 2 seconds (blocked) and a new title now and then.
//
// Every minute it notes the toolbar's updates (how many, how big), memory (each process, the
// main process's heap, the toolbar's heap and nodes), the video's dropped frames and how quickly
// the toolbar answers. At the end it checks nothing kept growing.
// Run with: npm run soak            (120 minutes)
//           npm run soak -- 10      (10 minutes)
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { app } = require('electron');
const { start } = require('../../src/main/app');
const { sleep, waitFor, createChecker } = require('../smoke/helpers');

const { check, finish } = createChecker();
const MINUTES = Number(process.env.SOAK_MINUTES) || 120;
const TABS = 20;
const SAMPLE_MS = 60 * 1000;
const WARM_UP_SAMPLES = 2;

// A 32x32 PNG of noise from `seed`: an icon of a few KB, different for every tab.
function noisePng(seed) {
  const size = 32;
  const rows = [];
  let value = seed * 2654435761;
  for (let y = 0; y < size; y += 1) {
    const row = Buffer.alloc(1 + size * 4);
    for (let x = 0; x < size * 4; x += 1) {
      value = (value * 1103515245 + 12345) >>> 0;
      row[1 + x] = x % 4 === 3 ? 255 : value >>> 24;
    }
    rows.push(row);
  }
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body) >>> 0);
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0)),
  ]);
}

// The video's page: a canvas drawn 30 times a second, played as a video; a tracker's request
// every 2 seconds and a new title every 20, as a video site's page does.
const VIDEO_PAGE = `<!doctype html><title>Long video</title><link rel="icon" href="/icon/0.png">
<body style="margin:0;background:#111;color:#eee;font:16px sans-serif">
<canvas id="c" width="640" height="360" hidden></canvas><video id="v" autoplay muted style="width:100%"></video>
<script>
  const canvas = document.getElementById('c');
  const g = canvas.getContext('2d');
  let frame = 0;
  (function draw() { frame += 1; g.fillStyle = 'hsl(' + (frame % 360) + ',60%,40%)'; g.fillRect(0, 0, 640, 360);
    g.fillStyle = '#fff'; g.font = '48px sans-serif'; g.fillText('Frame ' + frame, 40, 200); requestAnimationFrame(draw); })();
  const video = document.getElementById('v');
  video.srcObject = canvas.captureStream(30);
  let pings = 0;
  setInterval(() => { const img = new Image(); img.src = '/tracker/qoe?n=' + (pings += 1); }, 2000);
  let chapter = 0;
  setInterval(() => { document.title = 'Long video, part ' + (chapter += 1); }, 20000);
</script>`;

async function main() {
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-soak-'));
  const icons = Array.from({ length: TABS + 1 }, (_, i) => noisePng(i + 1));
  const server = http.createServer((req, res) => {
    const icon = /^\/icon\/(\d+)\.png$/.exec(req.url);
    if (icon) {
      res.setHeader('content-type', 'image/png');
      res.end(icons[Number(icon[1])] ?? icons[0]);
      return;
    }
    if (req.url.startsWith('/tracker/')) {
      res.setHeader('content-type', 'image/gif');
      res.end('');
      return;
    }
    res.setHeader('content-type', 'text/html');
    if (req.url === '/video') {
      res.end(VIDEO_PAGE);
      return;
    }
    const n = Number(/^\/page\/(\d+)$/.exec(req.url)?.[1] ?? 0);
    res.end(`<!doctype html><title>Page ${n}</title><link rel="icon" href="/icon/${n}.png"><h1>Page ${n}</h1>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const ctx = await start({
    userDataDir: path.join(work, 'profile'),
    skipSingleInstanceLock: true,
    blockerFilters: { ad: '/adserver/*', tracker: '/tracker/*' },
  });
  const { tabs, ui, win, settings } = ctx;
  await waitFor(() => !ui.webContents.isLoading() && win.isVisible(), 'window visible');
  settings.update({
    restoreTabs: true,
    bookmarks: Array.from({ length: 15 }, (_, i) => ({ title: `Bookmark ${i + 1}`, url: `${base}/page/${i + 1}` })),
  });
  for (let i = 1; i < TABS; i += 1) tabs.create({ url: `${base}/page/${i}`, activate: false });
  tabs.navigate(`${base}/video`);
  const page = tabs.active.view.webContents;
  await waitFor(() => tabs.snapshot().filter((tab) => tab.favicon).length >= TABS, 'every tab has its icon', 30000).catch(() => {});
  await sleep(5000);

  const sent = { count: 0, bytes: 0 };
  const send = ui.webContents.send;
  ui.webContents.send = function counted(channel, ...args) {
    if (channel === 'ui:state') {
      sent.count += 1;
      sent.bytes += JSON.stringify(args[0]).length;
    }
    return send.call(this, channel, ...args);
  };
  let settingsWrites = 0;
  const update = settings.update.bind(settings);
  settings.update = (partial) => {
    settingsWrites += 1;
    return update(partial);
  };

  const samples = [];
  const started = Date.now();
  console.log(`Soak: ${TABS} tabs, a video playing, ${MINUTES} minutes`);
  while (Date.now() - started < MINUTES * 60 * 1000) {
    await sleep(SAMPLE_MS);
    const pingStart = Date.now();
    const uiInfo = await ui.webContents.executeJavaScript(
      '({ nodes: document.getElementsByTagName("*").length, heap: performance.memory.usedJSHeapSize })').catch(() => ({}));
    const uiPing = Date.now() - pingStart;
    const video = await page.executeJavaScript(`(() => { const v = document.getElementById('v'); const q = v.getVideoPlaybackQuality();
      return { playing: !v.paused, time: Math.round(v.currentTime), dropped: q.droppedVideoFrames, total: q.totalVideoFrames }; })()`).catch(() => ({}));
    const processes = app.getAppMetrics();
    const memoryOf = (type) => Math.round(processes.filter((p) => p.type === type).reduce((total, p) => total + p.memory.workingSetSize, 0) / 1024);
    const sample = {
      minute: Math.round((Date.now() - started) / 60000),
      updates: sent.count, kb: Math.round(sent.bytes / 1024), settingsWrites,
      mainHeapMB: Math.round(process.memoryUsage().heapUsed / 1048576),
      uiHeapMB: Math.round((uiInfo.heap ?? 0) / 1048576), uiNodes: uiInfo.nodes ?? 0, uiPing,
      browserMB: memoryOf('Browser'), gpuMB: memoryOf('GPU'), tabsMB: memoryOf('Tab'),
      video,
    };
    samples.push(sample);
    sent.count = 0;
    sent.bytes = 0;
    settingsWrites = 0;
    console.log(JSON.stringify(sample));
  }

  // Checks, on the samples after the first minutes (pages settling, caches filling).
  const steady = samples.slice(WARM_UP_SAMPLES);
  const enough = steady.length >= 2;
  const first = steady[0] ?? {};
  const last = steady.at(-1) ?? {};
  const average = (key) => steady.reduce((total, sample) => total + sample[key], 0) / Math.max(1, steady.length);
  const kbPerUpdate = steady.reduce((total, s) => total + s.kb, 0) / Math.max(1, steady.reduce((total, s) => total + s.updates, 0));
  check('the video played all along', enough && steady.every((s) => s.video.playing) && last.video.time > first.video.time, JSON.stringify(last.video));
  check('toolbar updates are small: no icons when they did not change', enough && kbPerUpdate < 20, `${kbPerUpdate.toFixed(1)} KB per update`);
  check('the session is not written again while nothing in it changes', enough && average('settingsWrites') < 1, `${average('settingsWrites').toFixed(1)} writes a minute`);
  check("the main process's memory does not keep growing", enough && last.mainHeapMB - first.mainHeapMB < 25, `${first.mainHeapMB} -> ${last.mainHeapMB} MB`);
  check("the toolbar's memory and nodes do not keep growing", enough && last.uiHeapMB - first.uiHeapMB < 15 && last.uiNodes - first.uiNodes < 200,
    `${first.uiHeapMB} -> ${last.uiHeapMB} MB, ${first.uiNodes} -> ${last.uiNodes} nodes`);
  check('the toolbar answers quickly all along', enough && steady.every((s) => s.uiPing < 250), steady.map((s) => s.uiPing).join(' '));
  console.log(`Updates a minute: ${average('updates').toFixed(1)}; dropped frames: ${last.video?.dropped}/${last.video?.total}`);
  server.close();
  const ok = finish();
  app.exit(ok ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  app.exit(1);
});
