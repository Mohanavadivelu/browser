'use strict';

// The read aloud player: its controls, and the sound. Natural voices arrive as audio made by the
// browser's speech engine; Windows voices are spoken here, with the Web Speech API. Each sentence
// has a number (seq): when it ends, the browser is told which one, and sends the next.
const api = window.browserApi;
const $ = (id) => document.getElementById(id);

let state = null;
let stateAt = 0; // when the state came, for the sleep timer's countdown
let context = null;
let gain = null; // the natural voices' volume, which the sleep timer fades
let source = null;
let current = null; // { seq, kind }
let simulated = null; // { seq, timer, left, startedAt } in tests: no sound device is needed
let panelInfo = null;

function audioContext() {
  if (!context) {
    context = new AudioContext();
    gain = context.createGain();
    gain.connect(context.destination);
  }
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

function simulate(seq, seconds, paused) {
  simulated = { seq, left: seconds * 1000 / state.simulate, startedAt: Date.now(), timer: null };
  if (!paused) simulated.timer = setTimeout(() => finished(seq), simulated.left);
}

let wantPaused = false;

async function play(item) {
  halt();
  wantPaused = Boolean(item.paused);
  current = { seq: item.seq, kind: item.kind, utterance: null };
  if (state?.simulate) {
    const seconds = item.kind === 'audio' ? item.samples.length / item.sampleRate : item.text.length / 15;
    simulate(item.seq, seconds, item.paused);
    return;
  }
  if (item.kind === 'audio') {
    if (!item.samples?.length) {
      finished(item.seq);
      return;
    }
    try {
      const ctx = audioContext();
      const buffer = ctx.createBuffer(1, item.samples.length, item.sampleRate);
      buffer.copyToChannel(item.samples, 0);
      const nextSource = ctx.createBufferSource();
      nextSource.buffer = buffer;
      nextSource.connect(gain);
      nextSource.onended = () => finished(item.seq);
      source = nextSource;
      // Paused (by the sleep timer at the end of a paragraph, say): not a sound until resumed.
      if (wantPaused) await ctx.suspend();
      else if (ctx.state === 'suspended') await ctx.resume();
      if (current?.seq !== item.seq) return;
      if (wantPaused && ctx.state === 'running') await ctx.suspend();
      else if (!wantPaused && ctx.state === 'suspended') await ctx.resume();
      if (current?.seq === item.seq && source === nextSource) nextSource.start();
    } catch (error) {
      if (current?.seq === item.seq) api.speech.failed(item.seq, error?.message || 'the audio could not be played');
    }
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
  current.utterance = utterance;
  if (!wantPaused && synth.paused) synth.resume();
  synth.speak(utterance);
  if (wantPaused) synth.pause();
}

function pause() {
  wantPaused = true;
  if (simulated?.timer) {
    clearTimeout(simulated.timer);
    simulated.left -= Date.now() - simulated.startedAt;
    simulated.timer = null;
  }
  if (context && context.state === 'running') context.suspend();
  if (current?.kind === 'say') window.speechSynthesis?.pause();
}

function resume() {
  wantPaused = false;
  if (simulated && !simulated.timer) {
    const { seq } = simulated;
    simulated.startedAt = Date.now();
    simulated.timer = setTimeout(() => finished(seq), Math.max(0, simulated.left));
  }
  if (context && context.state === 'suspended') context.resume();
  if (current?.kind === 'say') window.speechSynthesis?.resume();
}

// The sleep timer's last seconds: the natural voice fades out (seconds 0: back to full). The
// fade follows the sound's own clock, so it holds while reading is paused.
function fade(seconds) {
  if (!gain && !(seconds > 0)) return;
  if (!gain) audioContext();
  const now = context.currentTime;
  gain.gain.cancelScheduledValues(now);
  gain.gain.setValueAtTime(seconds > 0 ? gain.gain.value : 1, now);
  if (seconds > 0) gain.gain.linearRampToValueAtTime(0, now + seconds);
}

// ---------- The controls ----------
const minutes = (seconds) => (seconds < 60 ? `${Math.max(1, seconds)} s left` : `about ${Math.round(seconds / 60)} min left`);
const clock = (seconds) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

function sleepSecondsLeft() {
  const sleep = state?.sleep;
  if (sleep?.kind !== 'time') return 0;
  const passed = sleep.running ? Math.floor((Date.now() - stateAt) / 1000) : 0;
  return Math.max(0, sleep.secondsLeft - passed);
}

function renderSleep() {
  const sleep = state?.sleep;
  const button = $('sleep');
  button.classList.toggle('set', Boolean(sleep));
  if (!sleep) {
    $('sleepText').textContent = '';
    button.setAttribute('aria-label', 'Sleep timer: off. Set');
  } else if (sleep.kind === 'block') {
    $('sleepText').textContent = 'End of paragraph';
    button.setAttribute('aria-label', 'Sleep timer: at the end of this paragraph. Change');
  } else {
    const left = sleepSecondsLeft();
    $('sleepText').textContent = clock(left);
    button.setAttribute('aria-label', `Sleep timer: ${Math.floor(left / 60)} minutes ${left % 60} seconds left. Change`);
  }
}

function render() {
  if (!state?.active) {
    closePanel();
    return;
  }
  $('title').textContent = state.title || (state.source === 'page' ? 'This page' : 'Selected text');
  const where = `Sentence ${state.index + 1} of ${state.count}`;
  let line = state.preparing ? `${where} · preparing the voice…` : `${where} · ${minutes(state.secondsLeft)}`;
  if (state.paused && state.sleptByTimer) line = `Paused by the sleep timer · ${where}`;
  $('where').textContent = line;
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
  $('back').hidden = !state.away;
  $('save').classList.toggle('dim', !state.canSave);
  $('save').title = state.canSave ? 'Save as audio' : 'Saving as audio needs a natural voice — download them in Settings';
  $('save').setAttribute('aria-label', state.canSave ? 'Save as audio' : 'Save as audio (needs a natural voice)');
  renderSleep();
  if (!$('panel').hidden) refreshPanel();
}

// ---------- Save as audio ----------
const megabytes = (bytes) => (bytes < 1024 * 1024 ? 'under 1 MB' : `about ${Math.max(1, Math.round(bytes / (1024 * 1024)))} MB`);
const length = (seconds) => (seconds < 60 ? 'under a minute of audio' : `about ${Math.round(seconds / 60)} min of audio`);

function renderPanel() {
  const info = panelInfo;
  if (!info) return;
  $('panelTitle').textContent = info.title || 'This page';
  $('panelForm').hidden = !info.canSave;
  $('panelUnavailable').hidden = info.canSave;
  $('panelSave').hidden = !info.canSave;
  $('panelCancel').textContent = info.canSave ? 'Cancel' : 'Close';
  $('fromHereText').textContent = `From the sentence being read (${info.index + 1} of ${info.count})`;
  $('fromHere').disabled = info.index === 0;
  if (info.index === 0) $('fromPage').checked = true;
  const chosen = $('fromHere').checked ? info.here : info.page;
  $('factVoice').textContent = `${info.voiceName}, at ${Number.isInteger(info.speed) ? info.speed.toFixed(1) : info.speed}×`;
  $('factLength').textContent = length(chosen.seconds);
  $('factFile').textContent = `WAV, ${megabytes(chosen.bytes)}`;
  const making = chosen.makeSeconds === null ? '' : ` It takes ${chosen.makeSeconds < 60 ? 'under a minute' : `about ${Math.round(chosen.makeSeconds / 60)} min`}.`;
  $('panelNote').textContent = `Made on this computer with the natural voice. Reading carries on while it’s made.${making}`;
}

async function refreshPanel() {
  panelInfo = await api.speech.saveInfo();
  if (!panelInfo) closePanel();
  else renderPanel();
}

async function openPanel() {
  await api.speech.panel(true);
  $('panel').hidden = false;
  await refreshPanel();
  (panelInfo?.canSave ? $('panelSave') : $('panelCancel')).focus();
}

function closePanel() {
  if ($('panel').hidden) return;
  $('panel').hidden = true;
  panelInfo = null;
  api.speech.panel(false);
}

$('save').addEventListener('click', () => ($('panel').hidden ? openPanel() : closePanel()));
$('panelCancel').addEventListener('click', () => closePanel());
$('panelSave').addEventListener('click', async () => {
  const btn = $('panelSave');
  if (btn.disabled) return;
  btn.disabled = true;
  try {
    const result = await api.speech.save($('fromHere').checked ? 'here' : 'page');
    if (result?.ok) {
      $('panel').hidden = true;
      panelInfo = null;
    }
  } finally {
    btn.disabled = false;
  }
});
for (const radio of [$('fromPage'), $('fromHere')]) radio.addEventListener('change', () => renderPanel());
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !$('panel').hidden) closePanel();
});
// A click beside the panel (the empty room above the bar) closes it.
document.addEventListener('pointerdown', (event) => {
  if (!$('panel').hidden && !event.target.closest('.panel') && !event.target.closest('#save')) closePanel();
});

$('toggle').addEventListener('click', () => api.speech.toggle());
$('previous').addEventListener('click', () => api.speech.previous());
$('next').addEventListener('click', () => api.speech.next());
$('stop').addEventListener('click', () => api.speech.stop());
$('back').addEventListener('click', () => api.speech.follow());
for (const which of ['speed', 'voice', 'sleep']) {
  $(which).addEventListener('click', () => {
    const box = $(which).getBoundingClientRect();
    api.speech.menu(which, Math.round(box.left), Math.round(box.top));
  });
}

function setState(next) {
  state = next;
  stateAt = Date.now();
  render();
}

api.onSpeechState((next) => setState(next));
api.onSpeechPlay((item) => play(item));
api.onSpeechPause(() => pause());
api.onSpeechResume(() => resume());
api.onSpeechStop(() => halt());
api.onSpeechFade(({ seconds }) => fade(seconds));
api.speech.state().then((initial) => setState(initial));
// The sleep timer counts down on the bar.
setInterval(() => { if (state?.sleep?.kind === 'time' && state.sleep.running) renderSleep(); }, 1000);
// The voices list fills in a moment after the page loads.
window.speechSynthesis?.getVoices();
