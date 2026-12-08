'use strict';

// The toolbar (tab strip, address bar, buttons, bookmarks bar). Its parts are separate scripts
// loaded before this one (see index.html); this one draws the toolbar, wires the buttons and
// listens to the main process.

function renderToolbar() {
  if (!state) return;
  const tab = activeTab();
  $('back').disabled = !tab?.canGoBack;
  $('forward').disabled = !tab?.canGoForward;
  $('reload').textContent = tab?.loading ? '✕' : '⟳';
  $('reload').title = tab?.loading ? 'Stop' : 'Reload (Ctrl+R)';
  $('loading').classList.toggle('show', Boolean(tab?.loading));

  if (!addressFocused) $('address').value = tab?.url ?? '';
  renderSecurity(tab);
  // Reading mode: offered when the page has an article.
  $('reader').hidden = !tab?.readerable;
  renderSpeech(tab);

  const bookmarked = Boolean(tab && state.bookmarked);
  $('star').textContent = bookmarked ? '★' : '☆';
  $('star').classList.toggle('on', bookmarked);

  renderShield(tab);
  renderVideosButton(state.videos);

  const update = state.update ?? {};
  const updateWaiting = update.status === 'ready' || update.status === 'available';
  $('menu').classList.toggle('update', updateWaiting);
  $('menu').title = updateWaiting ? `Menu: Simple Browser ${update.version} is ${update.status === 'ready' ? 'ready to install' : 'available'}` : 'Menu';

  // One side of a split tab: which one, and a click shows the other.
  const sideTag = $('splitSide');
  sideTag.hidden = !tab?.split;
  if (tab?.split) {
    const name = tab.split.side === 'left' ? 'Left side' : 'Right side';
    sideTag.replaceChildren(splitIcon(tab.split.side), document.createTextNode(name));
    sideTag.title = `${name} of a split tab: click for the other side`;
    sideTag.setAttribute('aria-label', sideTag.title);
  }

  const percent = Math.round((tab?.zoom ?? 1) * 100);
  $('zoom').classList.toggle('show', percent !== 100);
  $('zoom').textContent = `${percent}%`;
}

function render() {
  document.body.classList.toggle('fs', state.fullscreen || state.htmlFullscreen);
  document.body.classList.toggle('reveal', state.revealed);
  renderTabs();
  renderToolbar();
  document.body.classList.toggle('no-bar', !state.showBookmarksBar);
  renderBookmarksWhenChanged();
  refreshBarIcons();
  renderRecording();
}

function showNotice({ text, kind }) {
  const notice = $('notice');
  notice.textContent = text;
  notice.className = `notice show ${kind}`;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => notice.classList.remove('show'), 4000);
  if (state?.fullscreen) {
    api.window.reveal(true);
    scheduleHide(4200);
  }
}

function scheduleHide(delay = 250) {
  clearTimeout(hideTimer);
  hideTimer = setTimeout(() => {
    if (state?.fullscreen && !pointerInside && !addressFocused) api.window.reveal(false);
  }, delay);
}

$('newTab').addEventListener('click', () => api.tabs.create());
$('back').addEventListener('click', () => api.nav.back());
$('forward').addEventListener('click', () => api.nav.forward());
$('reload').addEventListener('click', () => (activeTab()?.loading ? api.nav.stop() : api.nav.reload()));
$('home').addEventListener('click', () => api.nav.home());
$('star').addEventListener('click', openStar);
api.onStar(openStar);
$('zoom').addEventListener('click', () => api.zoom.reset());
$('splitSide').addEventListener('click', () => {
  const partner = splitPartnerOf(activeTab());
  if (partner) api.tabs.activate(partner.id);
});
$('shot').addEventListener('click', () => api.screenshot());
$('reader').addEventListener('click', () => api.reader.toggle());
$('record').addEventListener('click', toggleRecording);
$('recPause').addEventListener('click', togglePause);
$('recStop').addEventListener('click', stopRecording);
$('recMark').addEventListener('click', () => api.recording.mark());
$('fullscreen').addEventListener('click', () => api.window.toggleFullscreen());
$('menu').addEventListener('click', () => api.window.showMenu());

$('address').addEventListener('focus', () => { addressFocused = true; $('address').select(); });
$('address').addEventListener('blur', () => {
  addressFocused = false;
  closeSuggestions();
  renderToolbar();
  scheduleHide();
});

document.addEventListener('mouseover', () => {
  pointerInside = true;
  clearTimeout(hideTimer);
  if (state?.fullscreen && !state.revealed) api.window.reveal(true);
});
document.documentElement.addEventListener('mouseleave', () => {
  pointerInside = false;
  scheduleHide();
});

let receivedPush = false;
api.onState((update) => {
  receivedPush = true;
  const next = withIcons(update, tabIcons);
  // Moving to another tab (or page) saves and closes the star's popover.
  if (starBookmark && state && (next.activeId !== state.activeId || activeTabUrl(next) !== activeTabUrl(state))) closeStar(true);
  const before = activeTab();
  state = next;
  followShield(before, activeTab());
  followVideos(before, activeTab());
  followSite(before, activeTab());
  // The main process ended the recording on its own (a write error, or the toolbar did not stop
  // in time): stop a capture that is still running, so it does not keep going unseen.
  if (!state.recording.active && (capture || startingCapture) && !retargeting) stopRecording();
  render();
  renderTabSearch();
  followGroupEditor();
  followMemNotice();
});
api.onNotice(showNotice);
api.onFocusAddress(() => $('address').focus());
api.onRecordingCommand((command) => {
  if (command === 'stop') stopRecording();
  else if (command === 'start') startRecording();
  else if (command === 'toggle-pause') togglePause();
  else if (command === 'retarget') retarget();
});
setInterval(() => { if (state?.recording.active) renderRecording(); }, 500);

api.getState().then((initial) => {
  if (receivedPush) return;
  state = withIcons(initial, tabIcons);
  render();
});
