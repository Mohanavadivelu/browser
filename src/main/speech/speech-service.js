// @ts-check
'use strict';

// Starts the speech engine's process when it is first needed, sends it one request at a time,
// and closes it after a while without use (the model takes about 900 MB while loaded).
const path = require('node:path');
const { EventEmitter } = require('node:events');

const IDLE_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 120 * 1000;

class SpeechService extends EventEmitter {
  // `fork(script)` is Electron's utilityProcess.fork in the app.
  constructor({ modelDir, fork, idleMs = IDLE_MS }) {
    super();
    this.modelDir = modelDir;
    this.fork = fork;
    this.idleMs = idleMs;
    this.child = null;
    this.nextId = 1;
    this.pending = new Map();
    // Requests waiting for the engine: reading comes first, saving a page as audio after it.
    /** @type {Array<{ message: object, low: boolean, resolve: (value: any) => void, reject: (error: any) => void }>} */
    this.waiting = [];
    this.busy = false;
    /** @type {NodeJS.Timeout | undefined} */
    this.idleTimer = undefined;
  }

  ensureChild() {
    if (this.child) return this.child;
    const child = this.fork(path.join(__dirname, 'speech-worker.js'));
    this.child = child;
    child.on('message', (message) => {
      const request = this.pending.get(message?.id);
      if (!request) return;
      this.pending.delete(message.id);
      clearTimeout(request.timer);
      if (message.ok) request.resolve(message);
      else request.reject(new Error(message.error ?? 'The speech engine failed.'));
    });
    child.on('exit', () => {
      if (this.child === child) this.child = null;
      for (const [id, request] of this.pending) {
        if (request.child !== child) continue;
        clearTimeout(request.timer);
        request.reject(new Error('The speech engine stopped.'));
        this.pending.delete(id);
      }
    });
    this.send({ type: 'init', modelDir: this.modelDir }).catch(() => {});
    return child;
  }

  send(message) {
    const child = this.ensureChild();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        if (this.child === child) {
          this.child = null;
          child.kill();
        }
        reject(new Error('The speech engine took too long.'));
      }, REQUEST_TIMEOUT_MS);
      timer.unref?.();
      this.pending.set(id, { child, resolve, reject, timer });
      child.postMessage({ ...message, id });
    });
  }

  // One request after another (the engine does one sentence at a time anyway). A `low` one
  // (a page being saved as audio) waits while any other is waiting.
  request(message, { low = false } = {}) {
    clearTimeout(this.idleTimer);
    const run = new Promise((resolve, reject) => {
      this.waiting.push({ message, low, resolve, reject });
    });
    this.next();
    return run;
  }

  next() {
    if (this.busy || !this.waiting.length) return;
    let at = this.waiting.findIndex((request) => !request.low);
    if (at < 0) at = 0;
    const [request] = this.waiting.splice(at, 1);
    this.busy = true;
    let sent;
    try {
      sent = this.send(request.message);
    } catch (error) {
      sent = Promise.reject(error);
    }
    sent.then(request.resolve, request.reject).finally(() => {
      this.busy = false;
      if (this.waiting.length) this.next();
      else this.scheduleIdle();
    });
  }

  scheduleIdle() {
    clearTimeout(this.idleTimer);
    if (this.pending.size || this.waiting.length || this.busy) return;
    this.idleTimer = setTimeout(() => this.release({ dropWaiting: false }), this.idleMs);
    this.idleTimer.unref?.();
  }

  // Audio for a sentence: { samples: Float32Array, sampleRate, phonemes }. `low`: after reading.
  async speak(text, { voice, speed, pronunciations = [], low = false }) {
    const result = await this.request({ type: 'speak', text, voice, speed, pronunciations }, { low });
    return { samples: result.samples, sampleRate: result.sampleRate, phonemes: result.phonemes };
  }

  async phonemes(text, { british = false, pronunciations = [] } = {}) {
    return (await this.request({ type: 'phonemes', text, british, pronunciations })).phonemes;
  }

  async probe() {
    return (await this.request({ type: 'probe' })).runtime === true;
  }

  release({ dropWaiting = true } = {}) {
    clearTimeout(this.idleTimer);
    if (dropWaiting && this.waiting.length) {
      const dropped = this.waiting.splice(0);
      for (const request of dropped) request.reject(new Error('The speech engine stopped.'));
    }
    const child = this.child;
    this.child = null;
    if (child) {
      for (const [id, request] of this.pending) {
        if (request.child !== child) continue;
        clearTimeout(request.timer);
        request.reject(new Error('The speech engine stopped.'));
        this.pending.delete(id);
      }
      child.kill();
    }
  }
}

module.exports = { SpeechService, IDLE_MS };
