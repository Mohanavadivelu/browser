# Changelog

## Unreleased

Security hardening and reliability fixes from a full feature-by-feature code review.

### Security

- **Backups and download paths**: stripped local paths, resume metadata, and `openWhenDone` from exported/imported backup downloads so restoring an external backup cannot touch local files; rejected Windows UNC (`\\`, `//`), device (`\\?\`), and NTFS alternate data stream (`:`) paths in `DownloadManager`; distinguished malformed backups from newer backup versions.
- **Internal pages (`app://`), subframes, and pop-ups**: added `X-Frame-Options: DENY`, `Content-Security-Policy: frame-ancestors 'none'`, `Cross-Origin-Resource-Policy: same-origin`, and cross-site request rejection on `app://`; blocked disallowed URL schemes in subframes (`will-frame-navigate`); added pop-up rate limiting and background-tab handling; tightened internal HTML CSPs with `base-uri 'none'` and `form-action 'none'`.
- **Download safety**: expanded blocked executable, script, macro-enabled Office, shortcut, and container extensions; stripped NTFS ADS suffixes (`:`) before extension checks; deferred auto-open (`openWhenDone`) until optional SHA-256 verification and Windows Mark of the Web both succeed; prevented private downloads from adopting regular download expectations.
- **Address-bar autocomplete**: prevented explicitly typed `https://` prefixes from downgrading to `http://` in inline completion and fixed IME composition handling.
- **Recordings and media server (`sb-media://`)**: rejected symlinks and Windows reserved device names (including dotted forms like `CON.webm`) and BiDi control characters in recording/screenshot/audio filenames; hardened `serveMedia()` with `nosniff`, scheme checks, and `GET`/`HEAD` enforcement; capped full-page screenshot width and total pixels with per-tab capture serialization.
- **Favicons**: validated manual redirects (blocking `https:` → `http:` downgrades and non-HTTP schemes), omitted cross-origin credentials, enforced size caps on bodyless responses, validated safe SVG payloads, respected content-blocker rules, and aborted stale fetches on navigation, sleep, or close so old icons cannot poison `bookmark-icons.json`.
- **Private tabs and privacy data**: kept private-tab ad-blocker and dark-page overrides in memory per tab instead of persisting them to `settings.json`; excluded `newTabHidden` from backups when history is omitted, cleared it on history/all-data clear, and ignored tile hides from private tabs; enforced `hostOnly` cookie matching in site-data clears so clearing a subdomain leaves parent host-only cookies untouched; included visited history origins in time-range clears and preserved partial download files.
- **Reading mode**: replaced the HTML denylist sanitizer with a strict tag, attribute, and URL allowlist; switched overlay and print styles to constructable `CSSStyleSheet`s so strict page CSPs cannot break reading mode.
- **Content blocker & user agent**: fixed unknown-origin `$third-party` matching, added streaming size caps, timeouts, HTML/empty list rejection, and atomic cache writes for EasyList updates; stripped both `Simple Browser/...` and `simple-browser/...` from user agents including `app.userAgentFallback`.

### Fixed

- **Tabs, groups, split view, and tab search**: preserved crashed tab URLs across reload, close/reopen, pinned tabs, and session snapshots; kept split pairs and tab groups contiguous across `reopenClosed`, `move`, `newGroup`, `removeFromGroup`, `split(..., 'left')`, and `closeGroup` (without waking sleeping tabs); marked both sides of a split inactive on tab switch; narrowed `renderTabs()` memoization keys to rendered fields and fixed split drop targeting; fixed split drag blur/narrow resets, group swatch focus loss, and tab-search pinned-tab protection and scroll stability.
- **Memory saver, memory monitor, and Memory UI**: passed recording and Read Aloud busy checks to both `MemorySaver` and `MemoryMonitor`; stopped Read Aloud and cleared permission logs on tab sleep/close; routed tab-strip Sleep through `MemoryMonitor`; fixed shared-PID `freedKB` accounting, post-`await` destroyed-tab guards, fullscreen deferral, and split-partner heavy checks; eliminated duplicate 2-second polling timers in Library › Memory and fixed `1024 MB` formatting, muted display, and notice clearing on navigation.
- **Fullscreen and idle cursor hiding**: reset `htmlFullscreen` and split-drag state cleanly on fullscreen exit, crash, view removal, split change, and narrow layout; replaced main-world cursor injection in `FullscreenIdle` with user-origin `insertCSS` across active tabs, split partners, and overlays, with proper disposal on window close.
- **Recording and WebM parser/editor**: snapshotted microphone and quality consent before capture and bounded re-authorization retries; fixed startup cancel, stream/`AudioContext` error cleanup, `win.on('close')` double-teardown, and idle REC indicator timer cleanup; prevented malformed WebM `Timecode`/`CueTime`/oversized VINT hangs, OOM, and cluster-split crashes; validated `CodecPrivate` and `TimecodeScale` compatibility on join; fixed trim/player metadata and `<video>` cleanup in Library › Recordings.
- **Read aloud**: eliminated quadratic ReDoS in `sentenceEnds()`, fixed single-pass pronunciations, G2P word-span offsets, 22+ digit currency `BigInt` handling, 1-digit cents, zero-sample sentence stalls, and player pause/start races; replaced `ModelStore` streams with direct file handles, validated `Content-Range`/`416`, hardened `SpeechService` worker lifecycle and ONNX tensor disposal, and serialized `AudioExport` I/O with a 4 GB WAV cap.
- **Downloads**: fixed `pause()`/`pauseAll()` for queued/starting links, retry/restore start timeouts and `saveDir` preservation, blocked-entry transitions, private partial cleanup on shutdown, `maxActive` enforcement in `resumeSaved()`/`resumeAll()`, contiguous `sanitizeParts()`, and `move(id, id)`; hardened `SegmentedDownload` `If-Range`/redirect/timeout/file-handle races and `RateLimiter` clock clamping; fixed `link-check` RFC 5987 parsing and `bytes 0-0/*`; prevented user pause/cancel from triggering `WhenDone` shutdown (using full `System32` paths); added navigation generation guards and extension filtering in `VideoFinder`; fixed queued icon placement, unknown-size rebuilds, and Add links double-submit.
- **Bookmarks, history, settings, zoom, dark pages, updates, shortcuts, find, and menus**: guarded concurrent bookmark deletes, capped HTML import depth, and fixed `depthOf()` and long-URL icon fetches; deduplicated intra-backup history imports and fixed day grouping; protected `ZoomController` and `sanitizeZoom()` against prototype host keys (`constructor`/`__proto__`), backed up corrupt `settings.json`, and unified post-settings/restore side effects; fixed `<picture><img>` and `<simple-browser-reader>` dark-page inversion and CSS Color 4 detection; added timeouts, duplicate-error suppression, and recording-aware install checks in `UpdateService`; fixed Windows AltGr shortcuts, recording-only `Ctrl+Shift+P`/`M`, find-in-page tab tracking, context-menu `&`/newline escaping, `DarkMenu` async races, and `requestOverlay()` `NaN` guards.

### Documentation

- Updated [SECURITY.md](SECURITY.md) to reflect all six `simple-browser://` pages, `crashed.html`, `app://` framing headers, subframe/pop-up guards, optional recording narration, download auto-open verification, `session-setup.js` user-agent stripping, and user-origin `insertCSS` cursor hiding.

## 0.19.0

See what uses memory, free it, and be told when one tab uses a lot.

### New

- **Library › Memory** (⋮ › Memory, or Shift+Esc): how much memory the browser uses, split into tabs, graphics and the browser itself, and each tab with its memory and CPU, largest first, with **Sleep** and **✕** (close). Tabs asleep are counted on one line (Show them lists them), and the browser's own parts are listed below: graphics, the toolbar and panels, the main process, network, sound, and the read-aloud voices when they are loaded. It updates every 2 seconds while it is on screen. A tab's own Sleep button may stop its sound; a page with something typed in it is never put to sleep.
- **Put other tabs to sleep**, in a tab's right-click menu, and **Sleep background tabs** on the Memory page: every other tab that can sleep goes to sleep, and a message says how many and about how much memory that freed, and why any stayed awake (playing sound, something typed in it, pinned, still loading).
- **A tab's card**: rest the pointer on a tab to see its title, site and memory, or that it is asleep and uses none (instead of the tooltip; Settings › Memory can turn it off).
- **A notice when the tab on screen uses more than 1.5 GB** (or 1, 2 or 3 GB, in Settings), once for each page: a bar over the page offers to reload it, put other tabs to sleep, or show what uses memory.
- **While a video plays full screen, other tabs can go to sleep after 5 minutes** in the background instead of the memory saver's usual time (off unless you turn it on in Settings › Memory).
- Settings has a **Memory** group: the memory saver (moved there), the notice and its limit, the tab's card, and the video option.

## 0.18.1

Smoother when a video plays for a long time.

### Fixed

- **The browser did a lot of needless work while a video played.** A video site's page sends a tracker's request every few seconds (blocked), and its sound comes and goes; each time, the toolbar was sent every tab's details, their icons included, and drew the whole tab strip and bookmarks bar again, and with *Restore tabs* on, the settings file was written out again. With 20 tabs open that was about 3 MB a minute to the toolbar and the settings file 30 times a minute, for as long as the video played. Now the toolbar is only told what changed (icons only when they change: about a tenth of the data), only the tabs that changed are drawn again, the bookmarks bar only when it changed, the shield's count at most once a second, and the session only when the tabs themselves change.

### Tests

- `npm run soak`: a long run (2 hours, or as long as you say) with 20 tabs and a video playing, checking the toolbar's updates stay small, the session isn't written for nothing, and memory doesn't keep growing.

## 0.18.0

Read aloud, part 2: the highlight on every page, a sleep timer, and saving a page as audio.

### New

- **The sentence being read is highlighted on ordinary pages too**, not only in reading mode, in blue, yellow or green (Settings › Read aloud). The page scrolls to keep it in view; scroll somewhere else and it stops following, and **Back to reading** on the player scrolls back and follows again. Turn the scrolling off in Settings.
- **Sleep timer**: the moon on the player stops reading after 5, 10, 15, 30 or 45 minutes or an hour, or **at the end of this paragraph**. While it runs, the moon shows the time left, and its menu can add 5 or 15 minutes. The time counts only while reading (pausing holds it). The voice fades out over the last ten seconds, then reading pauses rather than stops, so Play goes on from there.
- **Save as audio**: the download arrow on the player saves the page, or the rest of it from the sentence being read, as a WAV file in your Downloads folder, with the voice and speed in use. It's made on this computer with the natural voices while you keep listening: the sentences you're hearing are always made first. The file shows in Downloads with its progress, Pause and Cancel, then Open and Show in folder, and is only given its name once complete. Windows voices can't be saved, and the button says so.

## 0.17.0

Read aloud, with natural English voices that run on this computer.

### New

- **Read aloud**: the speaker in the address bar (or **Ctrl+Shift+U**) reads the page: its article as reading mode finds it, or the page's text when there is none. It reads a sentence at a time; press it again (it says *Reading*) to pause and resume. Right-click selected text for **Read selection aloud** or **Read the page from here**.
- **The player** at the bottom of the window shows the sentence it is on and about how long is left, with previous and next sentence, pause, the speed (0.6× to 2×), the voice, and stop.
- **Natural voices**: 24 English voices (16 American, 8 British) from the open Kokoro-82M model, run by the browser itself on the processor, so nothing you read is sent anywhere. They need a one-time download of 322 MB from Hugging Face, at a pinned version, each file checked against its SHA-256; a download that stops goes on from where it stopped. Until then (or if you prefer them) Windows' own voices read, and the first time a panel offers the download; reading switches to the natural voice at the next sentence when it finishes.
- **In reading mode** the sentence being read is highlighted, and the article scrolls to keep it in view.
- **Settings › Read aloud**: natural or Windows voices (with the download, its progress, and Remove), the speed, the voice (each one can be heard), highlighting, whether to keep reading when you switch tabs (on by default), and **pronunciations**: write how a word should sound, or its phonemes between slashes.
- Reading stops when the tab closes or goes to another page. The engine runs in a process of its own at low priority, and closes after five minutes without use to free its memory.

## 0.16.0

Split tabs: two pages side by side in one tab.

### New

- **Split tabs**: show two tabs side by side. Right-click a tab and choose **Split with another tab** (then a tab, or New tab), press **Ctrl+Shift+L** for a new tab beside the one in use, or drag a tab over the page and drop it on the left or right half.
- The two sides share one place in the tab strip, with the side in use highlighted, and the address bar says which side it is (click the tag for the other side). Click a side's header or into its page to use it; the address bar, star, lock, find bar, zoom, reading mode, screenshots and recording all act on that side.
- **Resize** by dragging the bar between the sides: it shows the split as it goes, snaps at a third, half and two thirds, and keeps each side at least a quarter wide. Double-click it to even the widths, or use the arrow keys on it.
- Each side's ⋯ menu has **Swap sides**, **Even widths**, **Open in its own tab** and **Close this side**. Ctrl+W closes the side in use; the × on the split closes both.
- A split moves, joins and leaves tab groups as one, and comes back after a restart with its widths (when the browser reopens your tabs). Neither side of a split on screen goes to sleep. A video's own full screen fills the window from either side. In a window narrower than 760 pixels only the side in use is shown, with a switch to the other.
- Pinned tabs and the browser's own pages can't be split, and a private tab is split only with another private tab.

### Fixes

- A tab closed just before the window was destroyed could make a later session save read a page that was already gone.

## 0.15.0

Spell checking, a new tab page with your sites, history by day, dark pages, and back up and restore.

### New

- **Spell checking**: words the dictionary doesn't know are underlined in red in text boxes. Right-click one for up to five suggestions and **Add to dictionary**. Turn it off in Settings › General.
- **A new tab page with your sites**: under the search box, the pages you visit most (only while history is on, and never in private tabs) and the bookmarks on your bookmarks bar, as tiles with a letter for each site (no icons are fetched). Hover a most-visited tile and click × to keep it off the page.
- **History by day**: the History page groups visits under Today, Yesterday and each earlier day, newest first, and a search keeps the days. **Delete this day** removes a whole day, after asking on the page; while searching it removes only the pages found that day.
- **Dark pages** (Settings › Appearance, off by default): websites are shown dark. Sites with a dark design of their own are asked for it, as Windows' dark mode would; others have their colours turned round, with pictures and videos left as they are. The lock in the address bar has **Keep this site light** (and **Make dark** to undo it); Settings lists the sites kept light.
- **Back up and restore** (Settings): **Back up…** saves one file with your bookmarks, settings, pinned tabs and the list of finished downloads, and your history if you tick it. Never passwords, cookies, site data or recordings. **Restore from a backup…** first shows what the file holds and when it was made, and lets you choose the parts; bookmarks and settings you restore replace yours, while pinned tabs, downloads and history are added. A restored file is checked as strictly as the browser's own files.

## 0.14.0

Tabs that sleep to save memory, pinned tabs, tab groups, full-page screenshots, and reading mode.

### New

- **Memory saver**: a tab left in the background for a while (30 minutes by default; 15 minutes to 4 hours, or never, in Settings) is put to sleep: its page's process is closed, freeing its memory. It shows dimmed in the tab strip, and opening it wakes it where it was: its history, scroll position and form contents come back. Tabs playing sound, pinned tabs, the tab shown, and pages with something typed in and not sent are never put to sleep. Right-click a tab for **Put to sleep now**.
- **Pinned tabs**: right-click a tab and **Pin tab**. Pinned tabs are small, stay together at the start of the strip, open at every start (whether or not the browser reopens your other tabs), and have no × (Ctrl+W doesn't close them either); their right-click menu closes them.
- **Tab groups**: right-click a tab and **Add to a new group**, then name it and pick a colour. A group shows as a chip before its tabs; click it to fold the group away (with its count) or show it again. Drop a tab on a chip, or between two of a group's tabs, to add it; drag it out to remove it. Right-click the chip to rename, recolour, ungroup or close the group. Groups are saved with the session.
- **Full-page screenshot**: Ctrl+Shift+F or ⋮ › *Screenshot of the whole page* saves the whole page, top to bottom (up to 16,000 pixels), next to the other screenshots.
- **Reading mode**: on a page with an article, a book button in the address bar shows just the article in a calm layout, with larger or smaller text, light, sepia or dark pages, and Print. It uses Mozilla's Readability (Apache 2.0) and runs apart from the page's own scripts; the article is the page's own content with scripts, frames, forms and event handlers taken out.

## 0.13.0

A page for crashed tabs, a site info panel, tab search, and clearing browsing data over a time range.

### New

- **Crashed tabs**: when a page crashes, its tab shows "This page crashed", which site, and why in plain words (it ran out of memory, say), with **Reload** and **Close tab**. The address bar keeps the page's address and the tab shows a warning mark. Only the crash page itself can use those buttons; a web page can't close its own tab that way. The browser's own pages (History, Settings...) just load again.
- **Site info**: the lock at the start of the address bar (or **Not secure** for plain http) opens a panel: whether the connection is secure and, for https, the certificate (issued to, issued by, valid until, fingerprint); what the page asked for (location, notifications...) and whether it got it; the site's cookies and stored data, with **Clear data** for that site only (after a confirmation; other sites are not touched); the ads and trackers blocked; and its zoom. For plain http it explains the risk and links to the https version.
- **Tab search**: Ctrl+Shift+A, or the button at the end of the tab strip, lists the open tabs to search by title or address, matched part in bold, with Private, Playing, Muted and Crashed marked. Arrow keys choose, Enter goes to the tab, Ctrl+Delete closes it, Esc closes the list.
- **Clear browsing data** (Settings › Privacy) replaces *Clear history now*: choose the last hour, 24 hours, 7 days, 4 weeks or all time, and what to clear (history, cookies and site data, the cache, the downloads list), each with what it would remove. Cookies are cleared by when they were set (the browser now notes that, as Electron doesn't), along with what the sites that set them stored; the cache can only be emptied whole, and the dialog says so. Bookmarks, settings and recordings are never touched.

### Fixes

- **The speed limit now holds for one-connection downloads too.** With a limit on, any download whose server can send parts is fetched by the browser's own reader, which keeps to the limit exactly; before, a fast connection could run well past it for a while. Downloads from servers that can't send parts are still held back only roughly, by pausing them.

## 0.12.0

Add links in bulk, downloads at a set time or at night, a queue you can reorder, SHA-256 checks, and sleep or shut down when downloads finish.

### New

- **Add links**: paste up to 50 links on the Downloads page. Each is checked before it is added: its size, whether the server can resume it, its name, and why it can't be added if not (a web page rather than a file, a blocked file type, an FTP link, an error from the server). Choose the folder, and whether they start now, wait their turn in the queue, or start at a time you set.
- **Downloads at night**: Settings can hold downloads added to the queue until a night window (1:00 to 7:00 by default). Downloads you start yourself, and Start now, still begin at once.
- **Drag to reorder the queue**: waiting downloads start in the order shown. Drag one by its handle, or use the arrow keys on the handle.
- **SHA-256 checksums**: give the checksum the site lists when adding a link, or paste it into a download's details. It is checked when the download finishes (at once, if it already has), and the row says whether it matches.
- **When all downloads finish**: do nothing, sleep, or shut the computer down. It is chosen on the Downloads page, applies to this session only, and acts after a 60-second countdown that can be cancelled.

### Tests

- Two smoke checks that failed at random (address-bar suggestions while another app had the foreground, and a recording thumbnail that was scrolled out of view) no longer do.

## 0.11.0

Faster downloads over several connections, a speed limit, and downloads marked as coming from the internet.

### New

- **Big downloads use several connections at once.** A file of 4 MB or more is fetched in parts at the same time when the server allows it (8 connections by default, 1 to 16 in Settings). When a part finishes early, its connection takes over half of the slowest part, so all of them keep busy to the end. The Downloads page draws one bar per part and says how many connections are in use. If the server can't send parts, or anything about its answer doesn't match, the download stays on one connection as before.
- **A speed limit** for all downloads together, set in Settings (or from **Speed limit** on the Downloads page). Downloads over several connections keep to it exactly. One-connection downloads are paused and resumed to keep to it, so a MB or two already on its way can still arrive at the start.
- **Downloads are marked as coming from the internet** (the Windows "mark of the web"), so SmartScreen and Office check them before they open. This includes the files the browser writes itself. It can be turned off in Settings.
- A download split over several connections also picks up after a restart: each part goes on from where it stopped.

### Fixes

- **Quitting while something downloads** no longer shows "A JavaScript error occurred in the main process … reading 'isDestroyed'".

## 0.10.0

A download manager: pause, resume and retry, a queue, downloads that survive a restart, a downloads button in the toolbar, and saving videos.

### New

- **Downloads can be paused, resumed and retried.** The Downloads page groups them into Downloading, Waiting, Failed and Done, with filters, search, speed and time left. Each row opens to show where the file came from and where it is saved, with **Open when done** and **Copy link**. A failed download shows why, and **Retry** picks up where it stopped when the server allows it, or starts over in the same file. **Download again** fetches a file that was moved or deleted. **Pause all** and **Clear finished** act on the whole list.
- **Downloads wait their turn**: 3 run at once by default (1 to 10 in Settings), and the rest start in order as others finish. **Start now** runs one at once.
- **Unfinished downloads survive a restart.** The list is kept in the profile, and a download that was running when the browser closed picks up from the bytes it already had (the server is asked for the rest). Turn this off in Settings. Downloads from private tabs are listed while the browser runs, and never kept.
- **The downloads button** appears in the toolbar once something downloads. Its ring shows the progress of what is running, and its panel lists the latest downloads with pause, resume and open, and **Show all downloads**.
- **Save videos and sounds**: right-click a video or sound to **Save video as…** (or audio), copy its address or open it in a new tab. A video button in the address bar counts the videos on the page; its panel saves the plain video files and says why the others can't be saved (streamed in pieces, or protected by the site). Saved videos are marked as such on the Downloads page.

## 0.9.0

A shield that shows what it blocked, an address bar that completes sites as you type, and a folder tree that folds and drags.

### New

- **The shield shows what it blocked**: a click on the shield in the address bar opens a panel listing the ads and trackers blocked on the page, grouped by the site they came from and marked **Ad** (EasyList) or **Tracker** (EasyPrivacy). Open a site to see the addresses. The panel's switch turns blocking off or on for the site (the shield used to do that at once), and **Allowed sites** opens Settings.
- **The address bar completes sites as you type**: typing the start of a site you have bookmarked or visited fills in the rest after the cursor, selected, so typing on replaces it ("doc" → "docs.example.dev/"). Tab or → accepts it, Backspace or Delete removes it, Esc removes it and closes the list, Enter opens the completed site. A space means search, so nothing is completed. Past the site's name it completes to a page you visited. Visited pages count only while history is on.
- **Bookmarks page folder tree**: ▼ and ▶ collapse and expand a folder's subfolders, and folders can be dragged in the tree to reorder them (drop on a folder's top or bottom edge) or nest them (drop on its middle). A folder cannot be dropped into a folder inside it.

### Fixes

- **A page that closes itself** (a sign-in popup calling `window.close()`, for example) now closes its tab. The tab used to stay listed with no page behind it, and from then on every blocked ad or tracker showed "A JavaScript error occurred in the main process".

## 0.8.0

Bookmark menus that match the browser, dragging on the bookmarks bar, and a browser whose own pages no longer run as local files.

### New

- **Bookmark menus match the browser**: folders, » and right-click on the bookmarks bar open dark menus, with subfolders to the side and arrow-key control. Right-click also offers **Copy address**.
- **Drag bookmarks along the bar** to reorder them, or drop one on a folder (or on Other bookmarks) to move it there.
- **⋯ on each row of the Bookmarks page**: open a bookmark in a new or private tab, or copy its address; open all of a folder's bookmarks.
- **Move to…** on the Bookmarks page opens a dialog with the folder tree (a folder cannot be moved into itself).

### Security

- The browser's own pages are served from `app://browser/` instead of `file://`, and the packaged app turns off Electron's extra `file://` privileges (the last fuse left on). Web tabs can load only the new tab and certificate warning pages from it.
- The recording indicator receives only the recording's state, no longer the tabs, addresses and bookmarks.

### Fixes

- A settings save that fails (a full or read-only disk) no longer breaks the action: the change lasts until the browser closes and a message says it could not be saved.
- The recordings list forgets the length and markers of files deleted or moved outside the browser.

## 0.7.0

Bookmarks with folders, a new Bookmarks page, a richer bookmarks bar and a star that lets you file a bookmark as you save it.

### New

- **Folders**: bookmarks live in folders, and folders can hold folders. Your existing bookmarks move into "Bookmarks bar" the first time this version starts.
- **Bookmarks page** (Ctrl+Shift+O): the folder tree, search across every folder, drag to reorder or drop into a folder, ↑ ↓, edit a bookmark's name and address, rename folders, select several to move or delete, New folder and Open all. Deleting a folder that still has bookmarks asks first.
- **Bookmarks bar**: site icons; folders open as menus with their subfolders and "Open all"; bookmarks that do not fit go under »; "Other bookmarks" has its own button; right-click a bookmark to open it in a new or private tab, edit or delete it. **Ctrl+Shift+B** shows or hides the bar.
- **Star popover**: ☆ or **Ctrl+D** bookmarks the page into the folder you used last and opens a small popover to change its name or folder (or make a new folder), or remove it. ★ on a bookmarked page opens it to edit.
- **Import and export keep folders**, and imported bookmarks bring their icons. Up to 5,000 bookmarks (was 1,000).

### Fixes

- Joining a recording's parts no longer fails with "the parts were recorded in different formats" when Chromium numbered the parts' sound and video tracks differently.

## 0.6.0

Recordings you can work with: watch, trim, join and mark them, stop them on a timer, and add your voice.

### New

- **Player and thumbnails** on the Recordings page: each recording shows a frame, and plays in the page with its length and seeking. Screenshots open as images.
- **Trim**: in the player, pick a start and an end and save a trimmed copy. There is no re-encoding, so the copy starts on the keyframe at or before your start (at most 2 seconds earlier).
- **Join**: a recording that followed you across tabs (`…`, `…-part2`, …) can be joined back into one file from the Recordings page.
- **Markers**: press **Ctrl+Shift+M**, or Mark on the REC controls, to mark a moment while recording. Markers are saved in the file as chapters that players such as VLC list (up to about 120 per file), and the player shows them as buttons that jump there. Trimmed and joined copies keep the markers inside them.
- **Stop after a set time**: in Settings, stop recordings automatically after 5 minutes up to 3 hours (paused time does not count). The REC badge then shows the limit, e.g. `REC 12:04 / 30:00`.
- **Narration** (off by default): add your microphone to recordings, mixed with the page's sound. The consent dialog says so each time. Only the browser's toolbar can open the microphone, and only during such a recording; web pages still cannot use it.

Trimmed and joined recordings are new files; the originals are never changed.

## 0.5.0

Everyday browsing: suggestions as you type, tab handling, a bookmarks manager, PDF, ad and tracker blocking, and automatic updates.

### New

- **Address-bar suggestions** as you type: the search or address itself first, then matching bookmarks and visited pages (visited pages only while history is on). Use the arrow keys and Enter, or click.
- **Tabs**: reopen the last closed tab with **Ctrl+Shift+T** (private tabs are never kept), drag tabs to reorder them, and mute a tab from the 🔊 icon that appears while it plays sound.
- **Bookmarks page** (**Ctrl+Shift+O**): rename, reorder and delete bookmarks, and import or export them as the bookmarks file Chrome, Edge and Firefox use. Up to 1,000 bookmarks (was 200).
- **Print** (**Ctrl+P**) and **Save page as PDF** (⋮ menu).
- **Ad and tracker blocking**, on by default, with the EasyList and EasyPrivacy lists. The 🛡 in the address bar counts what was blocked on the page; click it to allow ads and trackers on that site. Turn it off, or see the allowed sites, in Settings. The lists are downloaded from easylist.to every few days.
- **Automatic updates**: installed copies download new versions from GitHub Releases and install them when the browser closes; the portable `.exe` tells you about a new version and opens its download page. Turn the checks off in Settings.

### Changes

- Recording now starts and stops with **Ctrl+Shift+E**. **Ctrl+Shift+R** and **Ctrl+F5** reload the page without the cache, as in other browsers.
- In F11 full screen, Esc now goes to the page (for example, to close its own pop-ups). Hold Esc, or press F11, to leave full screen.

### Fixes

- Starting the browser while it is already open brings the open window to the front, instead of doing nothing.
- Jumping to a section of the same page (an address that only changes after `#`) no longer adds an entry to History.
- Pause or Resume pressed while a recording is moving to another tab is no longer ignored.
- Closing a tab in the background now updates the saved tabs for "Reopen my tabs" straight away.

## 0.4.0

Recordings you can scrub through, sturdier recording, and a more locked-down browser.

### Recording

- Recordings now carry their length and a seek index, so video players show how long they are and can jump to any point. A seek point is written at least every 2 seconds.
- Closing the window while recording keeps the last second of video and sound.
- If the recording file cannot be written (disk full, folder removed), the recording stops with one clear message instead of carrying on into a broken file.
- Pressing record twice while the consent dialog is open no longer opens two files.

### Downloads

- A download renamed to a blocked type (such as `.exe`) in the Save dialog is cancelled, or deleted if it already finished. It shows as "Blocked" on the Downloads page.
- More risky file types are blocked: disk images (`.iso`, `.img`, `.vhd`, `.vhdx`), help files, web and shell shortcuts, installer patches, ClickOnce apps, Office add-ins and cabinet files. Names ending in dots or spaces no longer hide the real extension.

### Security

- Each of the browser's own pages can call only the functions it needs. The History, Downloads, Recordings and Settings tab, which shows text from websites, can no longer control recording, tabs or navigation.
- Tab icons are fetched through the tab's own session, so a private tab's icon request stays private. The toolbar no longer loads anything from the network.
- The app is built with Electron fuses: it cannot be run as plain Node.js, ignores `NODE_OPTIONS` and `--inspect`, loads code only from its integrity-checked `app.asar`, and encrypts cookies on disk. Cookie encryption is one-way: if you go back to 0.3.0 afterwards, you will be signed out of websites.

### Fixes

- Closing the window while the browser is still starting no longer shows a "JavaScript error occurred in the main process" dialog.

## 0.3.0

Core browsing features (right-click menu, find, zoom, history, downloads, settings, restore tabs), recording controls (pause, hotkeys, quality, screenshot, recordings list) and recording that follows the active tab. Windows installer and portable builds.
