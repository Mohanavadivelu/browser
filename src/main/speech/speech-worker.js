'use strict';

// The natural voices' engine: runs in an Electron utility process of its own (never in a page,
// and apart from the main process, whose work it would otherwise hold up). It turns text into
// phonemes (g2p-en.js) and phonemes into audio with Kokoro-82M on ONNX Runtime's CPU engine.
// The main process sends plain text and a voice name; nothing else comes in.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { G2P } = require('./g2p-en');
const { tokenIds, splitPhonemes } = require('./vocab');
const { applyPronunciations } = require('./speech-text');
const { isVoice } = require('./voices');

const SAMPLE_RATE = 24000;
const STYLE_SIZE = 256;
// Half the processor's threads, at most 8: measured on a 20-thread laptop, all 20 were slowest
// (0.9x real time) and 8 fastest (1.7x), as the efficiency cores hold the rest up.
const THREADS = Math.max(2, Math.min(8, Math.floor(os.cpus().length / 2)));

// Reading aloud never makes the rest of the computer wait.
try {
  os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL);
} catch {
  // Not allowed: the normal priority stays.
}

let modelDir = null;
let session = null;
let sessionPromise = null;
let ort = null;
const g2p = {};
const voices = new Map();

function phonemizer(british) {
  const key = british ? 'gb' : 'us';
  g2p[key] ??= new G2P({ british });
  return g2p[key];
}

async function ensureSession() {
  if (session) return session;
  if (!sessionPromise) {
    ort ??= require('onnxruntime-node');
    sessionPromise = ort.InferenceSession.create(path.join(modelDir, 'model.onnx'), {
      executionProviders: ['cpu'], graphOptimizationLevel: 'all', interOpNumThreads: 1, intraOpNumThreads: THREADS,
    }).then((created) => {
      session = created;
      return created;
    }).catch((error) => {
      sessionPromise = null;
      throw error;
    });
  }
  return sessionPromise;
}

function voice(id) {
  if (!isVoice(id)) throw new Error(`Unknown voice: ${id}`);
  if (!voices.has(id)) {
    const raw = fs.readFileSync(path.join(modelDir, 'voices', `${id}.bin`));
    const pack = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
    if (pack.length < STYLE_SIZE) throw new Error(`Voice file ${id}.bin is incomplete.`);
    voices.set(id, pack);
  }
  return voices.get(id);
}

async function speak({ text, voice: voiceId, speed, pronunciations }) {
  if (!isVoice(voiceId)) throw new Error(`Unknown voice: ${voiceId}`);
  const rate = Number.isFinite(speed) ? Math.max(0.25, Math.min(4, speed)) : 1;
  const british = voiceId.startsWith('b');
  const phonemes = phonemizer(british).phonemize(applyPronunciations(text, pronunciations ?? []));
  const model = await ensureSession();
  const pack = voice(voiceId);
  const maxRow = Math.floor(pack.length / STYLE_SIZE) - 1;
  const parts = [];
  for (const chunk of splitPhonemes(phonemes)) {
    const ids = tokenIds(chunk);
    if (!ids.length) continue;
    const tokens = BigInt64Array.from([0, ...ids, 0].map(BigInt));
    const row = Math.min(ids.length - 1, maxRow);
    const style = pack.slice(row * STYLE_SIZE, (row + 1) * STYLE_SIZE);
    const inputIds = new ort.Tensor('int64', tokens, [1, tokens.length]);
    const styleTensor = new ort.Tensor('float32', style, [1, STYLE_SIZE]);
    const speedTensor = new ort.Tensor('float32', Float32Array.of(rate), [1]);
    let result = null;
    try {
      result = await model.run({ input_ids: inputIds, style: styleTensor, speed: speedTensor });
      const outTensor = result[model.outputNames[0]];
      parts.push(new Float32Array(outTensor.data));
    } finally {
      inputIds.dispose?.();
      styleTensor.dispose?.();
      speedTensor.dispose?.();
      if (result) {
        for (const tensor of Object.values(result)) tensor?.dispose?.();
      }
    }
  }
  const length = parts.reduce((n, part) => n + part.length, 0);
  const samples = new Float32Array(length);
  let at = 0;
  for (const part of parts) {
    samples.set(part, at);
    at += part.length;
  }
  return { samples, phonemes };
}

process.parentPort.on('message', async ({ data }) => {
  const { id, type } = data ?? {};
  try {
    if (type === 'init') {
      modelDir = data.modelDir;
      process.parentPort.postMessage({ id, ok: true });
    } else if (type === 'speak') {
      const { samples, phonemes } = await speak(data);
      process.parentPort.postMessage({ id, ok: true, samples, phonemes, sampleRate: SAMPLE_RATE });
    } else if (type === 'phonemes') {
      process.parentPort.postMessage({ id, ok: true, phonemes: phonemizer(Boolean(data.british)).phonemize(applyPronunciations(data.text, data.pronunciations ?? [])) });
    } else if (type === 'probe') {
      // Whether ONNX Runtime loads here (the packaged check asks this).
      ort ??= require('onnxruntime-node');
      process.parentPort.postMessage({ id, ok: true, runtime: typeof ort.InferenceSession?.create === 'function' });
    } else {
      process.parentPort.postMessage({ id, ok: false, error: `unknown request ${type}` });
    }
  } catch (error) {
    process.parentPort.postMessage({ id, ok: false, error: error instanceof Error ? error.message : String(error) });
  }
});
