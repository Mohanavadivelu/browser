'use strict';

// Read aloud in the address bar: the button (a speaker; "Reading" while the page is being read,
// where a click pauses and resumes), and the panel shown the first time, which offers to
// download the natural voices while a Windows voice reads.
const SPEAKER = ['M4 9v6h4l5 4V5L8 9z', 'M16 9a4 4 0 0 1 0 6'];
const SPEAKER_ON = [...SPEAKER, 'M18.5 6.5a8 8 0 0 1 0 11'];
let introOpen = false;

function speakerIcon(paths) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of paths) {
    const path = document.createElementNS(SVG, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

const megabytes = (bytes) => `${Math.round(bytes / 1048576)} MB`;

function renderSpeech(tab) {
  const button = $('speak');
  const speech = state.speech ?? {};
  const web = tab?.kind === 'web' && /^https?:/.test(tab.url ?? '');
  button.hidden = !web;
  const here = speech.active && speech.tabId === tab?.id;
  button.classList.toggle('on', Boolean(here));
  button.replaceChildren(speakerIcon(here ? SPEAKER_ON : SPEAKER));
  if (here) button.append(document.createTextNode(speech.paused ? 'Paused' : 'Reading'));
  const label = here ? (speech.paused ? 'Read aloud is paused: resume (Ctrl+Shift+U)' : 'Reading aloud: pause (Ctrl+Shift+U)') : 'Read this page aloud (Ctrl+Shift+U)';
  button.title = label;
  button.setAttribute('aria-label', label);
  renderSpeechIntro();
}

// The first-use panel: what the natural voices are, and their download.
function renderSpeechIntro() {
  const speech = state.speech ?? {};
  const show = Boolean(speech.intro) && !$('speak').hidden;
  if (!show) {
    if (introOpen) closeSpeechIntro();
    return;
  }
  const panel = $('speechPanel');
  const model = speech.model ?? { state: 'missing', received: 0, total: 0 };
  const downloading = model.state === 'downloading';
  $('speechAbout').textContent = 'They run on this computer, so nothing you read is sent anywhere. '
    + `This is a one-time download of ${megabytes(model.total || 0)}.`;
  $('speechProgress').hidden = !downloading;
  if (downloading) {
    const percent = model.total ? Math.round((model.received / model.total) * 100) : 0;
    $('speechBar').style.width = `${percent}%`;
    $('speechBytes').textContent = `${megabytes(model.received)} of ${megabytes(model.total)}`;
    $('speechPercent').textContent = `${percent}%`;
  }
  $('speechError').hidden = model.state !== 'error';
  $('speechError').textContent = model.error ? `${model.error}` : '';
  $('speechNote').textContent = downloading
    ? 'Reading now with a Windows voice. It switches to the natural voice at the next sentence once the download finishes.'
    : 'Reading now with a Windows voice.';
  $('speechDownload').hidden = downloading;
  $('speechDownload').textContent = model.state === 'error' ? 'Try again' : `Download natural voices (${megabytes(model.total || 0)})`;
  $('speechWindows').hidden = downloading;
  $('speechCancel').hidden = !downloading;
  if (!introOpen) {
    introOpen = true;
    panel.hidden = false;
  }
  const anchor = $('speak').getBoundingClientRect();
  panel.style.top = `${Math.round(anchor.bottom + 10)}px`;
  panel.style.left = `${Math.max(8, Math.min(Math.round(anchor.right - panel.offsetWidth), window.innerWidth - panel.offsetWidth - 8))}px`;
  requestOverlay('speech', panel.getBoundingClientRect().bottom + 12 - chromeHeight());
}

function closeSpeechIntro() {
  introOpen = false;
  $('speechPanel').hidden = true;
  requestOverlay('speech', 0);
}

$('speak').addEventListener('click', () => api.speech.read());
$('speechDownload').addEventListener('click', () => api.speech.intro('download'));
$('speechWindows').addEventListener('click', () => api.speech.intro('windows'));
$('speechCancel').addEventListener('click', () => api.speech.cancelDownload());
$('speechHide').addEventListener('click', () => api.speech.intro('hide'));
$('speechPanel').addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  event.preventDefault();
  api.speech.intro('hide');
});
