// @ts-check
'use strict';

const MAX_CHUNK_BYTES = 32 * 1024 * 1024;

const BOOKMARK_ACTIONS = new Set(['open', 'tab', 'private', 'copy', 'edit', 'delete', 'open-all']);
const CLEAR_RANGES = new Set(['hour', 'day', 'week', 'month', 'all']);
const GROUP_COLORS = new Set(['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan']);
const isGroupId = (value) => typeof value === 'string' && /^g\d{1,9}$/.test(value);
const isTabId = (value) => Number.isInteger(value) && value > 0;
const CLEAR_KINDS = new Set(['history', 'cookies', 'cache', 'downloads']);
const BACKUP_PARTS = new Set(['bookmarks', 'settings', 'pinnedTabs', 'downloads', 'history']);
const isTime = (value) => Number.isSafeInteger(value) && value >= 0;
const SPLIT_SIDES = new Set(['left', 'right']);
const SPEECH_MENUS = new Set(['speed', 'voice', 'sleep']);
const SPEECH_SAVE = new Set(['page', 'here']);
const SPEECH_INTRO = new Set(['download', 'windows', 'hide']);
const SPEECH_READ = new Set(['page', 'selection', 'here']);
const isSeq = (value) => Number.isSafeInteger(value) && value > 0;
const isPlace = (value) => Number.isInteger(value) && value >= 0 && value <= 20000;
const isId = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(value);

const validators = {
  none: (...args) => args.length === 0,
  tabId: (...args) => args.length === 1 && Number.isInteger(args[0]) && args[0] > 0,
  // A history entry or a download, by its number.
  entryId: (...args) => args.length === 1 && Number.isSafeInteger(args[0]) && args[0] > 0,
  // A download, and whether to open it when it finishes.
  entryIdAndBool: (...args) => args.length === 2 && Number.isSafeInteger(args[0]) && args[0] > 0 && typeof args[1] === 'boolean',
  // Pasted links: one long text.
  longText: (...args) => args.length === 1 && typeof args[0] === 'string' && args[0].length <= 200_000,
  // A waiting download, and the one to put it before (0: the end of the queue).
  entryAndTarget: (...args) => args.length === 2 && Number.isSafeInteger(args[0]) && args[0] > 0 && Number.isSafeInteger(args[1]) && args[1] >= 0,
  // A download and a short text (its SHA-256).
  entryIdAndText: (...args) => args.length === 2 && Number.isSafeInteger(args[0]) && args[0] > 0 && typeof args[1] === 'string' && args[1].length <= 200,
  // Links to add: { links: [{ url, filename, total }], saveDir, start, startAt, checksum }.
  addLinks: (...args) => {
    if (args.length !== 1 || args[0] === null || typeof args[0] !== 'object' || Array.isArray(args[0])) return false;
    const request = args[0];
    const keys = ['links', 'saveDir', 'start', 'startAt', 'checksum'];
    if (!Object.keys(request).every((key) => keys.includes(key))) return false;
    const linkOk = (link) => link !== null && typeof link === 'object' && typeof link.url === 'string' && link.url.length <= 2048 &&
      (link.filename === undefined || (typeof link.filename === 'string' && link.filename.length <= 260)) &&
      (link.total === undefined || (Number.isSafeInteger(link.total) && link.total >= 0)) &&
      Object.keys(link).every((key) => ['url', 'filename', 'total'].includes(key));
    return Array.isArray(request.links) && request.links.length > 0 && request.links.length <= 50 && request.links.every(linkOk) &&
      typeof request.saveDir === 'string' && request.saveDir.length > 0 && request.saveDir.length <= 2048 &&
      ['queue', 'now', 'at'].includes(request.start) &&
      (request.startAt === undefined || (Number.isSafeInteger(request.startAt) && request.startAt >= 0)) &&
      (request.checksum === undefined || (typeof request.checksum === 'string' && request.checksum.length <= 200));
  },
  // A tab and on or off (pinning it).
  tabIdAndBool: (...args) => args.length === 2 && isTabId(args[0]) && typeof args[1] === 'boolean',
  // A tab group; a tab and a group; a group and what to change in it.
  groupId: (...args) => args.length === 1 && isGroupId(args[0]),
  tabAndGroup: (...args) => args.length === 2 && isTabId(args[0]) && isGroupId(args[1]),
  groupPatch: (...args) => args.length === 2 && isGroupId(args[0]) && args[1] !== null && typeof args[1] === 'object' &&
    !Array.isArray(args[1]) && Object.keys(args[1]).length > 0 &&
    Object.entries(args[1]).every(([key, value]) => (key === 'name' && typeof value === 'string' && value.length <= 200) ||
      (key === 'color' && GROUP_COLORS.has(value)) || (key === 'collapsed' && typeof value === 'boolean')),
  // A time range for clearing browsing data, and what to clear over it.
  clearRange: (...args) => args.length === 1 && CLEAR_RANGES.has(args[0]),
  clearRequest: (...args) => args.length === 2 && CLEAR_RANGES.has(args[0]) && args[1] !== null && typeof args[1] === 'object' &&
    !Array.isArray(args[1]) && Object.keys(args[1]).length > 0 &&
    Object.entries(args[1]).every(([key, value]) => CLEAR_KINDS.has(key) && typeof value === 'boolean'),
  // A stretch of time (a day on the History page): from, up to.
  timeRange: (...args) => args.length === 2 && isTime(args[0]) && isTime(args[1]) && args[1] > args[0],
  // The parts of a backup to restore.
  backupParts: (...args) => args.length === 1 && args[0] !== null && typeof args[0] === 'object' &&
    !Array.isArray(args[0]) && Object.keys(args[0]).length > 0 &&
    Object.entries(args[0]).every(([key, value]) => BACKUP_PARTS.has(key) && typeof value === 'boolean'),
  // Split tabs: a tab, the tab to show beside it (0: a new tab) and on which side; a side; a side
  // and where its menu opens; the left side's share of the width.
  tabSplit: (...args) => args.length === 3 && isTabId(args[0]) && Number.isInteger(args[1]) && args[1] >= 0 && SPLIT_SIDES.has(args[2]),
  splitSide: (...args) => args.length === 1 && SPLIT_SIDES.has(args[0]),
  splitMenu: (...args) => args.length === 3 && SPLIT_SIDES.has(args[0]) && isPlace(args[1]) && isPlace(args[2]),
  ratio: (...args) => args.length === 1 && typeof args[0] === 'number' && Number.isFinite(args[0]) && args[0] >= 0 && args[0] <= 1,
  // Read aloud: a sentence's number; that and why it failed; which of the player's menus and
  // where; the first-use panel's answer; what to read; a voice's name.
  seq: (...args) => args.length === 1 && isSeq(args[0]),
  seqAndText: (...args) => args.length === 2 && isSeq(args[0]) && typeof args[1] === 'string' && args[1].length <= 300,
  speechMenu: (...args) => args.length === 3 && SPEECH_MENUS.has(args[0]) && isPlace(args[1]) && isPlace(args[2]),
  speechIntro: (...args) => args.length === 1 && SPEECH_INTRO.has(args[0]),
  speechRead: (...args) => args.length === 0 || (args.length === 1 && SPEECH_READ.has(args[0])),
  // Save as audio: the whole page, or from the sentence being read.
  speechSave: (...args) => args.length === 1 && SPEECH_SAVE.has(args[0]),
  voiceId: (...args) => args.length === 1 && typeof args[0] === 'string' && /^[ab][fm]_[a-z]{2,12}$/.test(args[0]),
  // A place in a short list (the videos on a page).
  listIndex: (...args) => args.length === 1 && Number.isInteger(args[0]) && args[0] >= 0 && args[0] < 100,
  text: (...args) => args.length === 1 && typeof args[0] === 'string' && args[0].length <= 2048,
  optionalText: (...args) => args.length === 0 || (args.length === 1 && typeof args[0] === 'string' && args[0].length <= 2048),
  twoTexts: (...args) => args.length === 2 && args.every((value) => typeof value === 'string' && value.length <= 2048),
  bool: (...args) => args.length === 1 && typeof args[0] === 'boolean',
  // What is typed in the address bar, and whether to complete it inline.
  suggestQuery: (...args) => args.length === 2 && typeof args[0] === 'string' && args[0].length <= 2048 &&
    typeof args[1] === 'boolean',
  tabMove: (...args) => args.length === 2 && Number.isInteger(args[0]) && args[0] > 0 &&
    Number.isInteger(args[1]) && args[1] >= 0 && args[1] < 1000,
  textAndIndex: (...args) => args.length === 2 && typeof args[0] === 'string' && args[0].length <= 2048 &&
    Number.isInteger(args[1]) && args[1] >= 0 && args[1] < 10000,
  // A recording's name and a time range in milliseconds (at most a day).
  trimRange: (...args) => args.length === 3 && typeof args[0] === 'string' && args[0].length <= 2048 &&
    Number.isInteger(args[1]) && Number.isInteger(args[2]) && args[1] >= 0 && args[2] > args[1] && args[2] <= 86_400_000,
  // Bookmarks are addressed by id; a patch changes a title and/or a link's address.
  bookmarkPatch: (...args) => args.length === 2 && isId(args[0]) && args[1] !== null && typeof args[1] === 'object' &&
    !Array.isArray(args[1]) && Object.keys(args[1]).every((key) => key === 'title' || key === 'url') &&
    Object.values(args[1]).every((value) => typeof value === 'string' && value.length <= 2048),
  bookmarkMove: (...args) => args.length === 3 && isId(args[0]) && isId(args[1]) &&
    Number.isInteger(args[2]) && args[2] >= 0 && args[2] <= 10000,
  idList: (...args) => args.length === 1 && Array.isArray(args[0]) && args[0].length > 0 && args[0].length <= 5000 && args[0].every(isId),
  // Done in the star's popover: a bookmark's id and { title?, folderId?, newFolder? }.
  starSave: (...args) => args.length === 2 && isId(args[0]) && args[1] !== null && typeof args[1] === 'object' &&
    !Array.isArray(args[1]) && Object.keys(args[1]).every((key) => ['title', 'folderId', 'newFolder'].includes(key)) &&
    (args[1].title === undefined || (typeof args[1].title === 'string' && args[1].title.length <= 2048)) &&
    (args[1].folderId === undefined || isId(args[1].folderId)) &&
    (args[1].newFolder === undefined || (typeof args[1].newFolder === 'string' && args[1].newFolder.length <= 2048)),
  urlList: (...args) => args.length === 1 && Array.isArray(args[0]) && args[0].length <= 5000 &&
    args[0].every((url) => typeof url === 'string' && url.length <= 2048),
  bookmarkId: (...args) => args.length === 1 && isId(args[0]),
  // One of the things the bookmark menus do, to the bookmark or folder with this id.
  bookmarkAction: (...args) => args.length === 2 && isId(args[0]) && BOOKMARK_ACTIONS.has(args[1]),
  pixels: (...args) => args.length === 1 && Number.isInteger(args[0]) && args[0] >= 0 && args[0] <= 4000,
  settingsPatch: (...args) => args.length === 1 && args[0] !== null && typeof args[0] === 'object' &&
    !Array.isArray(args[0]) && Object.keys(args[0]).length <= 20,
  findQuery: (...args) => args.length === 2 && typeof args[0] === 'string' && args[0].length <= 500 &&
    args[1] !== null && typeof args[1] === 'object' &&
    (args[1].forward === undefined || typeof args[1].forward === 'boolean') &&
    (args[1].next === undefined || typeof args[1].next === 'boolean'),
  tabOptions: (...args) => {
    if (args.length > 1) return false;
    if (args.length === 0) return true;
    const options = args[0];
    return options !== null && typeof options === 'object' &&
      (options.private === undefined || typeof options.private === 'boolean');
  },
  chunk: (...args) => {
    if (args.length !== 1) return false;
    const data = args[0];
    const isBinary = data instanceof ArrayBuffer || ArrayBuffer.isView(data);
    return isBinary && data.byteLength > 0 && data.byteLength <= MAX_CHUNK_BYTES;
  },
};

// The browser's own pages, by what they may do. Each channel names the pages allowed to call it.
const ROLES = Object.freeze(['toolbar', 'indicator', 'find', 'library', 'split', 'player']);

// Every IPC handler rejects unknown senders, pages that are not allowed that channel, and
// malformed arguments before running. `senderRole(event)` returns one of ROLES, or null for
// anything that is not one of the browser's own pages.
function createIpc(ipcMain, senderRole) {
  return {
    handle(channel, roles, validate, handler) {
      if (!Array.isArray(roles) || roles.length === 0 || !roles.every((role) => ROLES.includes(role))) {
        throw new Error(`IPC "${channel}" must name the pages allowed to call it`);
      }
      const allowed = new Set(roles);
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, (event, ...args) => {
        const role = senderRole(event);
        if (!role) throw new Error(`Rejected IPC "${channel}" from an untrusted sender`);
        if (!allowed.has(role)) throw new Error(`Rejected IPC "${channel}" from the ${role} page`);
        if (!validate(...args)) throw new Error(`Rejected IPC "${channel}": invalid arguments`);
        return handler(event, ...args);
      });
    },
  };
}

module.exports = { validators, createIpc, ROLES, MAX_CHUNK_BYTES };
