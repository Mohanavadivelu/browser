// @ts-check
'use strict';

// Read aloud: one tab's text, read a sentence at a time. Natural voices (the Kokoro engine) make
// each sentence's audio here, a couple of sentences ahead, and the player view plays it; Windows
// voices are spoken by the player view itself (the Web Speech API), used while the natural
// voices aren't downloaded yet or when chosen in Settings. The sentence being read is marked on
// the page and kept in view; a sleep timer can pause the reading after a while, or at the end of
// a paragraph.
const { EventEmitter } = require('node:events');
const { splitSentences } = require('./speech-text');
const { collectText, highlight, paintHighlight, unpaintHighlight } = require('./page-text');
const { isVoice, DEFAULT_VOICE } = require('./voices');

const AHEAD = 2;
const CHARS_PER_SECOND = 15; // about how fast a voice reads at normal speed, for "time left"
const FADE_MS = 10 * 1000; // the sleep timer's fade, before it pauses
const SLEEP_MINUTES = Object.freeze([5, 10, 15, 30, 45, 60]);
const MAX_SLEEP_MS = 3 * 60 * 60 * 1000;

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
   * @param {(contents: any, block: number, start: number, end: number, options?: object) => any} [options.mark]
   * @param {(contents: any, color: string) => Promise<any>} [options.paint]
   * @param {(contents: any, key: any) => void} [options.unpaint]
   * @param {(text: string, kind?: string) => void} [options.notify]
   * @param {() => number} [options.now]
   */
  constructor({ tabs, settings, engine, player, canUseNatural, collect = collectText, mark = highlight, paint = paintHighlight,
    unpaint = unpaintHighlight, notify = () => {}, now = Date.now }) {
    super();
    this.tabs = tabs;
    this.settings = settings;
    this.engine = engine;
    this.player = player;
    this.canUseNatural = canUseNatural;
    this.collect = collect;
    this.mark = mark;
    this.paint = paint;
    this.unpaint = unpaint;
    this.notify = notify;
    this.now = now;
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
    /** @type {null | { kind: 'time', minutes: number, left: number, since: number | null } | { kind: 'block' }} */
    this.sleep = null;
    /** @type {NodeJS.Timeout | undefined} */
    this.sleepTimer = undefined;
    /** @type {NodeJS.Timeout | undefined} */
    this.fadeTimer = undefined;
    this.fading = false;
    this.sleptByTimer = false;
    this.away = false;
    this.paintKey = null;
    this.markSeq = 0;
    // Seconds of audio the engine makes in a second, as measured while reading (null: not yet).
    /** @type {number | null} */
    this.makeRate = null;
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
    this.clearSleep();
    this.sleptByTimer = false;
    this.away = false;
    this.paintKey = null;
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

  secondsFor(sentences) {
    return Math.round(sentences.reduce((n, s) => n + s.text.length, 0) / (CHARS_PER_SECOND * this.speed));
  }

  state() {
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
      secondsLeft: this.secondsFor(this.sentences.slice(this.index)),
      sleep: this.sleepState(),
      sleptByTimer: this.sleptByTimer,
      away: this.away,
      // Saving as audio needs the natural voices.
      canSave: this.active && this.useNatural(),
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
    const startSeq = (this.startSeq = (this.startSeq || 0) + 1);
    const startUrl = typeof contents.getURL === 'function' ? contents.getURL() : '';
    let text;
    try {
      text = await this.collect(contents, mode);
    } catch {
      text = { title: '', blocks: [], highlightable: false };
    }
    if (startSeq !== this.startSeq || contents.isDestroyed()) return false;
    if (startUrl && typeof contents.getURL === 'function' && contents.getURL() !== startUrl) return false;
    if (this.tabs?.tabs && !this.tabs.tabs.has(tab.id)) return false;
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
    if (this.highlightable) this.paintPage(contents);
    this.playIndex(0);
    return true;
  }

  // The mark's colour on the page (reading mode's article has its own).
  paintPage(contents) {
    const tabId = this.tabId;
    const paintSeq = (this.paintSeq = (this.paintSeq || 0) + 1);
    Promise.resolve().then(() => this.paint(contents, this.settings.data.speechHighlightColor)).then((key) => {
      if (this.tabId === tabId && this.highlightable && paintSeq === this.paintSeq) this.paintKey = key;
      else if (key) this.unpaint(contents, key);
    }).catch(() => {});
  }

  // The highlight's colour changed in Settings: the page's mark takes it now.
  repaint() {
    if (!this.active || !this.highlightable) return;
    const contents = this.tabContents();
    if (!contents) return;
    if (this.paintKey) this.unpaint(contents, this.paintKey);
    this.paintKey = null;
    this.paintPage(contents);
    this.markSentence(this.sentences[this.index]);
  }

  // The audio of sentence `index` (made once, kept for a little while).
  audioFor(index) {
    if (!this.cache.has(index)) {
      const sentence = this.sentences[index];
      const began = this.now();
      const promise = this.engine.speak(sentence.text, {
        voice: this.voice, speed: this.speed, pronunciations: this.settings.data.speechPronunciations,
      });
      promise.then((audio) => {
        const took = (this.now() - began) / 1000;
        if (audio?.samples?.length && audio.sampleRate > 0 && took > 0.05) {
          const rate = audio.samples.length / audio.sampleRate / took;
          this.makeRate = this.makeRate === null ? rate : this.makeRate * 0.7 + rate * 0.3;
        }
      }).catch(() => {});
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
      if (!audio.samples?.length) {
        queueMicrotask(() => this.ended(seq));
        this.changed();
        return;
      }
      this.player('speech:play', { seq, index, kind: 'audio', samples: audio.samples, sampleRate: audio.sampleRate, paused: this.paused });
      for (let ahead = 1; ahead <= AHEAD && index + ahead < this.sentences.length; ahead += 1) this.audioFor(index + ahead);
    } else {
      this.engineInUse = 'windows';
      this.preparing = false;
      this.player('speech:play', { seq, index, kind: 'say', text: sentence.text, rate: this.speed, paused: this.paused });
    }
    this.changed();
  }

  // Marks the sentence on the page and keeps it in view; the bar offers "Back to reading" while
  // the reader has scrolled away from it.
  async markSentence(sentence, { force = false } = {}) {
    const contents = this.tabContents();
    if (!contents) return;
    const seq = ++this.markSeq;
    const result = await this.mark(contents, sentence.block, sentence.start, sentence.end, {
      color: this.settings.data.speechHighlightColor,
      follow: this.settings.data.speechFollow,
      force,
    });
    if (seq !== this.markSeq || !this.active) return;
    const away = result?.away === true;
    if (away !== this.away) {
      this.away = away;
      this.changed();
    }
  }

  // "Back to reading": scrolls to the sentence and follows the reading again.
  follow() {
    if (!this.active || !this.highlightable) return;
    this.markSentence(this.sentences[this.index], { force: true });
  }

  tabContents() {
    const contents = this.tabs.tabs.get(this.tabId)?.view?.webContents;
    return contents && !contents.isDestroyed() ? contents : null;
  }

  // The player finished sentence `seq`: the next one, or the end. A sleep timer set for the end
  // of the paragraph pauses before the next one.
  ended(seq) {
    if (seq !== this.seq || !this.active) return;
    if (this.index + 1 >= this.sentences.length) {
      this.stop('finished');
      return;
    }
    if (this.sleep?.kind === 'block' && this.sentences[this.index + 1].block !== this.sentences[this.index].block) {
      this.sleep = null;
      this.sleptByTimer = true;
      this.paused = true;
      this.player('speech:pause', { seq: this.seq });
    }
    this.playIndex(this.index + 1);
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
    if (!this.paused) this.sleptByTimer = false;
    this.player(this.paused ? 'speech:pause' : 'speech:resume', { seq: this.seq });
    this.syncSleep();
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
    this.startSeq = (this.startSeq || 0) + 1;
    this.paintSeq = (this.paintSeq || 0) + 1;
    if (!this.active) return;
    const contents = this.highlightable ? this.tabContents() : null;
    if (contents) {
      this.markSeq += 1;
      this.mark(contents, -1, 0, 0);
      if (this.paintKey) this.unpaint(contents, this.paintKey);
    }
    this.player('speech:stop', { seq: this.seq });
    this.reset();
    this.emit('stopped', reason);
    this.changed();
  }

  // ---------- The sleep timer ----------
  // `choice`: 0 (off), minutes, 'block' (the end of this paragraph), or { add: minutes }. The
  // time counts down only while reading (pausing holds it); the voice fades out over the last
  // ten seconds (when Settings says so), then the reading pauses.
  setSleep(choice) {
    if (!this.active) return false;
    if (choice && typeof choice === 'object') {
      if (this.sleep?.kind !== 'time' || !SLEEP_MINUTES.includes(choice.add)) return false;
      this.sleep.left = Math.min(MAX_SLEEP_MS, this.sleepLeft() + choice.add * 60 * 1000);
      this.sleep.since = this.sleep.since === null ? null : this.now();
    } else if (choice === 'block') {
      this.clearSleep();
      this.sleep = { kind: 'block' };
    } else if (choice === 0) {
      this.clearSleep();
    } else if (SLEEP_MINUTES.includes(choice)) {
      this.clearSleep();
      this.sleep = { kind: 'time', minutes: choice, left: choice * 60 * 1000, since: null };
    } else {
      return false;
    }
    this.sleptByTimer = false;
    this.syncSleep();
    this.changed();
    return true;
  }

  sleepLeft() {
    if (this.sleep?.kind !== 'time') return 0;
    return Math.max(0, this.sleep.left - (this.sleep.since === null ? 0 : this.now() - this.sleep.since));
  }

  sleepState() {
    if (!this.sleep) return null;
    if (this.sleep.kind === 'block') return { kind: 'block' };
    return { kind: 'time', minutes: this.sleep.minutes, secondsLeft: Math.ceil(this.sleepLeft() / 1000), running: this.sleep.since !== null };
  }

  clearSleep() {
    clearTimeout(this.sleepTimer);
    clearTimeout(this.fadeTimer);
    this.sleepTimer = undefined;
    this.fadeTimer = undefined;
    if (this.fading) {
      this.fading = false;
      this.player('speech:fade', { seconds: 0 });
    }
    this.sleep = null;
  }

  // Starts or holds the countdown as the reading plays or pauses.
  syncSleep() {
    clearTimeout(this.sleepTimer);
    clearTimeout(this.fadeTimer);
    const sleep = this.sleep;
    if (sleep?.kind !== 'time') return;
    const running = this.active && !this.paused;
    if (!running) {
      if (sleep.since !== null) {
        sleep.left = this.sleepLeft();
        sleep.since = null;
      }
      return;
    }
    if (sleep.since === null) sleep.since = this.now();
    const left = this.sleepLeft();
    if (this.fading && left > FADE_MS) {
      this.fading = false;
      this.player('speech:fade', { seconds: 0 });
    }
    const fade = this.settings.data.speechFade !== false;
    if (fade && !this.fading) {
      this.fadeTimer = setTimeout(() => {
        this.fading = true;
        this.player('speech:fade', { seconds: Math.max(0.5, Math.min(FADE_MS, this.sleepLeft()) / 1000) });
      }, Math.max(0, left - FADE_MS));
      this.fadeTimer.unref?.();
    }
    this.sleepTimer = setTimeout(() => this.sleepEnded(), left);
    this.sleepTimer.unref?.();
  }

  sleepEnded() {
    if (!this.active || this.sleep?.kind !== 'time') return;
    if (!this.paused) {
      this.paused = true;
      this.player('speech:pause', { seq: this.seq });
    }
    this.clearSleep(); // paused first: the volume comes back for when reading goes on
    this.sleptByTimer = true;
    this.changed();
  }

  // ---------- Settings ----------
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
    this.naturalFailed = false;
    this.changed();
    return true;
  }

  setSpeed(speed) {
    this.settings.update({ speechSpeed: speed });
    this.cache = new Map();
    this.changed();
  }
}

module.exports = { ReadAloud, CHARS_PER_SECOND, SLEEP_MINUTES, FADE_MS };
