'use strict';

// The read aloud player: its controls, and the sound. Natural voices arrive as audio made by the
// browser's speech engine; Windows voices are spoken here, with the Web Speech API. Each sentence
// has a number (seq): when it ends, the browser is told which one, and sends the next.
const api = window.browserApi;
const $ = (id) => document.getElementById(id);

let state = null;
let context = null;
let source = null;
let current = null; // { seq, kind }
let simulated = null; // { seq, timer, left, startedAt } in tests: no sound device is needed

function audioContext() {
  context ??= new AudioContext();
  return context;
}

function halt() {
  if (source) {
    source.onended = null;
    try { source.stop(); } catch { /* already stopped */ }
    source = null;
  }
  if (window.speechSynthesis?.speaking || window.speechSynthesis?.pending) window.speechSynthesis.cancel();
  if (simulated) clearTimeout(simulated.timer);
  simulated = null;
  current = null;
}

function finished(seq) {
  if (current?.seq !== seq) return;
  current = null;
  api.speech.ended(seq);
}

// A Windows voice for English: the first one for the system's own English, else any English.
function windowsVoice() {
  const voices = window.speechSynthesis?.getVoices() ?? [];
  return voices.find((v) => /^en[-_]US/i.test(v.lang) && v.localService) ?? voices.find((v) => /^en/i.test(v.lang)) ?? null;
}

function simulate(seq, seconds) {
  simulated = { seq, left: seconds * 1000 / state.simulate, startedAt: Date.now(), timer: null };
  if (!state.paused) simulated.timer = setTimeout(() => finished(seq), simulated.left);
}

async function play(item) {
  halt();
  current = { seq: item.seq, kind: item.kind };
  if (state?.simulate) {
    const seconds = item.kind === 'audio' ? item.samples.length / item.sampleRate : item.text.length / 15;
    simulate(item.seq, seconds);
    return;
  }
  if (item.kind === 'audio') {
    const ctx = audioContext();
    const buffer = ctx.createBuffer(1, item.samples.length, item.sampleRate);
    buffer.copyToChannel(item.samples, 0);
    source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    source.onended = () => finished(item.seq);
    source.start();
    if (item.paused) await ctx.suspend();
    else if (ctx.state === 'suspended') await ctx.resume();
    return;
  }
  const synth = window.speechSynthesis;
  if (!synth) {
    api.speech.failed(item.seq, 'this computer has no Windows voices');
    return;
  }
  const utterance = new SpeechSynthesisUtterance(item.text);
  const voice = windowsVoice();
  if (voice) utterance.voice = voice;
  utterance.lang = voice?.lang ?? 'en-US';
  utterance.rate = item.rate;
  utterance.onend = () => finished(item.seq);
  utterance.onerror = (event) => {
    if (current?.seq === item.seq && event.error !== 'interrupted' && event.error !== 'canceled') api.speech.failed(item.seq, `the Windows voice failed (${event.error})`);
  };
  synth.speak(utterance);
  if (item.paused) synth.pause();
}

function pause() {
  if (simulated?.timer) {
    clearTimeout(simulated.timer);
    simulated.left -= Date.now() - simulated.startedAt;
    simulated.timer = null;
  }
  if (context && context.state === 'running') context.suspend();
  window.speechSynthesis?.pause();
}

function resume() {
  if (simulated && !simulated.timer) {
    const { seq } = simulated;
    simulated.startedAt = Date.now();
    simulated.timer = setTimeout(() => finished(seq), Math.max(0, simulated.left));
  }
  if (context && context.state === 'suspended') context.resume();
  window.speechSynthesis?.resume();
}

// ---------- The controls ----------
const minutes = (seconds) => (seconds < 60 ? `${Math.max(1, seconds)} s left` : `about ${Math.round(seconds / 60)} min left`);

function render() {
  if (!state?.active) return;
  $('title').textContent = state.title || (state.source === 'page' ? 'This page' : 'Selected text');
  const where = `Sentence ${state.index + 1} of ${state.count}`;
  $('where').textContent = state.preparing ? `${where} · preparing the voice…` : `${where} · ${minutes(state.secondsLeft)}`;
  $('done').style.width = `${state.count ? Math.round((state.index / state.count) * 100) : 0}%`;
  $('previous').disabled = state.index === 0;
  $('next').disabled = state.index + 1 >= state.count;
  $('pauseIcon').hidden = state.paused;
  $('playIcon').hidden = !state.paused;
  $('toggle').setAttribute('aria-label', state.paused ? 'Resume' : 'Pause');
  $('toggle').title = `${state.paused ? 'Resume' : 'Pause'} (Ctrl+Shift+U)`;
  $('speed').textContent = `${Number.isInteger(state.speed) ? state.speed.toFixed(1) : String(state.speed)}×`;
  $('speed').setAttribute('aria-label', `Speed: ${state.speed} times. Change`);
  const windows = state.engine === 'windows';
  $('voice').classList.toggle('windows', windows);
  $('voiceBadge').textContent = windows ? 'W' : (state.voiceName || 'H')[0];
  $('voiceName').textContent = windows ? 'Windows voice' : state.voiceName;
  $('voice').setAttribute('aria-label', windows ? 'Voice: a Windows voice. Change' : `Voice: ${state.voiceName}. Change`);
}

$('toggle').addEventListener('click', () => api.speech.toggle());
$('previous').addEventListener('click', () => api.speech.previous());
$('next').addEventListener('click', () => api.speech.next());
$('stop').addEventListener('click', () => api.speech.stop());
for (const which of ['speed', 'voice']) {
  $(which).addEventListener('click', () => {
    const box = $(which).getBoundingClientRect();
    api.speech.menu(which, Math.round(box.left), Math.round(box.top));
  });
}

api.onSpeechState((next) => {
  state = next;
  render();
});
api.onSpeechPlay((item) => play(item));
api.onSpeechPause(() => pause());
api.onSpeechResume(() => resume());
api.onSpeechStop(() => halt());
api.speech.state().then((initial) => {
  state = initial;
  render();
});
// The voices list fills in a moment after the page loads.
window.speechSynthesis?.getVoices();
