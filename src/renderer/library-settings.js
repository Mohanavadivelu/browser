'use strict';

// ---------- Settings ----------
function fillSelect(select, options, value) {
  select.replaceChildren(...options.map(({ key, label }) => {
    const option = element('option', undefined, label);
    option.value = key;
    return option;
  }));
  select.value = value;
}

function renderSettings(settings) {
  $('homePage').value = settings.homePage;
  fillSelect($('searchEngine'), settings.engines.map((engine) => ({ key: engine.key, label: engine.name })), settings.searchEngine);
  $('restoreTabs').checked = settings.restoreTabs;
  fillSelect($('memorySaverMinutes'), settings.memorySaverChoices.map((minutes) => ({
    key: String(minutes),
    label: minutes === 0 ? 'Never (memory saver off)' : minutes < 60 ? `${minutes} minutes` : `${minutes / 60} hour${minutes === 60 ? '' : 's'}`,
  })), String(settings.memorySaverMinutes));
  $('memoryWarn').checked = settings.memoryWarn;
  fillSelect($('memoryWarnMB'), settings.memoryWarnChoices.map((mb) => ({
    key: String(mb),
    label: mb >= 1000 ? `${(mb / 1000).toLocaleString(undefined, { maximumFractionDigits: 1 })} GB` : `${mb} MB`,
  })), String(settings.memoryWarnMB));
  $('memoryWarnMB').disabled = !settings.memoryWarn;
  $('memoryHover').checked = settings.memoryHover;
  $('memoryVideoSleep').checked = settings.memoryVideoSleep;
  $('historyEnabled').checked = settings.historyEnabled;
  fillSelect($('recordingQuality'), settings.qualities.map((quality) => ({ key: quality.key, label: quality.label })), settings.recordingQuality);
  $('qualityHint').textContent = settings.qualities.find((quality) => quality.key === settings.recordingQuality)?.description ?? '';
  $('recordingFollowTab').checked = settings.recordingFollowTab;
  $('showBookmarksBar').checked = settings.showBookmarksBar;
  $('recordingMicrophone').checked = settings.recordingMicrophone;
  fillSelect($('recordingStopAfter'), settings.stopAfterChoices.map((minutes) => ({
    key: String(minutes),
    label: minutes === 0 ? 'Never' : minutes < 60 || minutes % 60 ? `${minutes} minutes` : `${minutes / 60} hour${minutes === 60 ? '' : 's'}`,
  })), String(settings.recordingStopAfter));
  $('blockTrackers').checked = settings.blockTrackers;
  $('checkForUpdates').checked = settings.checkForUpdates;
  fillSelect($('downloadsAtOnce'), settings.downloadsAtOnceChoices.map((count) => ({ key: String(count), label: String(count) })), String(settings.downloadsAtOnce));
  $('resumeDownloads').checked = settings.resumeDownloads;
  fillSelect($('connectionsPerFile'), settings.connectionsChoices.map((count) => ({ key: String(count), label: count === 1 ? '1 (never split)' : String(count) })), String(settings.connectionsPerFile));
  $('speedLimitNone').checked = settings.speedLimitKBps === 0;
  $('speedLimitOn').checked = settings.speedLimitKBps > 0;
  if (settings.speedLimitKBps > 0) $('speedLimitValue').value = String(Math.round((settings.speedLimitKBps / 1024) * 10) / 10);
  else if (!$('speedLimitValue').value) $('speedLimitValue').value = '5';
  $('markOfTheWeb').checked = settings.markOfTheWeb;
  $('downloadNightOnly').checked = settings.downloadNightOnly;
  $('downloadNightFrom').value = minutesToTime(settings.downloadNightFrom);
  $('downloadNightTo').value = minutesToTime(settings.downloadNightTo);
  showDownloadSettings(settings);
  const sites = $('allowedSites');
  sites.replaceChildren();
  if (settings.blockerAllowedSites.length === 0) sites.append(element('p', 'empty', 'None.'));
  for (const site of settings.blockerAllowedSites) {
    const row = element('div', 'row');
    row.dataset.site = site;
    const main = element('div', 'main');
    main.append(element('div', 'name', site));
    const actions = element('div', 'actions');
    actions.append(button('Block again', async () => renderSettings(await api.blocker.removeSite(site))));
    row.append(main, actions);
    sites.append(row);
  }
  $('folderPath').textContent = settings.recordingFolder;
  renderSpeech(settings);
  $('spellcheck').checked = settings.spellcheck;
  $('darkPages').checked = settings.darkPages;
  $('darkSitesField').hidden = !settings.darkPages;
  const darkSites = $('darkSites');
  darkSites.replaceChildren();
  if (settings.darkPagesLight.length === 0) darkSites.append(element('p', 'empty', 'None.'));
  for (const site of settings.darkPagesLight) {
    const row = element('div', 'row');
    row.dataset.site = site;
    const main = element('div', 'main');
    main.append(element('div', 'name', site));
    const actions = element('div', 'actions');
    actions.append(button('Make dark again', async () => renderSettings(await api.settings.removeDarkSite(site))));
    row.append(main, actions);
    darkSites.append(row);
  }
}

// ---------- Back up and restore ----------
const RESTORE_PARTS = [
  { key: 'bookmarks', label: (n) => `Bookmarks (${plural(n.bookmarks, 'bookmark')}, ${plural(n.folders, 'folder')})`, has: (n) => n.bookmarks + n.folders > 0 },
  { key: 'settings', label: () => 'Settings', has: () => true },
  { key: 'pinnedTabs', label: (n) => `Pinned tabs (${n.pinnedTabs})`, has: (n) => n.pinnedTabs > 0 },
  { key: 'downloads', label: (n) => `Downloads list (${n.downloads})`, has: (n) => n.downloads > 0 },
  { key: 'history', label: (n) => `History (${plural(n.history, 'visit')})`, has: (n) => n.history > 0 },
];
const BACKUP_PROBLEMS = {
  'too-large': 'That file is too large to be a backup.',
  'not-json': 'That file is not a Simple Browser backup.',
  'not-a-backup': 'That file is not a Simple Browser backup.',
  'newer-version': 'That backup was made by a newer version of Simple Browser. Update the browser to restore it.',
  unreadable: 'That file could not be read.',
};

function backupMessage(text, warn = false) {
  const node = $('backupMessage');
  node.textContent = text;
  node.classList.toggle('warn', warn);
  node.hidden = !text;
}

function showRestorePreview(result) {
  const created = result.createdAt ? new Date(result.createdAt).toLocaleString() : 'an unknown date';
  const by = result.appVersion ? ` by version ${result.appVersion}` : '';
  $('restoreSummary').textContent = `${result.file}: made on ${created}${by}. Choose what to restore:`;
  const parts = $('restoreParts');
  parts.replaceChildren();
  for (const part of RESTORE_PARTS) {
    if (!part.has(result.counts)) continue;
    const label = element('label', 'check');
    const box = element('input');
    box.type = 'checkbox';
    box.checked = true;
    box.dataset.part = part.key;
    label.append(box, ` ${part.label(result.counts)}`);
    parts.append(label);
  }
  $('restorePreview').hidden = false;
  $('restoreConfirm').focus();
}

function restoredText(done) {
  const said = [
    done.bookmarks !== undefined && plural(done.bookmarks, 'bookmark'),
    done.settings !== undefined && 'your settings',
    done.pinnedTabs !== undefined && `${plural(done.pinnedTabs, 'pinned tab')} opened`,
    done.downloads !== undefined && `${plural(done.downloads, 'download')} added`,
    done.history !== undefined && `${plural(done.history, 'visit')} added to history`,
  ].filter(Boolean);
  return `Restored ${said.join(', ')}.`;
}

// ---------- Read aloud ----------
let speechSettings = null;
let previewContext = null;
let previewSource = null;
let previewSeq = 0;
const voiceGroups = ['American English', 'British English'];

function speechModelText(model) {
  const size = `${Math.round((model?.total ?? 0) / 1048576)} MB`;
  if (!model) return '';
  if (model.state === 'ready') return `Installed · ${size}`;
  if (model.state === 'downloading') return `Downloading · ${Math.round(model.received / 1048576)} of ${size}`;
  if (model.state === 'error') return `The download stopped: ${model.error}`;
  return `Not downloaded yet · ${size}`;
}

function renderSpeechModel(model) {
  if (!speechSettings) return;
  speechSettings.speechModel = model;
  const line = $('speechModelLine');
  line.replaceChildren(element('span', `engine-badge ${model.state}`, speechModelText(model)));
  const action = (label, onClick, className) => {
    const node = button(label, async (event) => {
      event.preventDefault();
      renderSpeechModel(await onClick());
    }, className);
    line.append(node);
  };
  if (model.state === 'ready') action('Remove', () => api.settings.speechRemove(), 'link danger');
  else if (model.state === 'downloading') action('Cancel', () => api.settings.speechCancel(), 'link');
  else action(model.state === 'error' ? 'Try again' : 'Download', () => api.settings.speechDownload(), 'link');
  $('speechModelProgress').hidden = model.state !== 'downloading';
  $('speechModelBar').style.width = `${model.total ? Math.round((model.received / model.total) * 100) : 0}%`;
  for (const play of document.querySelectorAll('#speechVoices .voice-play')) play.disabled = model.state !== 'ready';
}

async function previewVoice(id, name) {
  const seq = ++previewSeq;
  const note = $('speechPreviewNote');
  note.hidden = false;
  note.textContent = `Preparing ${name}…`;
  let result;
  try {
    result = await api.settings.speechPreview(id);
  } catch {
    if (seq === previewSeq) note.textContent = `${name} could not be played.`;
    return;
  }
  if (seq !== previewSeq) return;
  if (!result?.ok || !result.samples?.length) {
    note.textContent = result?.reason === 'missing' ? 'Download the natural voices first to hear them.' : `${name} could not be played${result?.message ? `: ${result.message}` : '.'}`;
    return;
  }
  previewContext ??= new AudioContext();
  if (previewSource) {
    try { previewSource.stop(); } catch {}
    previewSource = null;
  }
  const buffer = previewContext.createBuffer(1, result.samples.length, result.sampleRate);
  buffer.copyToChannel(result.samples, 0);
  const source = previewContext.createBufferSource();
  source.buffer = buffer;
  source.connect(previewContext.destination);
  previewSource = source;
  source.start();
  note.textContent = `Playing ${name}.`;
  source.onended = () => {
    if (previewSource === source) previewSource = null;
    if (seq === previewSeq) note.hidden = true;
  };
}

function renderSpeech(settings) {
  speechSettings = settings;
  $('speechNatural').checked = settings.speechEngine === 'natural';
  $('speechWindows').checked = settings.speechEngine === 'windows';
  fillSelect($('speechSpeed'), settings.speechSpeeds.map((speed) => ({
    key: String(speed), label: `${Number.isInteger(speed) ? speed.toFixed(1) : speed}×${speed === 1 ? ' (normal)' : ''}`,
  })), String(settings.speechSpeed));
  $('speechHighlight').checked = settings.speechHighlight;
  for (const radio of document.querySelectorAll('input[name="speechHighlightColor"]')) radio.checked = radio.value === settings.speechHighlightColor;
  $('speechFollow').checked = settings.speechFollow;
  $('speechFade').checked = settings.speechFade;
  $('speechBackground').checked = settings.speechBackground;
  const groups = $('speechVoices');
  groups.replaceChildren();
  for (const accent of voiceGroups) {
    groups.append(element('span', 'voice-accent', accent));
    const grid = element('div', 'voice-grid');
    for (const voice of settings.speechVoices.filter((v) => v.accent === accent)) {
      const card = element('div', `voice-card${voice.id === settings.speechVoice ? ' chosen' : ''}`);
      card.dataset.voice = voice.id;
      const play = button('▶', () => previewVoice(voice.id, voice.name), 'voice-play');
      play.setAttribute('aria-label', `Hear ${voice.name}`);
      const pick = button('', () => saveSetting({ speechVoice: voice.id, speechEngine: 'natural' }), 'voice-pick');
      pick.setAttribute('aria-pressed', String(voice.id === settings.speechVoice));
      pick.append(element('span', 'voice-name', voice.name), element('span', 'voice-meta', `${voice.gender} · ${voice.grade}`));
      card.append(play, pick);
      grid.append(card);
    }
    groups.append(grid);
  }
  const words = $('speechWords');
  words.replaceChildren();
  if (!settings.speechPronunciations.length) words.append(element('p', 'empty', 'None yet.'));
  settings.speechPronunciations.forEach((entry, index) => {
    const row = element('div', 'row');
    row.dataset.word = entry.word;
    const main = element('div', 'main');
    main.append(element('div', 'name', `${entry.word}  →  ${entry.say}`));
    const actions = element('div', 'actions');
    actions.append(button('Remove', () => saveSetting({ speechPronunciations: settings.speechPronunciations.filter((_e, i) => i !== index) })));
    row.append(main, actions);
    words.append(row);
  });
  renderSpeechModel(settings.speechModel ?? { state: 'missing', received: 0, total: 0 });
}

function bindSpeech() {
  for (const id of ['speechNatural', 'speechWindows']) {
    $(id).addEventListener('change', () => { if ($(id).checked) saveSetting({ speechEngine: $(id).value }); });
  }
  $('speechSpeed').addEventListener('change', () => saveSetting({ speechSpeed: Number($('speechSpeed').value) }));
  $('speechHighlight').addEventListener('change', () => saveSetting({ speechHighlight: $('speechHighlight').checked }));
  $('speechBackground').addEventListener('change', () => saveSetting({ speechBackground: $('speechBackground').checked }));
  for (const radio of document.querySelectorAll('input[name="speechHighlightColor"]')) {
    radio.addEventListener('change', () => { if (radio.checked) saveSetting({ speechHighlightColor: radio.value }); });
  }
  $('speechFollow').addEventListener('change', () => saveSetting({ speechFollow: $('speechFollow').checked }));
  $('speechFade').addEventListener('change', () => saveSetting({ speechFade: $('speechFade').checked }));
  $('speechWordForm').addEventListener('submit', (event) => {
    event.preventDefault();
    const word = $('speechWord').value.trim();
    const say = $('speechSay').value.trim();
    if (!word || !say || !speechSettings) return;
    const rest = speechSettings.speechPronunciations.filter((entry) => entry.word.toLowerCase() !== word.toLowerCase());
    saveSetting({ speechPronunciations: [...rest, { word, say }] });
    $('speechWord').value = '';
    $('speechSay').value = '';
    $('speechWord').focus();
  });
  api.onSpeechModel((model) => renderSpeechModel(model));
}

function bindBackup() {
  $('backupSave').addEventListener('click', async () => {
    const result = await api.settings.backupSave($('backupHistory').checked);
    if (result.canceled) return;
    if (!result.ok) return backupMessage(`The backup could not be saved: ${result.message}`, true);
    const withHistory = result.history === null ? '' : `, with ${plural(result.history, 'visit')} of history`;
    backupMessage(`Backed up to ${result.path}${withHistory}.`);
  });
  $('backupOpen').addEventListener('click', async () => {
    $('restorePreview').hidden = true;
    backupMessage('');
    const result = await api.settings.backupOpen();
    if (result.canceled) return;
    if (!result.ok) return backupMessage(BACKUP_PROBLEMS[result.reason] ?? 'That file could not be restored.', true);
    showRestorePreview(result);
  });
  $('restoreCancel').addEventListener('click', () => {
    $('restorePreview').hidden = true;
    api.settings.backupCancel();
  });
  $('restoreConfirm').addEventListener('click', async () => {
    const parts = {};
    for (const box of $('restoreParts').querySelectorAll('input[data-part]')) parts[box.dataset.part] = box.checked;
    if (!Object.values(parts).some(Boolean)) return backupMessage('Choose at least one thing to restore.', true);
    const result = await api.settings.backupRestore(parts);
    $('restorePreview').hidden = true;
    if (!result.ok) return backupMessage('Open the backup again to restore it.', true);
    renderSettings(result.settings);
    backupMessage(restoredText(result.done));
  });
}

async function saveSetting(patch) {
  renderSettings(await api.settings.update(patch));
}

function bindSettings() {
  $('homePage').addEventListener('change', () => saveSetting({ homePage: $('homePage').value.trim() }));
  $('searchEngine').addEventListener('change', () => saveSetting({ searchEngine: $('searchEngine').value }));
  $('restoreTabs').addEventListener('change', () => saveSetting({ restoreTabs: $('restoreTabs').checked }));
  $('memorySaverMinutes').addEventListener('change', () => saveSetting({ memorySaverMinutes: Number($('memorySaverMinutes').value) }));
  $('memoryWarn').addEventListener('change', () => saveSetting({ memoryWarn: $('memoryWarn').checked }));
  $('memoryWarnMB').addEventListener('change', () => saveSetting({ memoryWarnMB: Number($('memoryWarnMB').value) }));
  $('memoryHover').addEventListener('change', () => saveSetting({ memoryHover: $('memoryHover').checked }));
  $('memoryVideoSleep').addEventListener('change', () => saveSetting({ memoryVideoSleep: $('memoryVideoSleep').checked }));
  $('historyEnabled').addEventListener('change', () => saveSetting({ historyEnabled: $('historyEnabled').checked }));
  $('blockTrackers').addEventListener('change', () => saveSetting({ blockTrackers: $('blockTrackers').checked }));
  $('checkForUpdates').addEventListener('change', () => saveSetting({ checkForUpdates: $('checkForUpdates').checked }));
  $('downloadsAtOnce').addEventListener('change', () => saveSetting({ downloadsAtOnce: Number($('downloadsAtOnce').value) }));
  $('resumeDownloads').addEventListener('change', () => saveSetting({ resumeDownloads: $('resumeDownloads').checked }));
  $('connectionsPerFile').addEventListener('change', () => saveSetting({ connectionsPerFile: Number($('connectionsPerFile').value) }));
  // The limit is typed in MB/s and kept in KB/s.
  const saveLimit = () => {
    const megabytes = Number($('speedLimitValue').value);
    const kilobytes = Number.isFinite(megabytes) && megabytes > 0 ? Math.min(10 * 1024 * 1024, Math.max(1, Math.round(megabytes * 1024))) : 0;
    saveSetting({ speedLimitKBps: $('speedLimitOn').checked ? kilobytes : 0 });
  };
  $('speedLimitNone').addEventListener('change', saveLimit);
  $('speedLimitOn').addEventListener('change', saveLimit);
  $('speedLimitValue').addEventListener('change', () => {
    $('speedLimitOn').checked = true;
    saveLimit();
  });
  $('markOfTheWeb').addEventListener('change', () => saveSetting({ markOfTheWeb: $('markOfTheWeb').checked }));
  $('downloadNightOnly').addEventListener('change', () => saveSetting({ downloadNightOnly: $('downloadNightOnly').checked }));
  for (const id of ['downloadNightFrom', 'downloadNightTo']) {
    $(id).addEventListener('change', () => {
      const minutes = timeToMinutes($(id).value);
      if (minutes !== null) saveSetting({ [id]: minutes });
    });
  }
  $('updatesCheck').addEventListener('click', async () => {
    $('updatesMessage').textContent = 'Checking…';
    const result = await api.updates.check();
    const messages = {
      'up-to-date': 'You have the latest version.',
      available: `Version ${result.version} is available: download it from the ⋮ menu.`,
      downloading: `Downloading version ${result.version}…`,
      ready: `Version ${result.version} is ready: restart from the ⋮ menu.`,
      error: 'Could not check for updates.',
    };
    $('updatesMessage').textContent = result.mode === 'off' ? 'Updates are not checked when running from source.' : messages[result.status] ?? '';
  });
  $('recordingQuality').addEventListener('change', () => saveSetting({ recordingQuality: $('recordingQuality').value }));
  $('recordingStopAfter').addEventListener('change', () => saveSetting({ recordingStopAfter: Number($('recordingStopAfter').value) }));
  $('recordingMicrophone').addEventListener('change', () => saveSetting({ recordingMicrophone: $('recordingMicrophone').checked }));
  $('showBookmarksBar').addEventListener('change', () => saveSetting({ showBookmarksBar: $('showBookmarksBar').checked }));
  $('recordingFollowTab').addEventListener('change', () => saveSetting({ recordingFollowTab: $('recordingFollowTab').checked }));
  $('folderChange').addEventListener('click', async () => renderSettings(await api.settings.chooseFolder()));
  $('folderOpen').addEventListener('click', () => api.recordings.openFolder());
  $('spellcheck').addEventListener('change', () => saveSetting({ spellcheck: $('spellcheck').checked }));
  $('darkPages').addEventListener('change', () => saveSetting({ darkPages: $('darkPages').checked }));
  bindBackup();
  bindSpeech();
}
