'use strict';

const api = window.browserApi;
let recording = null;
let tickTimer = null;

function elapsedMs() {
  return recording.baseMs + (recording.runningSince === null ? 0 : Date.now() - recording.runningSince);
}

function render() {
  if (!recording?.active) {
    document.getElementById('time').textContent = '';
    document.getElementById('pause').textContent = 'Pause';
    document.getElementById('pill').classList.remove('paused');
    return;
  }
  const pad = (value) => String(value).padStart(2, '0');
  const clock = (ms) => {
    const seconds = Math.max(0, Math.floor(ms / 1000));
    return `${pad(Math.floor(seconds / 60))}:${pad(seconds % 60)}`;
  };
  const limit = recording.limitMs ? ` / ${clock(recording.limitMs)}` : '';
  document.getElementById('time').textContent = `${recording.paused ? 'PAUSED' : 'REC'} ${clock(elapsedMs())}${limit}`;
  document.getElementById('pause').textContent = recording.paused ? 'Resume' : 'Pause';
  document.getElementById('pill').classList.toggle('paused', recording.paused);
}

function update(state) {
  recording = state?.recording ?? null;
  if (recording?.active && !tickTimer) {
    tickTimer = setInterval(render, 500);
  } else if (!recording?.active && tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
  render();
}

api.onState(update);
document.getElementById('stop').addEventListener('click', () => api.recording.requestStop());
document.getElementById('pause').addEventListener('click', () => api.recording.requestPause());
document.getElementById('mark').addEventListener('click', () => api.recording.mark());
api.getState().then(update);
