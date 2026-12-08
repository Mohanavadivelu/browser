# Security

## Model

Web pages are untrusted. The browser keeps them away from your files, from the app's own code and from each other where possible.

| Area | Rule | Where |
|---|---|---|
| Process isolation | Every view uses `sandbox`, `contextIsolation`, no `nodeIntegration`, `webSecurity`, no `<webview>`. `app.enableSandbox()` is set globally. | `src/main/sandbox/web-preferences.js`, `src/main/app.js` |
| No bridge for pages | Tab views have no preload script. Only the browser's own pages (toolbar, find bar, REC indicator, split frame, read-aloud player, and the internal History / Bookmarks / Downloads / Recordings / Memory / Settings tab) get the small `browserApi` bridge. | `src/preload/preload.js` |
| Internal pages | The browser's own pages are served as `app://browser/<file>` by a handler that returns only plain file names from the renderer folder, with `X-Frame-Options: DENY`, `Content-Security-Policy: frame-ancestors 'none'`, and cross-site request rejection. In web sessions the handler serves only the new tab, certificate warning, and crash pages; web pages cannot navigate to, frame, or open `app://` addresses. The internal tab cannot navigate or open windows, and a web address typed while it is active opens a new regular tab, so a website never runs with the bridge. | `src/main/app-scheme.js`, `src/main/tabs.js` |
| Sessions | Regular tabs share one saved profile. Each private tab has its own in-memory session, cleared on close. The browser's own pages have a separate session. | `src/main/sandbox/session-manager.js` |
| Navigation | Only `http:` and `https:` can be opened, plus the six `simple-browser://` pages (`history`, `bookmarks`, `downloads`, `recordings`, `memory`, `settings`) typed in the address bar. `file:`, `javascript:`, `data:` and others are blocked from the address bar, links, subframes, redirects and pop-ups (which are also rate-limited). | `src/main/security/navigation.js` |
| Permissions | Pages get only `fullscreen` and clipboard-write. Camera, microphone, location, notifications and devices are denied. The browser's own toolbar may open the microphone (audio only, never the camera) only while a recording runs with narration turned on in Settings. | `src/main/security/permissions.js` |
| Certificates | Invalid HTTPS certificates show a warning page with no way to continue. | `src/main/tabs.js`, `src/renderer/warning.html` |
| Downloads | Executable, script, macro-enabled, shortcut, and container file types are refused (including NTFS ADS and trailing dot/space tricks). Other files require an explicit Save dialog (or a user-selected folder in Add links), receive Windows Mark of the Web when enabled, and can be shown in folder or opened once finished (auto-open is deferred until optional SHA-256 verification and Mark of the Web succeed). | `src/main/security/downloads.js`, `src/main/download-manager.js` |
| Right-click menu | Built in the main process; only `http(s)` links and images are offered, so a page cannot place an unsafe address in it. | `src/main/context-menu.js` |
| IPC | Every handler checks the sender is one of the browser's own pages (main frame, `app://browser/` URL), that this page is allowed that call, and validates the arguments. Each page gets only the calls it needs: the History / Downloads / Recordings / Memory / Settings tab, which shows text from websites, cannot control recording, tabs or navigation (its Memory page can only put a tab it lists to sleep or close it, by the tab's number), and the toolbar cannot reach files, settings or history. The settings page can change only a fixed list of settings. | `src/main/security/ipc-validate.js`, `src/main/ipc-handlers.js`, `src/main/storage/settings.js` |
| Recordings files | Rename, open, show and delete accept only plain `.webm` / `.png` file names inside the recordings folder; deleting moves the file to the Recycle Bin. | `src/main/recording/library.js` |
| Content-Security-Policy | The browser UI and internal pages use strict CSPs with no inline scripts. Library pages build their content with `textContent`, never `innerHTML`, because page titles and addresses come from websites. | `src/renderer/*.html`, `src/renderer/library.js` |
| User agent | The Electron and app identifiers are removed from the user agent. | `src/main/session-setup.js`, `src/main/app.js` |
| Ads and trackers | Requests on the EasyList and EasyPrivacy lists are cancelled in every web session (regular and private) before they leave the browser; the page itself is never blocked. Only network blocking is used, so nothing is injected into pages. Uses `@ghostery/adblocker` (MPL-2.0), pinned to an exact version. | `src/main/blocker.js`, `src/main/app.js` |
| Updates | Installed copies use `electron-updater` (MIT, pinned) against this repository's GitHub Releases: the installer is downloaded over HTTPS and checked against the SHA-512 in the release's `latest.yml` before it runs. The builds are not code-signed, so that hash and GitHub's HTTPS are what the update relies on; signing would add a publisher check. Portable copies only read the latest release's version from the GitHub API and link to its page. | `src/main/updates.js`, `package.json` (`build.publish`) |
| Tab icons | Each tab's icon is fetched by the main process through that tab's own session (a private tab's stays in its private session) and handed to the toolbar as a `data:` URL, only if it is a real image under 256 KB. The toolbar itself has no network access (`img-src data:`). | `src/main/favicons.js`, `src/main/tabs.js` |
| Split tabs | The two sides are ordinary tabs, each with its own page, session and history; the pages still get no bridge. The frame around them (headers, the bar) is one of the browser's own pages, drawn behind the two pages, and its calls can only resize, even, focus or open the menu of the split on screen. The toolbar can start, separate, swap and close splits but cannot move the bar. A private tab is split only with another private tab. | `src/main/split-view.js`, `src/main/tabs.js`, `src/main/window.js`, `src/renderer/split.js` |
| Read aloud | Text from the page is collected by a script in the reader's isolated world (never the page's own world) and read by the browser. The natural voices' engine runs in a utility process of its own that receives only plain text, a voice name and a speed, and sends back audio; it has no access to pages, and loads model files only from the profile's `speech` folder. The player is one of the browser's own pages whose calls can only control reading, say when a sentence has ended, and save what is being read as audio (into the downloads folder, under a name made from the page's title with what Windows doesn't allow taken out). The sentence being read is marked with the CSS Custom Highlight API from the isolated world, in one of three fixed colours set by a stylesheet of the browser's, so nothing is added to the page's DOM. The voice files come from Hugging Face at a pinned revision, and each file's size and SHA-256 are pinned in the code, so nothing else is ever loaded. Nothing read is sent anywhere. | `src/main/speech/`, `src/renderer/player.js` |
| Packaged app | Electron fuses are set at build time: the app cannot run as plain Node.js (`ELECTRON_RUN_AS_NODE`), ignores `NODE_OPTIONS` and `--inspect`, loads code only from its `app.asar` and checks that archive's integrity, encrypts cookies on disk, and does not give `file://` pages Electron's extra privileges (the app's pages do not use `file://`). The packaged check reads the fuses back from the built `.exe`. | `package.json` (`build.electronFuses`), `tests/packaged/check.js` |

## Recording

- Recording starts only after a **native** consent dialog with a "I have permission to record this content" checkbox. Web pages cannot show, fake or skip it.
- The consent allows one capture at a time and a capture must start within 15 seconds. The capture handler refuses any request that does not come from the browser's main interface. While a recording the user agreed to is running, the app starts the next capture itself when the recording follows a tab switch or a capture has to be retried.
- A REC indicator with Pause and Stop is always visible while recording, including in full screen. It is part of the browser bars, so it is not in the recording itself.
- Video and tab audio come only from the tab being recorded, never from other windows or apps. Optional microphone narration is mixed in only when explicitly enabled in Settings and active for that recording session.
- Recordings are saved only to a local folder. Nothing is uploaded.
- Screenshots are saved to the same folder without a consent prompt, like the browser's own screenshot or the Windows Snipping Tool: they are a single image the user takes on purpose.

## Data

- Settings, bookmarks and (only if turned on) history are stored as JSON in the user's profile folder. History is off by default, never records private tabs, is capped at 5,000 entries and can be cleared. Private tabs cannot be bookmarked.
- The list of open tabs is saved only if "Reopen my tabs" is turned on; private and internal tabs are never saved, and turning the option off deletes the saved list.
- Zoom levels are saved per site for regular tabs only.
- A backup (Settings › Back up) holds bookmarks, settings, pinned tabs, the list of finished downloads and, only if ticked, history; never passwords, cookies, site data, recordings, private tabs or the open session. A file being restored is read in the main process, capped at 20 MB, and checked as strictly as the browser's own files (only http and https addresses, known settings, sane values); the Settings page is shown what it holds and nothing changes until the user picks the parts and presses Restore.
- The new tab page is web content with no bridge to the browser: its tiles travel in its address, and removing one sets `#hide=` on the page, which the main process acts on only for the browser's own new tab page. Most visited pages come from history only while it is on, and never in private tabs.
- Spell checking runs on this computer (Chromium's spell checker, which may fetch the dictionary for your language once); what you type is not sent anywhere to be checked. It can be turned off in Settings.
- Read aloud's natural voices (322 MB) are downloaded only when you ask for them, from `huggingface.co`, and kept in the profile's `speech` folder until removed in Settings. What is read is never stored, unless you save it as audio, and never leaves the computer. Windows voices are the system's own.
- No analytics or telemetry.
- Packaged copies ask GitHub for the latest release about every six hours (installed copies through `electron-updater`, portable ones through the GitHub API, with a generic `Simple-Browser-Update-Check` user agent). Turning off "Check for new versions" in Settings stops these requests; a check you start yourself still runs.
- With ad and tracker blocking on, the browser downloads the two filter lists from `easylist.to` at most every few days and keeps them, compiled, in the profile folder (`blocker\`). Turning blocking off stops these downloads. Sites where blocking was turned off are kept in the settings file.

## Known limits

- The sandbox isolates pages from your files and from the app. It does not protect against a bug in Chromium itself, so keep Electron updated.
- When a recording follows you to another tab, each tab becomes its own file; switching tabs very quickly can leave short or empty parts (empty parts are discarded).
- A minimized window cannot be recorded, because Windows stops painting it.
- The pointer is hidden with a page style, so a native video control inside a page may still show it.
- The full-screen pointer is hidden with user-origin CSS (`insertCSS`), so pages cannot remove it; it only affects the browser's views while idle in full screen.

## Release checklist

- [ ] `npm test` and `npm run smoke` pass
- [ ] `npm run audit:prod` shows no known vulnerabilities
- [ ] Electron is on the latest stable version
- [ ] Installer is code-signed
- [ ] New dependencies reviewed

## Reporting a problem

Open an issue on the repository, or contact the maintainer directly for anything sensitive.
