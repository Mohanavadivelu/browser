// @ts-check
'use strict';

// Read aloud: one tab's text, read a sentence at a time. Natural voices (the Kokoro engine) make
// each sentence's audio here, a couple of sentences ahead, and the player view plays it; Windows
// voices are spoken by the player view itself (the Web Speech API), used while the natural
// voices aren't downloaded yet or when chosen in Settings. In reading mode the sentence being
// read is marked on the page.
const { EventEmitter } = require('node:events');
const { splitSentences } = require('./speech-text');
const { collectText, highlight } = require('./page-text');
const { isVoice, DEFAULT_VOICE } = require('./voices');

const AHEAD = 2;
const CHARS_PER_SECOND = 15; // about how fast a voice reads at normal speed, for "time left"

class ReadAloud extends EventEmitter {
  // `engine.speak(text, options)` makes a sentence's audio; `player(channel, payload)` sends to
  // the player view; `canUseNatural()` says whether the natural voices are there and chosen.
  /**
   * @param {object} options
   * @param {any} options.tabs
   * @param {any} options.settings
   * @param {{ speak: (text: string, options: object) => Promise<{ samples: Float32Array, sampleRate: number }> }} options.engine
   * @param {(channel: string, payload: object) => void} options.player
   * @param {() => boolean} options.canUseNatural
   * @param {(contents: any, mode: string) => Promise<{ title: string, blocks: string[], highlightable: boolean }>} [options.collect]
   * @param {(contents: any, block: number, start: number, end: number) => any} [options.mark]
   * @param {(text: string, kind?: string) => void} [options.notify]
   */
  constructor({ tabs, settings, engine, player, canUseNatural, collect = collectText, mark = highlight, notify = () => {} }) {
    super();
    this.tabs = tabs;
    this.settings = settings;
    this.engine = engine;
    this.player = player;
    this.canUseNatural = canUseNatural;
    this.collect = collect;
    this.mark = mark;
    this.notify = notify;
    /** @type {number | null} */
    this.tabId = null;
    this.title = '';
    /** @type {Array<{ block: number, start: number, end: number, text: string }>} */
    this.sentences = [];
    this.index = 0;
    this.seq = 0;
    this.paused = false;
    this.preparing = false;
    this.highlightable = false;
    this.source = 'page';
    /** @type {string | null} */
    this.engineInUse = null;
    /** @type {Map<number, Promise<{ samples: Float32Array, sampleRate: number }>>} */
    this.cache = new Map();
    this.naturalFailed = false;
    this.reset();
  }

  reset() {
    this.tabId = null;
    this.title = '';
    this.sentences = [];
    this.index = 0;
    this.seq = 0;
    this.paused = false;
    this.preparing = false;
    this.highlightable = false;
    this.source = 'page';
    this.engineInUse = null;
    this.cache = new Map(); // index -> Promise of { samples, sampleRate }
    this.naturalFailed = false;
  }

  get active() {
    return this.tabId !== null;
  }

  get voice() {
    const id = this.settings.data.speechVoice;
    return isVoice(id) ? id : DEFAULT_VOICE;
  }

  get speed() {
    return this.settings.data.speechSpeed;
  }

  state() {
    const left = this.sentences.slice(this.index).reduce((n, s) => n + s.text.length, 0);
    return {
      active: this.active,
      tabId: this.tabId,
      title: this.title,
      source: this.source,
      index: this.index,
      count: this.sentences.length,
      paused: this.paused,
      preparing: this.preparing,
      engine: this.engineInUse ?? (this.useNatural() ? 'natural' : 'windows'),
      voice: this.voice,
      speed: this.speed,
      secondsLeft: Math.round(left / (CHARS_PER_SECOND * this.speed)),
    };
  }

  changed() {
    this.emit('change', this.state());
  }

  useNatural() {
    return !this.naturalFailed && this.canUseNatural();
  }

  // Starts reading the tab: its article ('page'), the selection, or from the selection on.
  async start(tab, mode = 'page') {
    const contents = tab?.view?.webContents;
    if (!contents || contents.isDestroyed() || tab.kind !== 'web') return false;
    this.stop('restart');
    let text;
    try {
      text = await this.collect(contents, mode);
    } catch {
      text = { title: '', blocks: [], highlightable: false };
    }
    const sentences = splitSentences(text.blocks);
    if (!sentences.length) {
      this.notify(mode === 'page' ? 'There is nothing to read on this page.' : 'Select some text to read it aloud.');
      return false;
    }
    this.reset();
    this.tabId = tab.id;
    this.title = text.title || tab.title || '';
    this.sentences = sentences;
    this.highlightable = text.highlightable && this.settings.data.speechHighlight;
    this.source = mode;
    this.playIndex(0);
    return true;
  }

  // The audio of sentence `index` (made once, kept for a little while).
  audioFor(index) {
    if (!this.cache.has(index)) {
      const sentence = this.sentences[index];
      const promise = this.engine.speak(sentence.text, {
        voice: this.voice, speed: this.speed, pronunciations: this.settings.data.speechPronunciations,
      });
      promise.catch(() => {});
      this.cache.set(index, promise);
    }
    return this.cache.get(index);
  }

  forgetFarAudio() {
    for (const index of this.cache.keys()) {
      if (index < this.index - 1 || index > this.index + AHEAD) this.cache.delete(index);
    }
  }

  async playIndex(index) {
    if (!this.active || index < 0 || index >= this.sentences.length) return;
    const seq = ++this.seq;
    this.index = index;
    this.forgetFarAudio();
    const sentence = this.sentences[index];
    if (this.highlightable) this.markSentence(sentence);
    if (this.useNatural()) {
      this.engineInUse = 'natural';
      this.preparing = !this.cache.has(index);
      this.changed();
      let audio;
      try {
        audio = await this.audioFor(index);
      } catch (error) {
        if (seq !== this.seq) return;
        // The engine failed: Windows voices take over for the rest of this reading.
        this.naturalFailed = true;
        this.notify(`The natural voice stopped (${error instanceof Error ? error.message : error}); reading on with a Windows voice.`, 'warning');
        this.playIndex(index);
        return;
      }
      if (seq !== this.seq || !this.active || !audio) return;
      this.preparing = false;
      this.player('speech:play', { seq, index, kind: 'audio', samples: audio.samples, sampleRate: audio.sampleRate, paused: this.paused });
      for (let ahead = 1; ahead <= AHEAD && index + ahead < this.sentences.length; ahead += 1) this.audioFor(index + ahead);
    } else {
      this.engineInUse = 'windows';
      this.preparing = false;
      this.player('speech:play', { seq, index, kind: 'say', text: sentence.text, rate: this.speed, paused: this.paused });
    }
    this.changed();
  }

  markSentence(sentence) {
    const contents = this.tabContents();
    if (contents) this.mark(contents, sentence.block, sentence.start, sentence.end);
  }

  tabContents() {
    const contents = this.tabs.tabs.get(this.tabId)?.view?.webContents;
    return contents && !contents.isDestroyed() ? contents : null;
  }

  // The player finished sentence `seq`: the next one, or the end.
  ended(seq) {
    if (seq !== this.seq || !this.active) return;
    if (this.index + 1 < this.sentences.length) this.playIndex(this.index + 1);
    else this.stop('finished');
  }

  // The player couldn't say a sentence (no Windows voice, say).
  failed(seq, message) {
    if (seq !== this.seq || !this.active) return;
    this.notify(`Read aloud stopped: ${message || 'the voice could not be played.'}`, 'warning');
    this.stop('failed');
  }

  toggle() {
    if (!this.active) return;
    this.paused = !this.paused;
    this.player(this.paused ? 'speech:pause' : 'speech:resume', { seq: this.seq });
    this.changed();
  }

  pause() {
    if (this.active && !this.paused) this.toggle();
  }

  next() {
    if (this.active && this.index + 1 < this.sentences.length) this.playIndex(this.index + 1);
  }

  previous() {
    if (this.active) this.playIndex(Math.max(0, this.index - 1));
  }

  stop(reason = 'stopped') {
    if (!this.active) return;
    const contents = this.highlightable ? this.tabContents() : null;
    if (contents) this.mark(contents, -1, 0, 0);
    this.player('speech:stop', { seq: this.seq });
    this.reset();
    this.emit('stopped', reason);
    this.changed();
  }

  // Settings changed (voice, speed, engine, pronunciations): from the next sentence.
  settingsChanged() {
    this.cache = new Map();
    this.naturalFailed = false;
    this.changed();
  }

  // Voice and speed apply from the next sentence; the audio made ahead is made again.
  setVoice(id) {
    if (!isVoice(id)) return false;
    this.settings.update({ speechVoice: id });
    this.cache = new Map();
    this.changed();
    return true;
  }

  setSpeed(speed) {
    this.settings.update({ speechSpeed: speed });
    this.cache = new Map();
    this.changed();
  }
}

module.exports = { ReadAloud, CHARS_PER_SECOND };
