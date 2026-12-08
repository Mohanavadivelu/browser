// @ts-check
'use strict';

// The natural voices' files: Kokoro-82M v1.0 (ONNX, Apache 2.0) and its English voices, from
// Hugging Face at a pinned revision. Each file's size and SHA-256 are pinned too, so only those
// exact files are ever used. A download picks up where it stopped (a .part file), and the
// files are kept in the profile until removed in Settings.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { VOICES } = require('./voices');

const REPO = 'onnx-community/Kokoro-82M-v1.0-ONNX';
const REVISION = '1939ad2a8e416c0acfeecc08a694d14ef25f2231';
const VOICE_BYTES = 510 * 256 * 4;
const VOICE_HASHES = {
  af_alloy: 'c4a6b876047fd7fb472edf4ebd63cfac7c3b958a7cae7c106e8f038ca6308c45', af_aoede: '4a004c33430762e2461eedb2013fad808ef4ab3121f5300f554476caf58d8361',
  af_bella: 'f69d836209b78eb8c66e75e3cda491e26ea838a3674257e9d4e5703cbaf55c8b', af_heart: 'd583ccff3cdca2f7fae535cb998ac07e9fcb90f09737b9a41fa2734ec44a8f0b',
  af_kore: '9be5221b6a941c04b561959b8ff0b06e809444dcc4ab7e75a7b23606f691819e', af_nicole: 'cd2191ab31b914ed7b318416b0e4440fdf392ddad9106a060819aa600a64f59a',
  af_nova: '18778272caa0d0eebaea251c35fd635f038434f9eee5e691d02a174bd328414f', af_sarah: '4409fbc125afabacc615d94db5398d847006a737b0247d6892b7a9a0007a2f0a',
  af_sky: '4435255c9744f3f31659e0d714ab7689bf65d9e77ec1cce060f083912614f0b9', am_adam: '162b035ed91cfc48b6046982184c645f72edcdd1b82843347f605d7bf7b15716',
  am_echo: '3968b92c3c4cd1c4416dbded36c13eaa388a90d5788d02a13e4d781f5f8cf3c3', am_eric: 'e8b5be17edd1e3636901ce7598baafe2dc8dd8ff707a0c23bf9e461add7e2832',
  am_fenrir: 'c27989f741f7ee34d273a39d8a595cc0837d35f5ced9a29b7cc162614616df43', am_liam: '52403be32fd047c6a44517cb0bcd6b134f2a18baa73e70ef41651e0eab921ade',
  am_michael: '1d1f21dd8da39c30705cd4c75d039d265e9bc4a2a93ed09bc9e1b1225eb95ba1', am_puck: 'fcf73c989033e9233e0b98713eca600c8c74dcc1614b37009d5450ff4a2274a0',
  bf_alice: '08afa6ba24da61ea5e8efa139e5aadc938d83f0a6da5a900adaf763ac1da5573', bf_emma: '669fe0647f9dd04fcab92f1439a40eeb4c8b4ab1f82e4996fe3d918ce4a63b73',
  bf_isabella: '3754352c4aaa46d17f27654ab7518d65b62ad6163a0f55a5f4330c2da2c4e94f', bf_lily: '5e0ee32ebe64a467124976b14e69590746f1c4ce41a12b587a50c862edfea335',
  bm_daniel: '6b3194bbceffb746733cbc22c8f593dd44e401a71d53895a2dca891bc595a1e8', bm_fable: 'f889083196807b4adb15e9204252165f503b8d33d3982e681c52443c49d798f1',
  bm_george: 'c4b235a4c1f2cd3b939fed08b899ce9385638b763f7b73a59616c4fc9bd6c9bc', bm_lewis: 'b8f671cef828c30e66fdf0b0756a76bba58f6bb3398cbbf27058642acbcedb97',
};
const PROGRESS_MS = 250;

const hf = (name) => `https://huggingface.co/${REPO}/resolve/${REVISION}/${name}`;

// The files: { name (relative path), url, size, sha256 }.
function kokoroFiles() {
  return [
    { name: 'model.onnx', url: hf('onnx/model.onnx'), size: 325532232, sha256: '8fbea51ea711f2af382e88c833d9e288c6dc82ce5e98421ea61c058ce21a34cb' },
    ...VOICES.map((voice) => ({ name: `voices/${voice.id}.bin`, url: hf(`voices/${voice.id}.bin`), size: VOICE_BYTES, sha256: VOICE_HASHES[voice.id] })),
  ];
}

class DownloadCancelled extends Error {}

class ModelStore extends EventEmitter {
  // `fetch(url, init)` is Electron's net.fetch in the app; tests give their own files.
  constructor({ dir, fetch, files = kokoroFiles() }) {
    super();
    this.dir = dir;
    this.fetch = fetch;
    this.files = files;
    this.total = files.reduce((sum, file) => sum + file.size, 0);
    /** @type {null | { received: number, controller: AbortController, promise: Promise<boolean> | null }} */
    this.download = null;
    /** @type {string | null} */
    this.error = null;
    /** @type {boolean | null} */
    this.readyCache = null;
  }

  pathOf(name) {
    return path.join(this.dir, ...name.split('/'));
  }

  // Complete files (the right size; their hashes were checked when they were downloaded).
  isComplete(file) {
    try {
      return fs.statSync(this.pathOf(file.name)).size === file.size;
    } catch {
      return false;
    }
  }

  get ready() {
    this.readyCache ??= this.files.every((file) => this.isComplete(file));
    return this.readyCache;
  }

  status() {
    const received = this.download ? this.download.received : this.files.filter((f) => this.isComplete(f)).reduce((n, f) => n + f.size, 0);
    return {
      state: this.download ? 'downloading' : this.ready ? 'ready' : this.error ? 'error' : 'missing',
      received,
      total: this.total,
      error: this.error,
    };
  }

  // Downloads what is missing. Resolves when every file is there and checked; a second call
  // while one runs waits for the same download.
  start() {
    if (this.ready) return Promise.resolve(true);
    if (this.download) return this.download.promise;
    this.error = null;
    const controller = new AbortController();
    /** @type {{ received: number, controller: AbortController, promise: Promise<boolean> | null }} */
    const download = { received: 0, controller, promise: null };
    this.download = download;
    download.promise = this.run(download).then(() => {
      this.readyCache = null;
      this.download = null;
      this.emit('change', this.status());
      this.emit('ready');
      return true;
    }, (error) => {
      this.download = null;
      this.readyCache = null;
      this.error = error instanceof DownloadCancelled || controller.signal.aborted ? null : (error?.message ?? String(error));
      this.emit('change', this.status());
      return false;
    });
    this.emit('change', this.status());
    return download.promise;
  }

  cancel() {
    this.download?.controller.abort();
  }

  async run(download) {
    fs.mkdirSync(path.join(this.dir, 'voices'), { recursive: true });
    const done = () => this.files.filter((f) => this.isComplete(f)).reduce((n, f) => n + f.size, 0);
    let lastEmit = 0;
    const progress = (received) => {
      download.received = received;
      const now = Date.now();
      if (now - lastEmit >= PROGRESS_MS) {
        lastEmit = now;
        this.emit('change', this.status());
      }
    };
    for (const file of this.files) {
      if (this.isComplete(file)) continue;
      const before = done();
      await this.fetchFile(file, download.controller.signal, (bytes) => progress(before + bytes));
    }
  }

  // One file, into name.part (going on from what is there), checked, then renamed.
  async fetchFile(file, signal, onBytes) {
    const target = this.pathOf(file.name);
    const part = `${target}.part`;
    let have = 0;
    try {
      have = fs.statSync(part).size;
    } catch {
      have = 0;
    }
    if (have > file.size) {
      fs.rmSync(part, { force: true });
      have = 0;
    }
    if (have < file.size) {
      const headers = { 'User-Agent': 'Simple-Browser' };
      if (have > 0) headers.Range = `bytes=${have}-`;
      const response = await this.fetch(file.url, { headers, signal, cache: 'no-store' });
      if (signal.aborted) throw new DownloadCancelled();
      if (response.status === 416) {
        fs.rmSync(part, { force: true });
        throw new Error('A voice file stopped before the end. Try again to start fresh.');
      }
      if (response.status === 200 && have > 0) {
        // The server sent the whole file again: start over.
        have = 0;
        fs.rmSync(part, { force: true });
      } else if (response.status === 206) {
        if (have === 0) throw new Error('The server returned an unexpected byte range for a voice file.');
        const range = response.headers?.get?.('content-range') ?? '';
        if (range) {
          const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range);
          if (!match || Number(match[1]) !== have || Number(match[3]) !== file.size) {
            throw new Error('The server returned an unexpected byte range for a voice file.');
          }
        }
      } else if (response.status !== 200) {
        throw new Error(`The voice files could not be downloaded (HTTP ${response.status}).`);
      }
      if (!response.body) throw new Error('The voice file download had no body.');
      const handle = await fs.promises.open(part, have > 0 ? 'a' : 'w');
      const reader = response.body.getReader();
      let written = have;
      let oversized = false;
      try {
        for (;;) {
          if (signal.aborted) throw new DownloadCancelled();
          const { done, value } = await reader.read();
          if (done) break;
          written += value.byteLength;
          if (written > file.size) {
            oversized = true;
            throw new Error('A voice file was larger than expected.');
          }
          await handle.write(value);
          onBytes(written);
        }
      } catch (error) {
        if (signal.aborted) throw new DownloadCancelled();
        throw error;
      } finally {
        await reader.cancel().catch(() => {});
        await handle.close().catch(() => {});
        if (oversized) fs.rmSync(part, { force: true });
      }
      if (signal.aborted) throw new DownloadCancelled();
    }
    if (fs.statSync(part).size !== file.size) throw new Error('A voice file stopped before the end. Try again to go on from there.');
    const digest = await sha256(part, signal);
    if (signal.aborted) throw new DownloadCancelled();
    if (digest !== file.sha256) {
      fs.rmSync(part, { force: true });
      throw new Error('A voice file did not match its checksum, so it was not used.');
    }
    fs.renameSync(part, target);
  }

  // Deletes the files (Settings > Read aloud > Remove).
  remove() {
    this.cancel();
    this.download = null;
    try {
      fs.rmSync(this.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch (error) {
      console.error(`Could not remove the speech model folder: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.readyCache = null;
    this.error = null;
    this.emit('change', this.status());
  }
}

function sha256(file, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DownloadCancelled());
      return;
    }
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    const onAbort = () => {
      stream.destroy(new DownloadCancelled());
    };
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    signal?.addEventListener('abort', onAbort, { once: true });
    stream
      .on('data', (chunk) => hash.update(chunk))
      .on('error', (error) => { cleanup(); reject(error); })
      .on('end', () => { cleanup(); resolve(hash.digest('hex')); });
  });
}

module.exports = { ModelStore, kokoroFiles, DownloadCancelled, REVISION, VOICE_BYTES };
