'use strict';

// 0.18: read aloud, part 2. The sleep timer (counting only while reading, fading, pausing, or
// stopping at the end of a paragraph), following the reading and "Back to reading", saving a
// page as audio (the WAV file, and its row in the Downloads list), the engine putting reading
// before saving, and the new settings and checks.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { ReadAloud, SLEEP_MINUTES, FADE_MS } = require('../../src/main/speech/read-aloud');
const { SpeechService } = require('../../src/main/speech/speech-service');
const { AudioExport, audioFileName, wavHeader, pcm16, PART_SUFFIX } = require('../../src/main/speech/audio-export');
const { createSpeechSave } = require('../../src/main/speech/speech-save');
const { highlightScript, collectScript, HIGHLIGHT_COLORS } = require('../../src/main/speech/page-text');
const { DownloadManager } = require('../../src/main/download-manager');
const { sanitizeSettings } = require('../../src/main/storage/settings');
const { validators } = require('../../src/main/security/ipc-validate');

const settle = () => new Promise((resolve) => setImmediate(resolve));

function controller({ blocks = ['One. Two. Three.'], natural = true, mark } = {}) {
  let clock = 1_000_000;
  const sent = [];
  const marks = [];
  const settings = { data: sanitizeSettings({}), update(patch) { Object.assign(this.data, patch); } };
  const contents = { isDestroyed: () => false, getURL: () => 'https://example.com/river' };
  const tab = { id: 7, kind: 'web', title: 'River', view: { webContents: contents } };
  const reader = new ReadAloud({
    tabs: { tabs: new Map([[7, tab]]) },
    settings,
    engine: { speak: async (text) => ({ samples: new Float32Array(text.length * 100), sampleRate: 24000 }) },
    player: (channel, payload) => sent.push({ channel, ...payload }),
    canUseNatural: () => natural,
    collect: async () => ({ title: 'River', blocks, highlightable: true }),
    mark: mark ?? (async (_contents, block, start, end, options) => { marks.push({ block, start, end, ...options }); return { ok: true, away: false }; }),
    paint: async () => 'painted',
    unpaint: () => {},
    now: () => clock,
  });
  const advance = (t, ms) => {
    clock += ms;
    t.mock.timers.tick(ms);
  };
  return { reader, sent, marks, tab, settings, advance };
}

const channels = (sent, name) => sent.filter((s) => s.channel === name);

// ---------- The sleep timer ----------
test('the sleep timer fades the voice out over its last ten seconds, then pauses the reading', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { reader, sent, advance, tab } = controller();
  await reader.start(tab);
  await settle();
  assert.deepEqual(SLEEP_MINUTES, [5, 10, 15, 30, 45, 60]);
  assert.equal(reader.setSleep(7), false, 'only the menu\'s choices');
  assert.equal(reader.setSleep(5), true);
  assert.deepEqual(reader.state().sleep, { kind: 'time', minutes: 5, secondsLeft: 300, running: true });
  advance(t, 5 * 60 * 1000 - FADE_MS - 1);
  assert.equal(channels(sent, 'speech:fade').length, 0);
  advance(t, 1);
  assert.deepEqual(channels(sent, 'speech:fade').at(-1), { channel: 'speech:fade', seconds: 10 });
  advance(t, FADE_MS);
  const state = reader.state();
  assert.equal(state.paused, true, 'paused, not stopped, so Play goes on from here');
  assert.equal(state.active, true);
  assert.equal(state.sleptByTimer, true);
  assert.equal(state.sleep, null, 'the timer is used up');
  const pauseAt = sent.findIndex((s) => s.channel === 'speech:pause');
  const fullAt = sent.findIndex((s) => s.channel === 'speech:fade' && s.seconds === 0);
  assert.ok(pauseAt >= 0 && fullAt > pauseAt, 'paused before the volume comes back');
  reader.toggle();
  assert.equal(reader.state().sleptByTimer, false);
  reader.stop();
});

test('the countdown holds while reading is paused, and minutes can be added', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { reader, advance, tab } = controller();
  await reader.start(tab);
  await settle();
  reader.setSleep(5);
  advance(t, 60 * 1000);
  reader.toggle(); // pause
  assert.deepEqual(reader.state().sleep, { kind: 'time', minutes: 5, secondsLeft: 240, running: false });
  advance(t, 30 * 60 * 1000);
  assert.equal(reader.state().sleep.secondsLeft, 240, 'no time passes while paused');
  assert.equal(reader.state().sleptByTimer, false);
  reader.toggle(); // resume
  assert.equal(reader.setSleep({ add: 5 }), true);
  assert.equal(reader.state().sleep.secondsLeft, 540);
  assert.equal(reader.setSleep({ add: 7 }), false);
  advance(t, 539 * 1000);
  assert.equal(reader.state().paused, false);
  advance(t, 1000);
  assert.equal(reader.state().paused, true);
  reader.stop();
});

test('without the fade, the timer just pauses; off and stopping clear it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { reader, sent, advance, tab, settings } = controller();
  settings.data.speechFade = false;
  await reader.start(tab);
  await settle();
  reader.setSleep(10);
  advance(t, 10 * 60 * 1000);
  assert.equal(channels(sent, 'speech:fade').length, 0);
  assert.equal(reader.state().paused, true);
  reader.toggle();
  reader.setSleep(15);
  reader.setSleep(0);
  assert.equal(reader.state().sleep, null);
  advance(t, 60 * 60 * 1000);
  assert.equal(reader.state().paused, false, 'turned off');
  reader.setSleep(30);
  reader.stop();
  assert.equal(reader.state().sleep, null, 'the timer is for this reading only');
});

test('"at the end of this paragraph" pauses before the next paragraph, ready to go on from it', async () => {
  const { reader, sent, tab } = controller({ blocks: ['One. Two.', 'Three. Four.'] });
  await reader.start(tab);
  await settle();
  reader.setSleep('block');
  assert.deepEqual(reader.state().sleep, { kind: 'block' });
  reader.ended(reader.seq); // "One." ends: same paragraph, reading goes on
  await settle();
  assert.equal(reader.index, 1);
  assert.equal(reader.state().paused, false);
  reader.ended(reader.seq); // "Two." ends: the paragraph is done
  await settle();
  const state = reader.state();
  assert.equal(state.index, 2, 'the next paragraph is ready');
  assert.equal(state.paused, true);
  assert.equal(state.sleptByTimer, true);
  assert.equal(state.sleep, null);
  assert.equal(channels(sent, 'speech:play').at(-1).paused, true, 'sent paused: not a sound until Play');
  reader.toggle();
  assert.equal(reader.state().paused, false);
  reader.stop();
});

// ---------- Following the reading ----------
test('the mark has the chosen colour and follows the reading; scrolled away, the bar offers to go back', async () => {
  let away = false;
  const calls = [];
  const { reader, tab, settings } = controller({
    mark: async (_contents, block, start, end, options) => { calls.push({ block, ...options }); return { ok: true, away }; },
  });
  settings.data.speechHighlightColor = 'green';
  await reader.start(tab);
  await settle();
  assert.deepEqual(calls[0], { block: 0, color: 'green', follow: true, force: false });
  assert.equal(reader.state().away, false);
  away = true;
  reader.next();
  await settle();
  assert.equal(reader.state().away, true);
  away = false;
  reader.follow();
  await settle();
  assert.equal(calls.at(-1).force, true, 'Back to reading scrolls back and follows again');
  assert.equal(reader.state().away, false);
  settings.data.speechFollow = false;
  reader.next();
  await settle();
  assert.equal(calls.at(-1).follow, false);
  reader.stop();
});

test('a new highlight colour from Settings applies to the page at once', async () => {
  const painted = [];
  const removed = [];
  const { reader, tab, settings, marks } = controller();
  reader.paint = async (_contents, color) => { painted.push(color); return `key-${painted.length}`; };
  reader.unpaint = (_contents, key) => removed.push(key);
  await reader.start(tab);
  await settle();
  settings.data.speechHighlightColor = 'yellow';
  reader.repaint();
  await settle();
  assert.deepEqual(painted, ['blue', 'yellow']);
  assert.deepEqual(removed, ['key-1'], 'the old colour is taken away');
  assert.equal(marks.at(-1).color, 'yellow');
  reader.stop();
  assert.deepEqual(removed, ['key-1', 'key-2'], 'and the new one when reading stops');
});

test('the page scripts: colours are fixed values, what is passed in is never markup', () => {
  const script = highlightScript(2, 0, 10, { color: HIGHLIGHT_COLORS.yellow, follow: true, force: false });
  assert.match(script, /rgba\(253, 214, 99, 0\.6\)/);
  assert.doesNotMatch(script, /innerHTML|insertAdjacentHTML/);
  assert.match(collectScript('page'), /speechCleanup/);
  assert.deepEqual(Object.keys(HIGHLIGHT_COLORS), ['blue', 'yellow', 'green']);
});

// ---------- The engine: reading first ----------
test('the engine makes the sentences being read before the next piece of a saved file', async () => {
  const order = [];
  const replies = [];
  const fork = () => {
    const child = new EventEmitter();
    child.postMessage = (message) => {
      if (message.type === 'init') return;
      order.push(message.text);
      replies.push(() => child.emit('message', { id: message.id, ok: true, samples: new Float32Array(1), sampleRate: 24000 }));
    };
    child.kill = () => child.emit('exit', 0);
    return child;
  };
  const service = new SpeechService({ modelDir: 'x', fork, idleMs: 1000 });
  const done = [
    service.speak('save 1', { voice: 'af_heart', speed: 1, low: true }),
    service.speak('save 2', { voice: 'af_heart', speed: 1, low: true }),
    service.speak('read 1', { voice: 'af_heart', speed: 1 }),
    service.speak('read 2', { voice: 'af_heart', speed: 1 }),
  ];
  for (let i = 0; i < 4; i += 1) {
    await settle();
    replies.shift()();
  }
  await Promise.all(done);
  assert.deepEqual(order, ['save 1', 'read 1', 'read 2', 'save 2']);
  service.release();
});

// ---------- Save as audio ----------
test('audio file names are the page title, made safe for Windows', () => {
  assert.equal(audioFileName('Why shade matters: a city <guide>?'), 'Why shade matters a city guide.wav');
  assert.equal(audioFileName('  '), 'Read aloud.wav');
  assert.equal(audioFileName('CON'), 'CON (audio).wav');
  assert.equal(audioFileName('Dots...'), 'Dots.wav');
  assert.ok(audioFileName('x'.repeat(500)).length <= 124);
});

test('the WAV header and samples are what players expect', () => {
  const header = wavHeader(48000, 24000);
  assert.equal(header.toString('ascii', 0, 4), 'RIFF');
  assert.equal(header.readUInt32LE(4), 36 + 48000);
  assert.equal(header.toString('ascii', 8, 16), 'WAVEfmt ');
  assert.equal(header.readUInt16LE(22), 1, 'one channel');
  assert.equal(header.readUInt32LE(24), 24000);
  assert.equal(header.readUInt16LE(34), 16, '16-bit');
  assert.equal(header.readUInt32LE(40), 48000);
  const samples = pcm16(new Float32Array([0, 1, -1, 2]), 24000, 0.001);
  assert.equal(samples.length, (24 + 4) * 2, 'the silence comes first');
  assert.equal(samples.readInt16LE(24 * 2 + 2), 32767);
  assert.equal(samples.readInt16LE(24 * 2 + 4), -32768);
  assert.equal(samples.readInt16LE(24 * 2 + 6), 32767, 'clipped');
});

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sb-audio-'));
}

const waitFor = (emitter, event) => new Promise((resolve) => emitter.once(event, (...args) => resolve(args)));

test('a page saved as audio is written under a temporary name, then takes its own', async () => {
  const dir = tempDir();
  try {
    const lows = [];
    const engine = { speak: async (text, options) => { lows.push(options.low); return { samples: new Float32Array(text.length), sampleRate: 24000 }; } };
    const savePath = path.join(dir, 'River.wav');
    const job = new AudioExport({
      engine, voice: 'af_heart', voiceName: 'Heart', speed: 1, savePath, url: 'https://example.com/river',
      sentences: [{ block: 0, text: 'One two.' }, { block: 0, text: 'Three.' }, { block: 1, text: 'Four.' }],
    });
    let sawTemp = false;
    job.on('updated', () => { if (fs.existsSync(`${savePath}${PART_SUFFIX}`)) sawTemp = true; });
    const finished = waitFor(job, 'done');
    job.start();
    const [, state] = await finished;
    assert.equal(state, 'completed');
    assert.ok(sawTemp, 'made under a temporary name');
    assert.equal(fs.existsSync(`${savePath}${PART_SUFFIX}`), false);
    assert.deepEqual(lows, [true, true, true], 'after anything being read');
    const file = fs.readFileSync(savePath);
    // 8 + 6 + 5 samples, 0.12 s between sentences and 0.45 s between paragraphs.
    const samples = 8 + 6 + 5 + Math.round(0.12 * 24000) + Math.round(0.45 * 24000);
    assert.equal(file.length, 44 + samples * 2);
    assert.equal(file.readUInt32LE(40), samples * 2);
    assert.equal(job.getReceivedBytes(), file.length);
    assert.equal(job.getTotalBytes(), file.length);
    assert.deepEqual(job.getProgress().done, 3);
    assert.match(job.getNote(), /^Heart/);
    assert.equal(job.canResume(), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cancelling or a failing voice leaves no file behind', async () => {
  const dir = tempDir();
  try {
    let release;
    const slow = { speak: () => new Promise((resolve) => { release = () => resolve({ samples: new Float32Array(10), sampleRate: 24000 }); }) };
    const cancelled = new AudioExport({ engine: slow, voice: 'af_heart', speed: 1, savePath: path.join(dir, 'a.wav'), sentences: [{ block: 0, text: 'One.' }] });
    const cancelDone = waitFor(cancelled, 'done');
    cancelled.start();
    await new Promise((resolve) => setTimeout(resolve, 20));
    cancelled.cancel();
    release();
    assert.equal((await cancelDone)[1], 'cancelled');
    const failing = new AudioExport({
      engine: { speak: async () => { throw new Error('no model'); } }, voice: 'af_heart', speed: 1, savePath: path.join(dir, 'b.wav'), sentences: [{ block: 0, text: 'One.' }],
    });
    const failDone = waitFor(failing, 'done');
    failing.start();
    assert.equal((await failDone)[1], 'interrupted');
    assert.equal(failing.error, 'no model');
    assert.deepEqual(fs.readdirSync(dir), [], 'nothing left in the folder');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the Downloads list shows saved audio, never queues, splits or retries it, and forgets an unfinished one', async () => {
  const dir = tempDir();
  try {
    const storePath = path.join(dir, 'downloads.json');
    const manager = new DownloadManager({ storePath, maxActive: () => 1, startDownload: () => {} });
    let release;
    const engine = { speak: () => new Promise((resolve) => { release = () => resolve({ samples: new Float32Array(100), sampleRate: 24000 }); }) };
    const job = new AudioExport({
      engine, voice: 'af_heart', voiceName: 'Heart', speed: 1, savePath: path.join(dir, 'River.wav'), url: 'https://example.com/river',
      sentences: [{ block: 0, text: 'One.' }, { block: 0, text: 'Two.' }],
    });
    const id = manager.addMade(job, { kind: 'audio' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    let [entry] = manager.list();
    assert.equal(entry.id, id);
    assert.equal(entry.made, 'speech');
    assert.equal(entry.state, 'progressing');
    assert.equal(entry.kind, 'audio');
    assert.deepEqual(entry.making, { done: 0, count: 2, secondsLeft: null });
    assert.equal(entry.retry, null);
    assert.equal(manager.activeCount(), 0, 'it doesn\'t hold back real downloads');
    assert.equal(manager.retry(id), false);
    // It goes on to the end.
    const completed = new Promise((resolve) => manager.once('completed', resolve));
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    const done = await completed;
    assert.equal(done.made, 'speech');
    [entry] = manager.list();
    assert.equal(entry.state, 'completed');
    assert.equal(entry.retry, null);
    assert.match(entry.note, /^Heart/);
    assert.ok(fs.existsSync(entry.path));
    // One still being made when the browser closes can't be picked up again.
    const second = new AudioExport({
      engine, voice: 'af_heart', voiceName: 'Heart', speed: 1, savePath: path.join(dir, 'Lake.wav'), url: 'https://example.com/lake',
      sentences: [{ block: 0, text: 'One.' }],
    });
    manager.addMade(second, { kind: 'audio' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    manager.save();
    const stopped = waitFor(second, 'done');
    second.cancel();
    await stopped;
    const reopened = new DownloadManager({ storePath, startDownload: () => {} });
    reopened.load();
    const [saved, finished] = reopened.list();
    assert.equal(saved.filename, 'Lake.wav');
    assert.equal(saved.state, 'interrupted');
    assert.equal(saved.made, 'speech');
    assert.equal(saved.retry, null);
    assert.match(saved.error, /closed/);
    assert.equal(finished.state, 'completed');
    assert.equal(reopened.retry(saved.id), false);
    manager.shutdown();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('saving from the bar: the whole page or from the sentence being read, into the downloads folder', async () => {
  const dir = tempDir();
  try {
    const { reader, tab, settings } = controller({ blocks: ['One. Two.', 'Three.'] });
    const added = [];
    const notes = [];
    const downloads = { list: () => [], addMade: (job, options) => { added.push({ job, options }); } };
    const save = createSpeechSave({
      readAloud: reader, engine: { speak: async () => ({ samples: new Float32Array(1), sampleRate: 24000 }) }, downloads,
      tabs: { tabs: new Map([[7, tab]]) }, settings, folder: () => dir, notify: (text) => notes.push(text),
    });
    assert.equal(save.info(), null, 'nothing is being read');
    await reader.start(tab);
    await settle();
    reader.next();
    await settle();
    const info = save.info();
    assert.equal(info.canSave, true);
    assert.equal(info.count, 3);
    assert.equal(info.index, 1);
    assert.ok(info.page.seconds >= info.here.seconds);
    assert.equal(info.page.bytes, info.page.seconds * 48000);
    assert.deepEqual(save.save('here'), { ok: true, filename: 'River.wav' });
    assert.deepEqual(added[0].job.sentences.map((s) => s.text), ['Two.', 'Three.']);
    assert.equal(added[0].options.isPrivate, false);
    assert.equal(added[0].job.getSavePath(), path.join(dir, 'River.wav'));
    assert.match(notes[0], /Saving “River\.wav” to Downloads/);
    added[0].job.cancel();
    reader.stop();
    const windows = controller({ natural: false });
    await windows.reader.start(windows.tab);
    const blocked = createSpeechSave({ readAloud: windows.reader, engine: {}, downloads, tabs: { tabs: new Map() }, settings, folder: () => dir, notify: () => {} });
    assert.equal(blocked.info().canSave, false, 'Windows voices can\'t be saved');
    assert.deepEqual(blocked.save('page'), { ok: false });
    windows.reader.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- Settings and checks ----------
test('the new settings and what the player may send', () => {
  const defaults = sanitizeSettings({});
  assert.equal(defaults.speechHighlightColor, 'blue');
  assert.equal(defaults.speechFollow, true);
  assert.equal(defaults.speechFade, true);
  const chosen = sanitizeSettings({ speechHighlightColor: 'green', speechFollow: false, speechFade: false });
  assert.deepEqual([chosen.speechHighlightColor, chosen.speechFollow, chosen.speechFade], ['green', false, false]);
  assert.equal(sanitizeSettings({ speechHighlightColor: 'red; }' }).speechHighlightColor, 'blue');
  assert.equal(validators.speechMenu('sleep', 10, 10), true);
  assert.equal(validators.speechMenu('other', 10, 10), false);
  assert.equal(validators.speechSave('page'), true);
  assert.equal(validators.speechSave('here'), true);
  assert.equal(validators.speechSave('selection'), false);
  assert.equal(validators.speechSave(), false);
  assert.equal(audioFileName('CON.2026'), 'CON.2026 (audio).wav');
  assert.equal(audioFileName('NUL.txt'), 'NUL.txt (audio).wav');
  assert.equal(audioFileName('a\u202eb'), 'a b.wav');
});

test('SpeechService release drops queued work instead of respawning and ignores old child exit', async () => {
  const { EventEmitter } = require('node:events');
  const forks = [];
  const fork = () => {
    const child = new EventEmitter();
    child.killed = false;
    child.kill = () => { child.killed = true; };
    child.postMessage = (message) => {
      if (message.type === 'init') queueMicrotask(() => child.emit('message', { id: message.id, ok: true }));
    };
    forks.push(child);
    return child;
  };
  const service = new SpeechService({ modelDir: 'x', fork });
  const first = service.speak('one', { voice: 'af_heart', speed: 1 });
  const second = service.speak('two', { voice: 'af_heart', speed: 1 });
  const child1 = forks[0];
  service.release();
  child1.emit('exit', 0);
  await assert.rejects(first, /stopped/);
  await assert.rejects(second, /stopped/);
  assert.equal(forks.length, 1, 'release() must not respawn a second worker for dropped queued requests');

  // A delayed exit from oldChild after newChild started must not reject newChild's request.
  const service2 = new SpeechService({ modelDir: 'x', fork });
  const p1 = service2.speak('a', { voice: 'af_heart', speed: 1 });
  const oldChild = forks.at(-1);
  service2.release();
  await assert.rejects(p1, /stopped/);
  const p2 = service2.speak('b', { voice: 'af_heart', speed: 1 });
  const newChild = forks.at(-1);
  assert.notEqual(newChild, oldChild);
  oldChild.emit('exit', 0);
  let settled = false;
  p2.catch(() => { settled = true; });
  await new Promise((r) => setImmediate(r));
  assert.equal(settled, false, 'new child request stays alive after old child exits');
  service2.release();
  newChild.emit('exit', 0);
  await assert.rejects(p2, /stopped/);
});
