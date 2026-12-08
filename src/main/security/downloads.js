'use strict';

const fs = require('node:fs');
const path = require('node:path');

// File types Windows can run, install, mount or open as a shortcut. Downloads with these
// extensions are refused, whether the name came from the website or from the Save dialog.
const BLOCKED_EXTENSIONS = new Set([
  // Programs and installers
  '.exe', '.com', '.scr', '.pif', '.msi', '.msp', '.mst', '.msu', '.dll', '.ocx', '.sys', '.cpl',
  '.msc', '.jar', '.jnlp', '.ppkg', '.xbap', '.diagpkg',
  '.appx', '.appxbundle', '.msix', '.msixbundle', '.appinstaller', '.application', '.appref-ms',
  '.gadget', '.xll',
  // Scripts and macro-enabled documents
  '.bat', '.cmd', '.ps1', '.ps1xml', '.ps2', '.ps2xml', '.psc1', '.psc2', '.psd1', '.psm1', '.cdxml',
  '.msh', '.msh1', '.msh2', '.mshxml', '.vb', '.vbs', '.vbe',
  '.js', '.jse', '.wsf', '.wsh', '.ws', '.wsc', '.sct', '.hta', '.reg', '.inf', '.ins', '.isp',
  '.docm', '.xlsm', '.pptm', '.dotm', '.xltm', '.potm', '.xlam',
  // Shortcuts and shell files that point at or launch other programs
  '.lnk', '.url', '.website', '.scf', '.shb', '.shs', '.rdp', '.theme', '.themepack', '.deskthemepack',
  '.library-ms', '.search-ms', '.searchconnector-ms', '.settingcontent-ms', '.diagcab',
  // Containers Windows opens without a warning on the files inside
  '.iso', '.img', '.vhd', '.vhdx', '.cab', '.chm',
]);

// Windows drops trailing dots and spaces ("setup.exe. " -> "setup.exe") and splits NTFS
// alternate data streams at ":" ("setup.exe::$DATA" -> "setup.exe").
function isDangerousFile(filename) {
  const base = path.win32.basename(String(filename));
  const name = base.split(':')[0].replace(/[. ]+$/, '');
  return BLOCKED_EXTENSIONS.has(path.win32.extname(name).toLowerCase());
}

const removeFile = (filePath) => fs.rmSync(filePath, { force: true });

// Windows keeps where a file came from in a stream beside it ("the mark of the web"): with it,
// SmartScreen and Office check a downloaded file before it opens. Chromium marks the files it
// downloads; files fetched over several connections are written by the browser itself, so they
// are marked here. No address is written, only that it came from the internet.
const ZONE_STREAM = ':Zone.Identifier';
const INTERNET_ZONE = '[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=about:internet\r\n';

function setInternetMark(filePath, marked, platform = process.platform) {
  if (platform !== 'win32' || !filePath) return false;
  try {
    if (marked) fs.writeFileSync(`${filePath}${ZONE_STREAM}`, INTERNET_ZONE);
    else fs.rmSync(`${filePath}${ZONE_STREAM}`, { force: true });
    return true;
  } catch (error) {
    console.error(`Could not ${marked ? 'mark' : 'unmark'} a download: ${error.message}`);
    return false;
  }
}

// Applies the policy to one download. Returns false if it was refused at once.
// The user can change the name in the Save dialog, so the chosen path is checked again while
// the download runs and once more when it finishes. A blocked item emits 'blocked'.
// A download resumed from an earlier session already has its file, and `presetPath(item)` can
// name one (a retry goes back into its own file); neither gets a dialog, but both are checked.
// `autoSaveDir` and `saveName` skip the dialog and are only used by automated tests.
function guardDownload(item, { onBlocked, onStart, autoSaveDir, saveName, defaultDir, presetPath, remove = removeFile }) {
  const filename = item.getFilename();
  const preset = item.getSavePath() || presetPath?.(item) || '';
  if (isDangerousFile(filename) || (preset && isDangerousFile(preset))) {
    item.cancel();
    onBlocked?.(preset ? path.win32.basename(preset) : filename, item);
    return false;
  }
  if (preset) {
    if (item.getSavePath() !== preset) item.setSavePath(preset);
  } else if (autoSaveDir) {
    item.setSavePath(path.join(autoSaveDir, saveName?.(filename) ?? path.basename(filename)));
  } else {
    item.setSaveDialogOptions({ title: 'Save download', defaultPath: path.join(defaultDir, filename) });
  }

  let blocked = false;
  const block = (savePath) => {
    blocked = true;
    item.emit('blocked');
    onBlocked?.(path.win32.basename(savePath));
  };
  item.on('updated', () => {
    const savePath = item.getSavePath();
    if (blocked || !savePath || !isDangerousFile(savePath)) return;
    block(savePath);
    // Cancelling from inside the item's own event re-enters Chromium's observer list.
    setImmediate(() => { if (!item.getState || item.getState() === 'progressing') item.cancel(); });
  });
  // A small file can finish before any update arrives; delete it if its name is blocked.
  item.once('done', (_event, state) => {
    const savePath = item.getSavePath();
    if (state !== 'completed' || !savePath || !isDangerousFile(savePath)) return;
    if (!blocked) block(savePath);
    try {
      remove(savePath);
    } catch (error) {
      console.error(`Could not remove the blocked download: ${error.message}`);
    }
  });

  onStart?.(item);
  return true;
}

function attachDownloadPolicy(ses, { onBlocked, onStart, autoSaveDir, saveName, presetPath }) {
  const { app } = require('electron');
  ses.on('will-download', (_event, item) => {
    guardDownload(item, { onBlocked, onStart, autoSaveDir, saveName, presetPath, defaultDir: app.getPath('downloads') });
  });
}

module.exports = { BLOCKED_EXTENSIONS, isDangerousFile, guardDownload, attachDownloadPolicy, setInternetMark, INTERNET_ZONE };
