'use strict';

// 0.17: read aloud. The text-to-phoneme port against misaki's own output, numbers, the fallback
// for unknown words, sentences and pronunciations, the phoneme vocabulary, the voice files'
// download (resume, checksum, cancel), the engine's process, the reading controller, and the
// checks on what reaches the main process.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { G2P } = require('../../src/main/speech/g2p-en');
const numbers = require('../../src/main/speech/numbers');
const { guessWord, spell, abbreviation } = require('../../src/main/speech/fallback');
const { splitSentences, applyPronunciations, sanitizePronunciations } = require('../../src/main/speech/speech-text');
const { tokenIds, splitPhonemes, MAX_PHONEMES } = require('../../src/main/speech/vocab');
const { VOICES, isVoice } = require('../../src/main/speech/voices');
const { ModelStore, kokoroFiles } = require('../../src/main/speech/model-store');
const { SpeechService } = require('../../src/main/speech/speech-service');
const { ReadAloud } = require('../../src/main/speech/read-aloud');
const { buildContextMenuTemplate } = require('../../src/main/context-menu');
const { sanitizeSettings } = require('../../src/main/storage/settings');
const { validators } = require('../../src/main/security/ipc-validate');
const sample = require('./fixtures/misaki-sample.json');

const us = new G2P();
const gb = new G2P({ british: true });
const words = (text) => text.replace(/\s+/g, ' ').trim().split(' ');

// Words in common, in order (longest common subsequence).
function agreement(a, b) {
  const m = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) m[i][j] = a[i] === b[j] ? m[i + 1][j + 1] + 1 : Math.max(m[i + 1][j], m[i][j + 1]);
  }
  return m[0][0];
}

// ---------- Text to phonemes ----------
test('the port gives misaki\'s exact phonemes for the TTS app\'s trial text', () => {
  for (const { text, phonemes } of sample.trial) assert.equal(us.phonemize(text), phonemes, text);
});

for (const [name, g2p] of [['American', us], ['British', gb]]) {
  test(`${name} English: at least 94% of words match misaki (which also uses spaCy and eSpeak)`, () => {
    let total = 0;
    let same = 0;
    for (const { text, phonemes } of sample[name === 'American' ? 'us' : 'gb']) {
      const a = words(phonemes);
      total += a.length;
      same += agreement(a, words(g2p.phonemize(text)));
    }
    assert.ok(same / total >= 0.94, `${((100 * same) / total).toFixed(1)}%`);
  });
}

test('words spelled alike are told apart by the word before', () => {
  assert.match(us.phonemize('I want to record a new record.'), /ɹəkˈɔɹd ɐ nˈu ɹˈɛkəɹd/);
  assert.match(us.phonemize('The book was read twice.'), /ɹˈɛd/);
  assert.match(us.phonemize('They live near the river.'), /lˈɪv/);
  assert.match(us.phonemize('Use the arrow keys.'), /^jˈuz/);
});

test('numbers, money, years and times are said in words', () => {
  assert.equal(numbers.cardinal(1203), 'one thousand, two hundred and three');
  assert.equal(numbers.ordinal(21), 'twenty-first');
  assert.equal(numbers.year(1987), 'nineteen eighty-seven');
  assert.equal(numbers.year(2005), 'two thousand and five');
  assert.equal(numbers.year(1805), 'eighteen oh-five');
  assert.equal(numbers.decimal('3.14'), 'three point one four');
  assert.match(us.phonemize('It costs $12.50.'), /twˈɛlv dˈɑləɹz ænd fˈɪfti sˈɛnts/);
  assert.match(us.phonemize('In 1987 it rained.'), /nˌIntˈin ˈATi sˈɛvən/);
});

test('words the dictionaries lack are guessed instead of left out', () => {
  assert.equal(spell('okafor'), 'ˈOkAfɔɹ');
  assert.match(us.phonemize('Ruth Okafor smiled.'), /ˈOkəfɔɹ/);
  assert.ok(guessWord('lighthousekeepers', us.lexicon).startsWith('lˈIthˌWs'));
  assert.equal(abbreviation('St.', 'Mary'), 'sənt');
  assert.equal(abbreviation('St', 'is'), 'stɹˈit');
  assert.match(us.phonemize('Press Ctrl+Shift+L.'), /kəntɹˈOl plˈʌs ʃˈɪft plˈʌs ˈɛl/);
  assert.match(us.phonemize('15 fps'), /ˌɛfpˌiˈɛs/);
  assert.match(us.phonemize('Write to help@example.com.'), /æt ɪɡzˈæmpəl dˌɑt kˈɑm/);
  // British voices get British sounds for guessed words too.
  assert.doesNotMatch(gb.phonemize('Ruth Okafor smiled.'), /[Oæ]/);
});

test('every phoneme the port writes is in the voice model\'s vocabulary', () => {
  for (const g2p of [us, gb]) {
    for (const { text } of sample.us) {
      const phonemes = g2p.phonemize(text);
      assert.equal(tokenIds(phonemes).length, Math.min([...phonemes].length, MAX_PHONEMES), `${text}\n${phonemes}`);
    }
  }
});

test('phonemes too long for one call are split at spaces', () => {
  const long = Array.from({ length: 200 }, () => 'hˈɛloʊ').join(' ');
  const parts = splitPhonemes(long);
  assert.ok(parts.length > 1);
  assert.ok(parts.every((part) => [...part].length <= MAX_PHONEMES));
  assert.equal(parts.join(' '), long);
  assert.deepEqual(splitPhonemes(''), []);
});

// ---------- Sentences and pronunciations ----------
test('text is read a sentence at a time, with where each one is in its paragraph', () => {
  const sentences = splitSentences(['The town wakes slowly.  Dr. Smith met J. R. Tolkien at 5 p.m. Then they left! "Why?" she asked.', 'Second paragraph']);
  assert.deepEqual(sentences.map((s) => s.text), ['The town wakes slowly.', 'Dr. Smith met J. R. Tolkien at 5 p.m.', 'Then they left!', '"Why?" she asked.', 'Second paragraph']);
  // Offsets are into the paragraph with its spaces collapsed, as the page measures them.
  assert.deepEqual(sentences[1], { block: 0, start: 23, end: 60, text: 'Dr. Smith met J. R. Tolkien at 5 p.m.' });
  assert.equal(sentences[4].block, 1);
  const long = `${'word '.repeat(60)}, ${'more '.repeat(60)}.`;
  assert.ok(splitSentences([long]).length >= 2, 'a very long sentence is split');
  assert.deepEqual(splitSentences(['  ', '...', '']), []);
});

test('pronunciations replace whole words in any case, and phonemes go in as they are', () => {
  const entries = sanitizePronunciations([{ word: 'Kokoro', say: '/kˈOkəɹO/' }, { word: 'SQL', say: 'sequel' }, { word: '', say: 'x' }, { word: 'sql', say: 'dup' }, 'bad']);
  assert.deepEqual(entries, [{ word: 'Kokoro', say: '/kˈOkəɹO/' }, { word: 'SQL', say: 'sequel' }]);
  assert.equal(applyPronunciations('KOKORO uses SQL, not MySQL.', entries), '[KOKORO](/kˈOkəɹO/) uses sequel, not MySQL.');
  assert.equal(us.phonemize(applyPronunciations('Kokoro is a model.', entries)), 'kˈOkəɹO ɪz ɐ mˈɑdᵊl.');
});

// ---------- Voices and settings ----------
test('the 24 English voices, and read aloud\'s settings with their defaults', () => {
  assert.equal(VOICES.length, 24);
  assert.equal(VOICES.filter((voice) => voice.british).length, 8);
  assert.equal(isVoice('af_heart'), true);
  assert.equal(isVoice('hf_alpha'), false, 'not an English voice');
  const defaults = sanitizeSettings({});
  assert.deepEqual([defaults.speechEngine, defaults.speechVoice, defaults.speechSpeed, defaults.speechHighlight, defaults.speechBackground, defaults.speechAsked],
    ['natural', 'af_heart', 1, true, true, false]);
  const bad = sanitizeSettings({ speechEngine: 'cloud', speechVoice: 'x', speechSpeed: 9, speechPronunciations: [{ word: 'a', say: 'b' }, 5] });
  assert.deepEqual([bad.speechEngine, bad.speechVoice, bad.speechSpeed, bad.speechPronunciations], ['natural', 'af_heart', 1, [{ word: 'a', say: 'b' }]]);
});

test('read aloud\'s calls take only what they need', () => {
  assert.equal(validators.seq(3), true);
  assert.equal(validators.seq(0), false);
  assert.equal(validators.seqAndText(3, 'no voice'), true);
  assert.equal(validators.seqAndText(3, 'x'.repeat(301)), false);
  assert.equal(validators.speechMenu('voice', 10, 4), true);
  assert.equal(validators.speechMenu('volume', 10, 4), false);
  assert.equal(validators.speechIntro('download'), true);
  assert.equal(validators.speechIntro('delete'), false);
  assert.equal(validators.speechRead(), true);
  assert.equal(validators.speechRead('here'), true);
  assert.equal(validators.speechRead('file'), false);
  assert.equal(validators.voiceId('bm_george'), true);
  assert.equal(validators.voiceId('../model'), false);
});

test('the page menu offers to read a selection, or the page from it', () => {
  const read = [];
  const items = buildContextMenuTemplate({ selectionText: 'Some words.', editFlags: {} }, {
    edit: () => {}, searchFor: () => {}, readAloud: (mode) => read.push(mode),
  });
  assert.deepEqual(items.slice(0, 2).map((item) => item.label), ['Read selection aloud', 'Read the page from here']);
  items[0].click();
  items[1].click();
  assert.deepEqual(read, ['selection', 'here']);
  const none = buildContextMenuTemplate({ selectionText: '', editFlags: {} }, { edit: () => {}, readAloud: () => {} });
  assert.ok(!none.some((item) => /Read/.test(item.label ?? '')));
});

// ---------- The voice files ----------
const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sb-speech-'));

function fileServer(bodies, { cut = Infinity } = {}) {
  const hits = [];
  const server = http.createServer((req, res) => {
    const body = bodies[req.url];
    if (!body) {
      res.writeHead(404);
      res.end();
      return;
    }
    const from = Number(/bytes=(\d+)-/.exec(req.headers.range ?? '')?.[1] ?? 0);
    hits.push({ url: req.url, from });
    res.writeHead(from ? 206 : 200, { 'content-length': body.length - from });
    const part = body.subarray(from, Math.min(body.length, from + cut));
    if (part.length < body.length - from) {
      // Cut off once this part has gone out.
      res.write(part, () => setTimeout(() => res.destroy(), 30));
    } else {
      res.end(part);
    }
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, hits, base: `http://127.0.0.1:${server.address().port}` })));
}

const nodeFetch = (url, init) => fetch(url, init);
const sha = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

test('the voice files are pinned: the Kokoro model and 24 voices, each with its size and checksum', () => {
  const files = kokoroFiles();
  assert.equal(files.length, 25);
  assert.ok(files.every((file) => /^https:\/\/huggingface\.co\/onnx-community\/Kokoro-82M-v1\.0-ONNX\/resolve\/[0-9a-f]{40}\//.test(file.url)));
  assert.ok(files.every((file) => /^[0-9a-f]{64}$/.test(file.sha256) && file.size > 0));
  assert.equal(files.reduce((n, f) => n + f.size, 0), 325532232 + 24 * 522240);
});

test('a download that stops goes on from where it stopped, and checks the result', async () => {
  const model = crypto.randomBytes(300_000);
  const voice = crypto.randomBytes(5000);
  const { server, hits, base } = await fileServer({ '/model': model, '/voice': voice }, { cut: 100_000 });
  const dir = tempDir();
  try {
    const store = new ModelStore({ dir, fetch: nodeFetch, files: [
      { name: 'model.onnx', url: `${base}/model`, size: model.length, sha256: sha(model) },
      { name: 'voices/af_heart.bin', url: `${base}/voice`, size: voice.length, sha256: sha(voice) },
    ] });
    assert.equal(store.status().state, 'missing');
    // The server cuts every response after 100 KB: each try goes on from the part file.
    for (let tries = 0; tries < 6 && !store.ready; tries += 1) await store.start();
    assert.equal(store.ready, true);
    // Each try asks for the rest from where the part file ends. (How much of a cut-off response a
    // client gets before the error depends on its HTTP stack: Node's fetch may drop the last read,
    // so the places are not always exactly 100 KB apart.)
    const from = hits.filter((h) => h.url === '/model').map((h) => h.from);
    assert.equal(from[0], 0);
    assert.ok(from.length >= 3 && from.every((at, i) => i === 0 || (at > from[i - 1] && at - from[i - 1] <= 100_000)), `${from}`);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'model.onnx')), model);
    assert.equal(fs.existsSync(path.join(dir, 'model.onnx.part')), false);
    assert.equal(store.status().state, 'ready');
    store.remove();
    assert.equal(fs.existsSync(dir), false);
    assert.equal(store.status().state, 'missing');
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a file that doesn\'t match its checksum is thrown away, not used', async () => {
  const body = crypto.randomBytes(2000);
  const { server, base } = await fileServer({ '/model': body });
  const dir = tempDir();
  try {
    const store = new ModelStore({ dir, fetch: nodeFetch, files: [{ name: 'model.onnx', url: `${base}/model`, size: body.length, sha256: '0'.repeat(64) }] });
    assert.equal(await store.start(), false);
    assert.equal(store.status().state, 'error');
    assert.match(store.status().error, /checksum/);
    assert.equal(fs.existsSync(path.join(dir, 'model.onnx')), false);
    assert.equal(fs.existsSync(path.join(dir, 'model.onnx.part')), false);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- The engine's process ----------
function fakeFork(handler) {
  const forks = [];
  const fork = () => {
    const child = new EventEmitter();
    child.killed = false;
    child.postMessage = (message) => setImmediate(() => {
      const reply = handler(message);
      if (reply) child.emit('message', { id: message.id, ...reply });
    });
    child.kill = () => { child.killed = true; child.emit('exit', 0); };
    forks.push(child);
    return child;
  };
  return { fork, forks };
}

test('the engine\'s process starts when needed, takes one request at a time, and closes when idle', async () => {
  const order = [];
  const { fork, forks } = fakeFork((message) => {
    order.push(message.type);
    if (message.type === 'speak') return { ok: true, samples: new Float32Array(10), sampleRate: 24000, phonemes: message.text };
    return { ok: true };
  });
  const service = new SpeechService({ modelDir: 'x', fork, idleMs: 30 });
  assert.equal(forks.length, 0, 'nothing runs until it is asked for');
  const [a, b] = await Promise.all([service.speak('one', { voice: 'af_heart', speed: 1 }), service.speak('two', { voice: 'af_heart', speed: 1 })]);
  assert.deepEqual([a.phonemes, b.phonemes], ['one', 'two']);
  assert.deepEqual(order, ['init', 'speak', 'speak']);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(forks[0].killed, true, 'closed after a while without use');
  await service.speak('three', { voice: 'af_heart', speed: 1 });
  assert.equal(forks.length, 2, 'started again when needed');
  service.release();
});

test('an engine that fails or stops makes its requests fail, not hang', async () => {
  const { fork, forks } = fakeFork((message) => (message.type === 'speak' ? { ok: false, error: 'no model' } : { ok: true }));
  const service = new SpeechService({ modelDir: 'x', fork });
  await assert.rejects(service.speak('x', { voice: 'af_heart', speed: 1 }), /no model/);
  const hanging = new SpeechService({ modelDir: 'x', fork: fakeFork(() => null).fork });
  const pending = hanging.speak('x', { voice: 'af_heart', speed: 1 });
  await new Promise((resolve) => setImmediate(resolve));
  hanging.child.emit('exit', 1);
  await assert.rejects(pending, /stopped/);
  service.release();
  assert.ok(forks.length >= 1);
});

// ---------- The reading controller ----------
function controller({ natural = true, fail = false } = {}) {
  const sent = [];
  const marks = [];
  const speakCalls = [];
  const settings = { data: sanitizeSettings({}), update(patch) { Object.assign(this.data, patch); } };
  const contents = { isDestroyed: () => false };
  const tab = { id: 7, kind: 'web', title: 'River', view: { webContents: contents } };
  const reader = new ReadAloud({
    tabs: { tabs: new Map([[7, tab]]) },
    settings,
    engine: { speak: async (text, options) => { speakCalls.push({ text, ...options }); if (fail) throw new Error('broken'); return { samples: new Float32Array(text.length), sampleRate: 24000 }; } },
    player: (channel, payload) => sent.push({ channel, ...payload }),
    canUseNatural: () => natural,
    collect: async () => ({ title: 'River', blocks: ['One. Two. Three.'], highlightable: true }),
    mark: (_contents, block, start, end) => marks.push([block, start, end]),
    paint: async () => 'painted',
    unpaint: () => {},
  });
  return { reader, sent, marks, speakCalls, tab, settings };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

test('sentences are read in order, made ahead, marked, and reading ends after the last', async () => {
  const { reader, sent, marks, speakCalls, tab } = controller();
  assert.equal(await reader.start(tab), true);
  await settle();
  assert.deepEqual(sent.filter((s) => s.channel === 'speech:play').map((s) => [s.index, s.kind]), [[0, 'audio']]);
  assert.deepEqual(speakCalls.map((c) => c.text), ['One.', 'Two.', 'Three.'], 'the next two are made ahead');
  assert.deepEqual(marks, [[0, 0, 4]]);
  const first = sent.find((s) => s.channel === 'speech:play').seq;
  reader.ended(first + 99); // an old sentence's end changes nothing
  assert.equal(reader.index, 0);
  reader.ended(first);
  await settle();
  assert.equal(reader.index, 1);
  assert.equal(speakCalls.length, 3, 'audio made ahead is used, not made again');
  reader.ended(reader.seq);
  await settle();
  reader.ended(reader.seq);
  await settle();
  assert.equal(reader.active, false, 'finished');
  assert.deepEqual(marks.at(-1), [-1, 0, 0], 'the mark is taken away');
  assert.equal(sent.at(-1).channel, 'speech:stop');
});

test('without natural voices a Windows voice reads; a failing engine hands over to one', async () => {
  const windows = controller({ natural: false });
  await windows.reader.start(windows.tab);
  await settle();
  assert.deepEqual(windows.sent.filter((s) => s.channel === 'speech:play').map((s) => [s.kind, s.text, s.rate]), [['say', 'One.', 1]]);
  assert.equal(windows.speakCalls.length, 0);
  const failing = controller({ fail: true });
  await failing.reader.start(failing.tab);
  await settle();
  await settle();
  assert.equal(failing.reader.state().engine, 'windows');
  assert.equal(failing.sent.filter((s) => s.channel === 'speech:play').at(-1).kind, 'say');
});

test('pause, resume, next, previous and stop', async () => {
  const { reader, sent, tab } = controller();
  await reader.start(tab);
  await settle();
  reader.toggle();
  assert.equal(reader.state().paused, true);
  assert.equal(sent.at(-1).channel, 'speech:pause');
  reader.toggle();
  assert.equal(sent.at(-1).channel, 'speech:resume');
  reader.next();
  await settle();
  assert.equal(reader.index, 1);
  reader.previous();
  await settle();
  assert.equal(reader.index, 0);
  reader.previous();
  await settle();
  assert.equal(reader.index, 0, 'not before the first');
  reader.stop();
  assert.equal(reader.active, false);
});

test('nothing to read says so, and starts nothing', async () => {
  const notes = [];
  const { reader, tab } = controller();
  reader.collect = async () => ({ title: '', blocks: ['   '], highlightable: false });
  reader.notify = (text) => notes.push(text);
  assert.equal(await reader.start(tab, 'selection'), false);
  assert.equal(reader.active, false);
  assert.match(notes[0], /Select some text/);
});

test('the page scripts never reach the page\'s own world or build markup from its text', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../src/main/speech/page-text.js'), 'utf8');
  assert.match(source, /executeJavaScriptInIsolatedWorld\(READER_WORLD/);
  assert.doesNotMatch(source, /innerHTML|executeJavaScript\(/);
  const player = fs.readFileSync(path.join(__dirname, '../../src/renderer/player.js'), 'utf8');
  assert.doesNotMatch(player, /innerHTML/);
});

test('sentence splitting stays linear on punctuation runs, pronunciations hit exact spans, and currencies handle large/1-digit cents', () => {
  const { sentenceEnds } = require('../../src/main/speech/speech-text');
  const start = performance.now();
  assert.deepEqual(sentenceEnds(`${'.'.repeat(20000)} a`), []);
  assert.ok(performance.now() - start < 200, 'no quadratic ReDoS backtracking');

  const rules = sanitizePronunciations([{ word: 'git', say: '/ZZZZ/' }]);
  assert.match(us.phonemize(applyPronunciations('A digital git repo.', rules)), /ZZZZ/);
  assert.match(us.phonemize(applyPronunciations('github and git.', rules)), /^ɡˈɪthˌʌb .* ZZZZ\.$/);

  assert.doesNotThrow(() => us.phonemize('$1000000000000000000000'));
  assert.match(us.phonemize('It costs $1.5.'), /fˈɪfti sˈɛnts/);
});

test('ReadAloud skips zero-sample sentences instead of stalling and aborts start if tab closes', async () => {
  const { reader, tab, sent } = controller();
  let calls = 0;
  reader.engine.speak = async () => {
    calls += 1;
    return { samples: calls === 1 ? new Float32Array(0) : new Float32Array(10), sampleRate: 24000 };
  };
  await reader.start(tab, 'page');
  await settle();
  await settle();
  assert.equal(reader.index, 1, 'skipped empty first sentence to second');
  assert.equal(sent.filter((m) => m.channel === 'speech:play').length, 1);
  reader.stop();

  let resolveCollect;
  reader.collect = () => new Promise((resolve) => { resolveCollect = resolve; });
  const pending = reader.start(tab, 'page');
  reader.stop();
  resolveCollect({ title: 'X', blocks: ['Hello world.'], highlightable: false });
  assert.equal(await pending, false);
  assert.equal(reader.active, false);
});
