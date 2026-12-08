// @ts-check
'use strict';

// Save as audio: a page's sentences, made with a natural voice one after another and written to
// a WAV file. To the Downloads list it looks like a download (the methods of Electron's
// DownloadItem that the list uses), so it gets the same row, progress, Cancel, Open and Show in
// folder. The file is written under a temporary name and only takes its own once complete.
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const PART_SUFFIX = '.sbpart';
const HEADER_BYTES = 44;
const DEFAULT_RATE = 24000; // the natural voices' sample rate
const CHARS_PER_SECOND = 15; // as in read-aloud.js: about how fast a voice reads at normal speed
const SENTENCE_GAP = 0.12; // seconds of silence between sentences
const BLOCK_GAP = 0.45; // and between paragraphs
const MAX_NAME = 120;
const MAX_WAV_DATA_BYTES = 0xffffffff - HEADER_BYTES;

// A file name for a page's audio: its title, without what Windows doesn't allow in a name.
function audioFileName(title) {
  let base = String(title ?? '')
    .replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  base = base.slice(0, MAX_NAME).replace(/[. ]+$/, '').trim() || 'Read aloud';
  if (/^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?=\.|$)/i.test(base)) base = `${base} (audio)`;
  return `${base}.wav`;
}

// The 44 bytes before the samples of a mono, 16-bit WAV file.
function wavHeader(dataBytes, sampleRate) {
  const header = Buffer.alloc(HEADER_BYTES);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // the size of this part
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // one channel
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28); // bytes a second
  header.writeUInt16LE(2, 32); // bytes a sample
  header.writeUInt16LE(16, 34); // bits a sample
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataBytes, 40);
  return header;
}

// Samples between -1 and 1, as 16-bit numbers, after `silence` seconds of quiet.
function pcm16(samples, sampleRate, silence = 0) {
  const quiet = Math.round(silence * sampleRate);
  const out = Buffer.alloc((quiet + samples.length) * 2);
  for (let i = 0; i < samples.length; i += 1) {
    const value = Math.max(-1, Math.min(1, samples[i] || 0));
    out.writeInt16LE(Math.round(value < 0 ? value * 0x8000 : value * 0x7fff), (quiet + i) * 2);
  }
  return out;
}

class AudioExport extends EventEmitter {
  // `engine.speak(text, { voice, speed, pronunciations, low })` makes a sentence's audio;
  // `sentences` are read-aloud.js's ({ block, text }), `voiceName` is for the list.
  /**
   * @param {object} options
   * @param {{ speak: (text: string, options: object) => Promise<{ samples: Float32Array, sampleRate: number }> }} options.engine
   * @param {Array<{ block: number, text: string }>} options.sentences
   * @param {string} options.voice
   * @param {string} [options.voiceName]
   * @param {number} options.speed
   * @param {Array<object>} [options.pronunciations]
   * @param {string} options.savePath
   * @param {string} [options.url]
   * @param {() => number} [options.now]
   */
  constructor({ engine, sentences, voice, voiceName = '', speed, pronunciations = [], savePath, url = '', now = Date.now }) {
    super();
    this.engine = engine;
    this.sentences = sentences.map(({ block, text }) => ({ block, text }));
    this.voice = voice;
    this.voiceName = voiceName;
    this.speed = speed;
    this.pronunciations = pronunciations;
    this.savePath = savePath;
    this.url = url;
    this.now = now;
    this.isMade = true;
    this.state = 'progressing';
    this.paused = true; // until start()
    this.done = 0; // sentences written
    this.written = 0; // bytes of samples written
    this.sampleRate = DEFAULT_RATE;
    this.chars = this.sentences.reduce((sum, sentence) => sum + sentence.text.length, 0);
    this.charsDone = 0;
    this.busyMs = 0; // time spent making the audio so far
    this.run = 0;
    /** @type {fs.promises.FileHandle | null} */
    this.handle = null;
    /** @type {Promise<unknown>} */
    this.io = Promise.resolve();
    this.error = '';
  }

  get tempPath() {
    return `${this.savePath}${PART_SUFFIX}`;
  }

  // ---------- What a DownloadItem offers ----------
  getFilename() { return path.basename(this.savePath); }
  getURL() { return this.url; }
  getURLChain() { return this.url ? [this.url] : []; }
  getMimeType() { return 'audio/wav'; }
  getETag() { return ''; }
  getLastModifiedTime() { return ''; }
  getStartTime() { return 0; }
  getSavePath() { return this.savePath; }
  getState() { return this.state; }
  isPaused() { return this.paused && this.state === 'progressing'; }
  canResume() { return false; }
  getReceivedBytes() { return this.state === 'completed' ? HEADER_BYTES + this.written : this.written; }
  getCurrentBytesPerSecond() { return 0; }

  // About how big the file will be, from how much audio each character has made so far.
  getTotalBytes() {
    if (this.state === 'completed') return HEADER_BYTES + this.written;
    const perChar = this.charsDone > 0 ? this.written / this.charsDone : (this.sampleRate * 2) / (CHARS_PER_SECOND * this.speed);
    return Math.max(this.written + 1, Math.round(this.written + (this.chars - this.charsDone) * perChar));
  }

  // For the list: how far along it is, and about how long the rest takes to make.
  getProgress() {
    const left = this.chars - this.charsDone;
    const perChar = this.charsDone > 0 ? this.busyMs / this.charsDone : 0;
    return {
      done: this.done,
      count: this.sentences.length,
      secondsLeft: perChar > 0 ? Math.round((left * perChar) / 1000) : null,
    };
  }

  // "Heart · 8 min 12 s", once there is audio.
  getNote() {
    const seconds = Math.round(this.written / 2 / this.sampleRate);
    if (!seconds) return this.voiceName;
    const length = seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
    return [this.voiceName, length].filter(Boolean).join(' · ');
  }

  // ---------- Control ----------
  start() {
    this.resume();
  }

  withIo(fn) {
    const next = this.io.catch(() => {}).then(fn);
    this.io = next.catch(() => {});
    return next;
  }

  resume() {
    if (this.state !== 'progressing' || !this.paused) return;
    this.paused = false;
    const run = ++this.run;
    this.make(run).catch((error) => this.fail(error, run));
    this.update();
  }

  pause() {
    if (this.state !== 'progressing' || this.paused) return;
    this.paused = true;
    this.run += 1;
    this.update();
  }

  cancel() {
    this.end('cancelled');
  }

  // The browser is closing: what was made is thrown away (it can't be picked up again).
  abort() {
    this.end('interrupted', 'the browser closed before it was finished');
  }

  async make(run) {
    await this.withIo(async () => {
      if (run !== this.run || this.state !== 'progressing' || this.handle) return;
      this.handle = await fs.promises.open(this.tempPath, 'w');
      await this.handle.write(wavHeader(0, this.sampleRate), 0, HEADER_BYTES, 0);
    });
    while (run === this.run && this.state === 'progressing' && this.done < this.sentences.length) {
      const sentence = this.sentences[this.done];
      const began = this.now();
      const audio = await this.engine.speak(sentence.text, { voice: this.voice, speed: this.speed, pronunciations: this.pronunciations, low: true });
      if (run !== this.run || this.state !== 'progressing') return;
      if (!audio?.samples || !(audio.sampleRate > 0)) throw new Error('the voice made no audio');
      if (this.done === 0) this.sampleRate = audio.sampleRate;
      const previous = this.sentences[this.done - 1];
      const gap = !previous ? 0 : previous.block === sentence.block ? SENTENCE_GAP : BLOCK_GAP;
      const bytes = pcm16(audio.samples, this.sampleRate, gap);
      if (this.written + bytes.length > MAX_WAV_DATA_BYTES) throw new Error('the audio is too long for a WAV file');
      const wrote = await this.withIo(async () => {
        if (run !== this.run || this.state !== 'progressing' || !this.handle) return false;
        await this.handle.write(bytes, 0, bytes.length, HEADER_BYTES + this.written);
        return true;
      });
      if (!wrote || run !== this.run || this.state !== 'progressing') return;
      this.written += bytes.length;
      this.done += 1;
      this.charsDone += sentence.text.length;
      this.busyMs += Math.max(0, this.now() - began);
      this.update();
    }
    if (run === this.run && this.state === 'progressing' && this.done >= this.sentences.length) await this.finish();
  }

  async finish() {
    const completed = await this.withIo(async () => {
      const handle = this.handle;
      this.handle = null;
      if (!handle) return false;
      await handle.write(wavHeader(this.written, this.sampleRate), 0, HEADER_BYTES, 0);
      await handle.close();
      if (this.state !== 'progressing') {
        fs.rm(this.tempPath, { force: true }, () => {});
        return false;
      }
      await fs.promises.rename(this.tempPath, this.savePath);
      return this.state === 'progressing';
    });
    if (!completed) return;
    this.state = 'completed';
    this.paused = false;
    this.emit('updated', {}, 'progressing');
    this.emit('done', {}, 'completed');
  }

  fail(error, run) {
    if (run !== this.run || this.state !== 'progressing') return;
    this.end('interrupted', error instanceof Error ? error.message : String(error));
  }

  end(state, reason = '') {
    if (this.state !== 'progressing') return;
    this.state = state;
    this.error = reason;
    this.run += 1;
    // Wait for any in-flight file I/O (not speech synthesis) before closing and deleting the temp file.
    this.withIo(async () => {
      const handle = this.handle;
      this.handle = null;
      if (handle) await handle.close().catch(() => {});
    }).then(() => {
      fs.rm(this.tempPath, { force: true }, () => {
        if (state === 'interrupted') this.emit('updated', {}, 'interrupted');
        this.emit('done', {}, state);
      });
    });
  }

  update() {
    this.emit('updated', {}, 'progressing');
  }
}

module.exports = { AudioExport, audioFileName, wavHeader, pcm16, PART_SUFFIX };
