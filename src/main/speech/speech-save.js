// @ts-check
'use strict';

// Save as audio, from the read aloud bar: what the panel shows (how long, how big, how long it
// takes to make), and starting the file, which the Downloads list then shows like a download.
const fs = require('node:fs');
const { AudioExport, audioFileName } = require('./audio-export');
const { uniquePath } = require('../download-manager');
const { isAllowedUrl } = require('../security/navigation');
const { voiceById } = require('./voices');

const BYTES_PER_SECOND = 24000 * 2; // the natural voices: 24 kHz, 16-bit, one channel

/**
 * @param {object} options
 * @param {any} options.readAloud
 * @param {any} options.engine
 * @param {any} options.downloads
 * @param {any} options.tabs
 * @param {any} options.settings
 * @param {() => string} options.folder where downloads are saved
 * @param {(text: string, kind?: string) => void} options.notify
 */
function createSpeechSave({ readAloud, engine, downloads, tabs, settings, folder, notify }) {
  const sentencesFrom = (from) => (from === 'here' ? readAloud.sentences.slice(readAloud.index) : readAloud.sentences);

  const estimate = (sentences) => {
    const seconds = readAloud.secondsFor(sentences);
    return {
      seconds,
      bytes: seconds * BYTES_PER_SECOND,
      // How long making it takes, once the engine's speed on this computer is known.
      makeSeconds: readAloud.makeRate ? Math.round(seconds / readAloud.makeRate) : null,
    };
  };

  function info() {
    if (!readAloud.active) return null;
    const state = readAloud.state();
    return {
      title: readAloud.title,
      canSave: state.canSave,
      index: readAloud.index,
      count: readAloud.sentences.length,
      voiceName: voiceById(readAloud.voice)?.name ?? '',
      speed: readAloud.speed,
      page: estimate(sentencesFrom('page')),
      here: estimate(sentencesFrom('here')),
    };
  }

  function save(from) {
    if (!readAloud.active || !readAloud.state().canSave) return { ok: false };
    const tab = tabs.tabs.get(readAloud.tabId);
    const sentences = sentencesFrom(from);
    if (!sentences.length) return { ok: false };
    const dir = folder();
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      notify('The audio can’t be saved: the Downloads folder can’t be opened.', 'warning');
      return { ok: false };
    }
    const taken = new Set(downloads.list().map((/** @type {any} */ entry) => String(entry.path || '').toLowerCase()).filter(Boolean));
    const savePath = uniquePath(dir, audioFileName(readAloud.title), taken);
    const url = tab?.view?.webContents && !tab.view.webContents.isDestroyed() ? tab.view.webContents.getURL() : '';
    const job = new AudioExport({
      engine,
      sentences,
      voice: readAloud.voice,
      voiceName: voiceById(readAloud.voice)?.name ?? '',
      speed: readAloud.speed,
      pronunciations: settings.data.speechPronunciations,
      savePath,
      url: isAllowedUrl(url) ? url : '',
    });
    job.once('done', (_event, state) => {
      if (state === 'interrupted') notify(`The audio wasn’t saved: ${job.error || 'the voice stopped'}.`, 'warning');
    });
    downloads.addMade(job, { isPrivate: tab?.isPrivate === true, kind: 'audio' });
    notify(`Saving “${job.getFilename()}” to Downloads…`);
    return { ok: true, filename: job.getFilename() };
  }

  return { info, save };
}

module.exports = { createSpeechSave, BYTES_PER_SECOND };
