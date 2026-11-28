'use strict';

// Smoke test for read aloud (0.17.0): the address bar's button and its first-use panel (with a
// download of stand-in voice files), the player and its controls, reading mode's highlight, the
// selection and "from here", what stops or pauses reading, Settings > Read aloud, and the rules
// on who may call what. Sentences play in silence, faster than real time. A stand-in engine makes
// the audio, unless the real Kokoro files are on this computer (then a last part reads with
// them, as it does for people).
// Run with: npm run smoke -- speech.js
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { app } = require('electron');
const { start, prepare } = require('../../src/main/app');
const { toggleReader } = require('../../src/main/reader');
const { SpeechService } = require('../../src/main/speech/speech-service');
const { kokoroFiles } = require('../../src/main/speech/model-store');
const { sleep, waitFor, createChecker, makeTempDir } = require('./helpers');

prepare();

const REAL_MODEL = process.env.SB_SPEECH_MODEL ?? 'd:/new-github-workspace/text-to-speech-app/models/onnx';
const PARAGRAPHS = [
  'The river town wakes slowly. Boats knock against the pier while the first ferry warms its engine.',
  'Ruth Okafor has run the bakery for thirty-one years. She still opens the shutters herself.',
  'By seven the market square fills with folding tables. Nobody hurries.',
];

async function main() {
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
  app.on('window-all-closed', () => {});
  const { check, finish } = createChecker();
  const work = makeTempDir('sb-speech-');

  // Stand-in voice files: a "model" big enough to watch it download, and one voice.
  const model = crypto.randomBytes(3 * 1024 * 1024);
  const voice = crypto.randomBytes(4096);
  const digest = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');
  let served = 0;
  let slow = true;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/files/')) {
      const body = url.pathname.endsWith('model') ? model : voice;
      const from = Number(/bytes=(\d+)-/.exec(req.headers.range ?? '')?.[1] ?? 0);
      res.writeHead(from ? 206 : 200, { 'content-length': body.length - from, 'content-type': 'application/octet-stream' });
      // Sent in pieces, slowly enough to see the progress.
      let at = from;
      const pump = () => {
        if (at >= body.length || res.destroyed) return res.end();
        const piece = body.subarray(at, at + 256 * 1024);
        at += piece.length;
        served += piece.length;
        res.write(piece);
        setTimeout(pump, slow ? 60 : 0);
      };
      pump();
      return;
    }
    res.setHeader('content-type', 'text/html');
    if (url.pathname === '/article') {
      res.end(`<!doctype html><title>River town</title><body><nav>Home · News</nav><article><h1>A morning in the river town</h1>
        ${PARAGRAPHS.map((p) => `<p>${p}</p>`).join('')}${'<p>More of the same, to make this an article that reading mode will offer. </p>'.repeat(8)}</article></body>`);
      return;
    }
    const title = decodeURIComponent(url.pathname.split('/').pop() || 'Page');
    res.end(`<!doctype html><title>${title}</title><p>${title} is a page. It has two sentences.</p>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const files = [
    { name: 'model.onnx', url: `${base}/files/model`, size: model.length, sha256: digest(model) },
    { name: 'voices/af_heart.bin', url: `${base}/files/voice`, size: voice.length, sha256: digest(voice) },
  ];

  // The stand-in engine: audio as long as the text would take to say, and a note of each call.
  const spoken = [];
  const engine = {
    failText: null,
    async speak(text, options) {
      spoken.push({ text, ...options });
      await sleep(15);
      if (engine.failText === text) {
        engine.failText = null;
        throw new Error('stand-in failure');
      }
      return { samples: new Float32Array(Math.round((24000 * text.length) / 15)), sampleRate: 24000, phonemes: '' };
    },
    release() {},
  };

  const profile = path.join(work, 'profile');
  const ctx = await start({
    userDataDir: profile, skipSingleInstanceLock: true, blockerFilters: '', quitOnClose: false,
    speechEngine: engine, speechFiles: files, speechSimulate: 40,
  });
  const { tabs, ui, host, readAloud, speechStore, settings } = ctx;
  const player = host.player.webContents;
  await waitFor(() => ctx.win.isVisible() && !ui.webContents.isLoading() && !player.isLoading(), 'window ready', 30000);
  const evalIn = (contents, code) => contents.executeJavaScript(code);
  const load = async (url, tab = tabs.active) => {
    tab.view.webContents.loadURL(url).catch(() => {});
    await waitFor(() => tab.view.webContents.getURL() === url && !tab.view.webContents.isLoading(), `load ${url}`);
  };
  const toolbarSays = (code) => evalIn(ui.webContents, code);
  const waitState = (test, label, timeout = 8000) => waitFor(() => test(readAloud.state()), label, timeout);
  // Starts reading and notes what is read as it starts (short text can be read to the end, at
  // the test's speed, between two looks).
  const reading = (run) => new Promise((resolve) => {
    const onChange = (s) => {
      if (!s.active) return;
      readAloud.off('change', onChange);
      resolve({ texts: readAloud.sentences.map((x) => x.text), source: s.source, tabId: s.tabId, count: s.count });
    };
    readAloud.on('change', onChange);
    run();
  });

  // ---------- The button ----------
  check('the read aloud button is not offered on the new tab page', await toolbarSays("document.getElementById('speak').hidden"));
  const page = tabs.active;
  await load(`${base}/article`, page);
  await waitFor(async () => !(await toolbarSays("document.getElementById('speak').hidden")), 'button shown', 5000).catch(() => {});
  check('a web page offers read aloud in the address bar', !(await toolbarSays("document.getElementById('speak').hidden")));

  // ---------- First use: a Windows voice reads while the natural voices download ----------
  await toolbarSays("document.getElementById('speak').click()");
  await waitState((s) => s.active, 'reading');
  let state = readAloud.state();
  check('pressing it reads the page: its article, sentence by sentence', state.active && state.count >= 7 && readAloud.sentences[0].text === 'A morning in the river town',
    `${state.count} ${readAloud.sentences[0]?.text}`);
  check('without the natural voices, a Windows voice reads at once', state.engine === 'windows' && spoken.length === 0, state.engine);
  check('the player shows at the bottom of the window', host.player.getVisible() && host.player.getBounds().y > 600, JSON.stringify(host.player.getBounds()));
  await waitFor(async () => !(await toolbarSays("document.getElementById('speechPanel').hidden")), 'first-use panel', 5000).catch(() => {});
  const panel = await toolbarSays("document.getElementById('speechPanel').innerText");
  check('the first time, a panel offers the natural voices, saying what they are', /run on this computer/.test(panel) && /Download natural voices/.test(panel), panel.slice(0, 200));
  const playerText = await evalIn(player, "document.querySelector('.bar').innerText");
  check('the player says where it is, and that a Windows voice is reading', /Sentence \d+ of \d+/.test(playerText) && /Windows voice/.test(playerText), playerText.replace(/\s+/g, ' '));
  await waitState((s) => s.index >= 1, 'next sentence');
  check('when a sentence ends, the next one is read', readAloud.state().index >= 1);

  await toolbarSays("document.getElementById('speechDownload').click()");
  await waitFor(() => speechStore.status().state === 'downloading', 'downloading', 5000).catch(() => {});
  await waitFor(async () => !(await toolbarSays("document.getElementById('speechProgress').hidden")), 'progress', 5000).catch(() => {});
  const progress = await toolbarSays("document.getElementById('speechBytes').textContent");
  check('Download shows its progress in the panel', speechStore.status().state === 'downloading' && /MB of 3 MB/.test(progress), progress);
  // Cancelled, then started again: it goes on from where it stopped.
  await waitFor(() => served > 600 * 1024, 'some bytes', 5000);
  await toolbarSays("document.getElementById('speechCancel').click()");
  await waitFor(() => speechStore.status().state !== 'downloading', 'cancelled', 5000);
  const part = path.join(profile, 'speech', 'kokoro-v1.0', 'model.onnx.part');
  const kept = fs.existsSync(part) ? fs.statSync(part).size : 0;
  check('Cancel stops the download and keeps what came', speechStore.status().state === 'missing' && kept > 0, `${speechStore.status().state} ${kept}`);
  slow = false;
  served = 0;
  await toolbarSays("document.getElementById('speechDownload').click()");
  await waitFor(() => speechStore.ready, 'downloaded', 15000).catch(() => {});
  check('starting again goes on from there, checks the files, and finishes', speechStore.ready && served <= model.length - kept + voice.length, `served ${served} kept ${kept}`);
  await waitFor(async () => (await toolbarSays("document.getElementById('speechPanel').hidden")), 'panel closes', 5000).catch(() => {});
  check('the panel closes when the voices are ready', await toolbarSays("document.getElementById('speechPanel').hidden"));
  await waitFor(() => spoken.length > 0, 'natural voice used', 8000).catch(() => {});
  check('from the next sentence the natural voice reads', spoken.length > 0 && readAloud.state().engine === 'natural' && spoken[0].voice === 'af_heart', JSON.stringify(spoken[0] ?? {}));
  check('...and the sentences after it are made ahead', spoken.length >= 2);

  // ---------- The player's controls ----------
  await evalIn(player, "document.getElementById('toggle').click()");
  await waitState((s) => s.paused, 'paused');
  const pausedAt = readAloud.state().index;
  await sleep(600);
  check('Pause stops on the sentence', readAloud.state().paused && readAloud.state().index === pausedAt && (await toolbarSays("document.getElementById('speak').textContent")) === 'Paused');
  await evalIn(player, "document.getElementById('toggle').click()");
  await waitState((s) => !s.paused, 'resumed');
  check('and resumes it', !readAloud.state().paused);
  await evalIn(player, "document.getElementById('previous').click()");
  const back = readAloud.state().index;
  await evalIn(player, "document.getElementById('next').click()");
  check('previous and next sentence move through the text', back < pausedAt + 2 && readAloud.state().index === back + 1, `${pausedAt} ${back} ${readAloud.state().index}`);
  const before = spoken.length;
  readAloud.setSpeed(1.5);
  readAloud.setVoice('bm_george');
  await waitFor(() => spoken.slice(before).some((call) => call.voice === 'bm_george'), 'new voice', 8000).catch(() => {});
  const used = spoken.slice(before).find((call) => call.voice === 'bm_george');
  check('a new voice and speed apply from the next sentence', used?.speed === 1.5 && settings.data.speechVoice === 'bm_george' && settings.data.speechSpeed === 1.5, JSON.stringify(used ?? {}));
  readAloud.setVoice('af_heart');
  readAloud.setSpeed(1);
  // The engine failing: a Windows voice takes over.
  // (Paused, so reading doesn't reach the end meanwhile; the next sentences' audio, made ahead,
  // is dropped, so the engine is asked again.)
  readAloud.pause();
  readAloud.settingsChanged();
  engine.failText = readAloud.sentences[readAloud.index + 1].text;
  readAloud.next();
  await waitState((s) => s.engine === 'windows', 'fell back', 8000).catch(() => {});
  check('if the natural voice fails, a Windows voice goes on', readAloud.state().engine === 'windows' && readAloud.active,
    JSON.stringify({ engine: readAloud.state().engine, failed: readAloud.naturalFailed, active: readAloud.active, index: readAloud.index, count: readAloud.sentences.length, failText: engine.failText }));
  await evalIn(player, "document.getElementById('stop').click()");
  await waitState((s) => !s.active, 'stopped');
  check('Stop ends reading and hides the player', !readAloud.active && !host.player.getVisible());

  // ---------- Reading mode: the sentence being read is marked ----------
  await toggleReader(page.view.webContents);
  await toolbarSays("document.getElementById('speak').click()");
  await waitState((s) => s.active && s.engine === 'natural' && !s.preparing, 'reading in reading mode');
  await sleep(300);
  const marked = () => page.view.webContents.executeJavaScriptInIsolatedWorld(1209, [{ code: "CSS.highlights.has('sb-reading') ? CSS.highlights.get('sb-reading').values().next().value.toString() : ''" }]);
  const first = await marked();
  check('in reading mode, the sentence being read is highlighted', first === readAloud.sentences[readAloud.state().index].text, `"${first}" / "${readAloud.sentences[readAloud.state().index]?.text}"`);
  readAloud.next();
  await sleep(300);
  check('...and the mark follows the reading', (await marked()) === readAloud.sentences[readAloud.state().index].text, await marked());
  readAloud.stop();
  await sleep(200);
  check('stopping takes the mark away', (await marked()) === '');
  await toggleReader(page.view.webContents);

  // ---------- A selection, and "from here" ----------
  await evalIn(page.view.webContents, `(() => {
    const p = [...document.querySelectorAll('p')].find((node) => node.textContent.startsWith('Ruth'));
    const range = document.createRange(); range.selectNodeContents(p);
    const s = getSelection(); s.removeAllRanges(); s.addRange(range);
  })()`);
  const selected = await reading(() => ctx.actions.readAloud('selection'));
  check('Read selection aloud reads just the selection', selected.count === 2 && selected.texts[0].startsWith('Ruth Okafor') && selected.source === 'selection', selected.texts.join(' | '));
  const fromHere = await reading(() => ctx.actions.readAloud('here'));
  check('Read the page from here starts at the selection and goes on', fromHere.texts[0].startsWith('Ruth Okafor') && fromHere.count > 3 && fromHere.source === 'here', String(fromHere.count));

  // ---------- What stops and pauses reading ----------
  await load(`${base}/page/Other`, page);
  await waitState((s) => !s.active, 'stopped on navigation');
  check('going to another page stops reading', !readAloud.active);
  const short = await reading(() => ctx.actions.readAloud());
  check('a short page is read too, its title first', short.texts.join(' | ') === 'Other | Other is a page. | It has two sentences.', short.texts.join(' | '));
  readAloud.stop();
  // A longer page for what follows, so reading doesn't end first.
  await load(`${base}/article`, page);
  ctx.actions.readAloud();
  await waitState((s) => s.active && s.count > 10, 'reading the article again');
  settings.update({ speechBackground: false });
  const second = tabs.create({ url: `${base}/article` });
  await waitFor(() => !second.view.webContents.isLoading(), 'second tab');
  await waitState((s) => s.paused, 'paused in background', 5000).catch(() => {});
  check('switching tabs pauses reading when Settings says so', readAloud.state().paused && readAloud.state().tabId === page.id);
  tabs.activate(page.id);
  settings.update({ speechBackground: true });
  readAloud.toggle();
  tabs.activate(second.id);
  await sleep(400);
  check('...and keeps reading by default', !readAloud.state().paused && readAloud.active);
  tabs.close(page.id);
  await waitState((s) => !s.active, 'stopped on close');
  check('closing the tab stops reading', !readAloud.active);
  const shortcut = await reading(() => ctx.actions.readAloud());
  check('Ctrl+Shift+U reads the page in use', shortcut.tabId === second.id);
  ctx.actions.readAloud();
  check('...and pressed again pauses it', readAloud.state().paused);
  readAloud.stop();

  // ---------- Settings > Read aloud ----------
  tabs.openInternal('settings');
  const library = tabs.active.view.webContents;
  await waitFor(() => tabs.active.title === 'Settings' && !library.isLoading(), 'settings');
  await waitFor(async () => evalIn(library, "document.querySelectorAll('#speechVoices .voice-card').length > 0"), 'voices listed');
  const section = await evalIn(library, `(() => ({
    voices: document.querySelectorAll('#speechVoices .voice-card').length,
    chosen: document.querySelector('#speechVoices .voice-card.chosen')?.dataset.voice,
    status: document.getElementById('speechModelLine').textContent,
    natural: document.getElementById('speechNatural').checked,
  }))()`);
  check('Settings lists the 24 English voices, the chosen one marked, and that they are installed', section.voices === 24 && section.chosen === 'af_heart' && /Installed · 3 MB/.test(section.status) && section.natural, JSON.stringify(section));
  const preview = await evalIn(library, "window.browserApi.settings.speechPreview('bf_emma').then((r) => ({ ok: r.ok, n: r.samples?.length ?? 0 }))");
  check('a voice can be heard from Settings', preview.ok && preview.n > 1000 && spoken.at(-1).voice === 'bf_emma', JSON.stringify(preview));
  await evalIn(library, `(() => {
    document.getElementById('speechWord').value = 'Okafor';
    document.getElementById('speechSay').value = 'Oh-kah-for';
    document.getElementById('speechWordForm').requestSubmit();
  })()`);
  await waitFor(() => settings.data.speechPronunciations.length === 1, 'pronunciation saved', 5000).catch(() => {});
  check('a pronunciation can be added', JSON.stringify(settings.data.speechPronunciations) === '[{"word":"Okafor","say":"Oh-kah-for"}]');
  await evalIn(library, "document.getElementById('speechWindows').click()");
  await waitFor(() => settings.data.speechEngine === 'windows', 'windows chosen', 5000).catch(() => {});
  check('Windows voices can be chosen instead', settings.data.speechEngine === 'windows');
  await evalIn(library, "document.getElementById('speechNatural').click()");
  await waitFor(async () => /Remove/.test(await evalIn(library, "document.getElementById('speechModelLine').textContent")), 'remove offered');
  await evalIn(library, "[...document.querySelectorAll('#speechModelLine button')].find((b) => b.textContent === 'Remove').click()");
  await waitFor(() => !speechStore.ready, 'removed', 5000).catch(() => {});
  check('Remove deletes the voice files', !speechStore.ready && !fs.existsSync(path.join(profile, 'speech', 'kokoro-v1.0')));

  // ---------- Who may call what ----------
  check('web pages have no bridge to read aloud', (await evalIn(second.view.webContents, 'typeof window.browserApi')) === 'undefined');
  const refused = await toolbarSays("window.browserApi.speech.ended(1).then(() => 'ran', (e) => String(e))");
  check('only the player can say a sentence ended', /Rejected IPC "speech:ended" from the toolbar page/.test(refused), refused);

  // ---------- The real voices, when they are on this computer ----------
  const realFiles = kokoroFiles();
  const haveReal = realFiles.every((file) => fs.existsSync(path.join(REAL_MODEL, ...file.name.split('/'))) && fs.statSync(path.join(REAL_MODEL, ...file.name.split('/'))).size === file.size);
  if (!haveReal) {
    console.log('SKIP  the real Kokoro voices are not on this computer');
  } else {
    const { utilityProcess } = require('electron');
    const real = new SpeechService({ modelDir: REAL_MODEL, fork: (script) => utilityProcess.fork(script, [], { stdio: 'ignore' }) });
    check('the speech engine loads ONNX Runtime in its own process', await real.probe());
    const phonemes = await real.phonemes('The old lighthouse keeper climbed the stairs every evening, counting each step as he went.');
    check('...turns text into the same phonemes as the TTS app', phonemes === 'ði ˈOld lˈIthˌWs kˈipəɹ klˈImd ðə stˈɛɹz ˈɛvəɹi ˈivnɪŋ, kˈWntɪŋ ˈiʧ stˈɛp æz hi wˈɛnt.', phonemes);
    const startedAt = Date.now();
    const audio = await real.speak('The river town wakes slowly.', { voice: 'af_heart', speed: 1, pronunciations: [] });
    const seconds = audio.samples.length / audio.sampleRate;
    const peak = audio.samples.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    check('...and reads a sentence with the real voice', seconds > 1 && seconds < 4 && peak > 0.05 && audio.sampleRate === 24000, `${seconds.toFixed(2)} s in ${((Date.now() - startedAt) / 1000).toFixed(1)} s, peak ${peak.toFixed(2)}`);
    real.release();
  }

  ctx.win.destroy();
  server.close();
  const ok = finish();
  app.exit(ok ? 0 : 1);
}

main().catch((error) => {
  console.error('SMOKE ERROR', error);
  app.exit(2);
});
