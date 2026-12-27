// Local player preferences never send room playback commands.
export function qualityLabel(item, labels = []) {
  const supplied = labels.find(label => String(label.representationId ?? label.id) === String(item.id));
  if (supplied?.label) return supplied.label;
  const height = Number(item.height); const parts = String(item.frameRate ?? item.framerate ?? '').split('/'); const rate = Number(parts[0]) / (Number(parts[1]) || 1);
  if (height > 0) return `${height}P${rate >= 50 ? ` ${Math.round(rate)}帧` : ''}`;
  const bandwidth = Number(item.bandwidth ?? item.bitrate);
  return bandwidth > 0 ? `${(bandwidth / 1000000).toFixed(1)} Mbps` : '原画';
}

export function sameOriginTrack(value, origin) {
  try { const url = new URL(value, origin); return url.origin === origin && /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.href : null; }
  catch { return null; }
}

export function createPlayer({ video, document: doc = document, subtitles, notify }) {
  const element = id => doc.getElementById(id);
  const shell = element('player-shell');
  const screen = element('player-screen');
  const settingsButton = element('player-settings-button');
  const settingsMenu = element('player-settings-menu');
  const compactSettings = doc.defaultView?.matchMedia('(max-width: 760px)');
  const landscapeOverlay = doc.defaultView?.matchMedia?.('(max-height: 540px) and (orientation: landscape)');
  const sourcePanel = element('online-panel');
  const preferenceMenus = ['quality', 'subtitle'];
  const menuSignatures = new Map();
  let generation = 0; let media; let hls; let dash; let externalTrack; let subtitleRequest;
  let quality = null; let subtitle = 'off'; let backendSubtitles = []; let subtitleState = ''; let ready = false; let error = false;
  let qualityItems = []; let subtitleItems = []; let changingSubtitle = false; let pendingSubtitle = 'off';
  let pointerOutside = false; let progressPointer; let progressTimer;
  let overlayTimer; let overlayHidden = false;
  let bufferingTimer;
  let settingsOpen = false;

  let landscapeDismissed = false;
  function updateLandscapeLayout() {
    // On compact screens the open picker replaces the player.
    const selecting = sourcePanel?.open && !sourcePanel.hidden;
    doc.body.classList.toggle('landscape-cinema', Boolean(media && landscapeOverlay?.matches && !landscapeDismissed && !selecting));
  }
  const isOverlayMode = () => Boolean(doc.fullscreenElement === shell || doc.webkitFullscreenElement === shell || shell.classList.contains('web-fullscreen') || doc.body.classList.contains('landscape-cinema'));
  const hasOpenMenu = () => settingsOpen || preferenceMenus.some(name => !element(`${name}-menu`).hidden);
  function setOverlayHidden(hidden) {
    overlayHidden = Boolean(hidden);
    shell.classList.toggle('overlay-hidden', overlayHidden);
  }
  function scheduleOverlayHide() {
    clearTimeout(overlayTimer);
    if (!isOverlayMode() || error || video.paused || hasOpenMenu() || progressPointer !== undefined) return;
    overlayTimer = setTimeout(() => { if (isOverlayMode() && !video.paused && !hasOpenMenu()) setOverlayHidden(true); }, 3800);
  }
  function revealOverlay({ autoHide = true } = {}) {
    clearTimeout(overlayTimer);
    setOverlayHidden(false);
    if (autoHide) scheduleOverlayHide();
  }
  function toggleOverlay() {
    showProgress();
    if (!isOverlayMode()) return;
    if (overlayHidden) revealOverlay();
    else if (!hasOpenMenu()) { clearTimeout(overlayTimer); setOverlayHidden(true); }
  }

  function loading(text = '') {
    clearTimeout(bufferingTimer); bufferingTimer = undefined;
    element('player-loading').hidden = !text; element('loading-text').textContent = text;
    shell.setAttribute('aria-busy', String(Boolean(text)));
  }
  function showProgress() {
    clearTimeout(progressTimer);
    shell.classList.remove('progress-hidden');
  }
  function scheduleProgressHide() {
    clearTimeout(progressTimer);
    if (pointerOutside && progressPointer === undefined) {
      progressTimer = setTimeout(() => shell.classList.add('progress-hidden'), 1000);
    }
  }
  function closeMenus() {
    for (const name of preferenceMenus) { element(`${name}-menu`).hidden = true; element(`${name}-button`).setAttribute('aria-expanded', 'false'); }
    scheduleOverlayHide();
  }
  function setSettings(open) {
    settingsOpen = open;
    settingsButton.setAttribute('aria-expanded', String(open));
    if (!open) closeMenus();
    else clearTimeout(overlayTimer);
  }
  function menu(name, choices, selected, choose, message = '') {
    const signature = JSON.stringify([choices.map(({ id, label }) => [id, label]), selected, message]);
    if (menuSignatures.get(name) === signature) return; menuSignatures.set(name, signature);
    const box = element(`${name}-options`); box.replaceChildren();
    choices.forEach(item => {
      const button = doc.createElement('button'); button.type = 'button'; button.role = 'menuitemradio'; button.textContent = item.label;
      button.setAttribute('aria-checked', String(item.id === selected));
      button.onclick = () => { choose(item.id); closeMenus(); element(`${name}-button`).focus(); };
      box.append(button);
    });
    element(`${name}-message`).textContent = message; element(`${name}-message`).hidden = !message;
  }
  function renderQuality() {
    let current = ''; qualityItems = [];
    try {
      if (dash) {
        qualityItems = dash.getRepresentationsByType('video').map(item => ({ id: String(item.id), label: qualityLabel(item, media?.qualities), height: item.height, bandwidth: item.bandwidth }));
        const item = dash.getCurrentRepresentationForType('video'); if (item) current = qualityLabel(item, media?.qualities);
      } else if (hls) {
        qualityItems = hls.levels.map((item, index) => ({ id: String(index), label: qualityLabel(item), height: item.height, bandwidth: item.bitrate }));
        if (hls.levels[hls.currentLevel]) current = qualityLabel(hls.levels[hls.currentLevel]);
      }
    } catch { /* Metadata is not available until the manifest has initialized. */ }
    qualityItems.sort((a, b) => (b.height || 0) - (a.height || 0) || (b.bandwidth || 0) - (a.bandwidth || 0));
    const duplicateLabels = new Map(); qualityItems.forEach(item => duplicateLabels.set(item.label, (duplicateLabels.get(item.label) || 0) + 1));
    qualityItems = qualityItems.map(item => ({ ...item, label: duplicateLabels.get(item.label) > 1 && item.bandwidth ? `${item.label} · ${(item.bandwidth / 1000000).toFixed(1)} Mbps` : item.label }));
    if (quality !== 'auto' && qualityItems.length && !qualityItems.some(item => item.id === quality)) quality = null;
    const selected = qualityItems.find(item => item.id === quality);
    const label = selected?.label || (qualityItems.length && quality === 'auto' ? `自动${current ? ` · ${current}` : ''}` : video.videoHeight ? `${video.videoHeight}P` : '');
    element('quality-button').textContent = label ? `清晰度 · ${label}` : '清晰度';
    menu('quality', qualityItems.length ? [{ id: 'auto', label: '自动 · 随网络调整' }, ...qualityItems] : [], quality, chooseQuality,
      !media ? '' : !qualityItems.length ? ready ? '仅原画' : '读取清晰度…' : '');
  }
  function chooseQuality(id, initial = false) {
    if (id !== 'auto' && !qualityItems.some(item => item.id === id)) return;
    try {
      if (dash) { dash.updateSettings({ streaming: { abr: { autoSwitchBitrate: { video: id === 'auto' } } } }); if (id !== 'auto') dash.setRepresentationForTypeById('video', id); }
      if (hls) {
        const level = id === 'auto' ? -1 : Number(id);
        if (initial) hls.startLevel = level;
        hls.nextLevel = level;
      }
      quality = id; renderQuality();
    } catch { notify('暂时无法切换清晰度，请稍后重试。'); }
  }
  function applyInitialQuality() {
    renderQuality();
    if (qualityItems.length) chooseQuality(quality ?? 'auto', true);
  }
  function renderSubtitles() {
    subtitleItems = [];
    if (hls) subtitleItems.push(...hls.subtitleTracks.map((item, index) => ({ id: `hls:${index}`, label: item.name || item.lang || `字幕 ${index + 1}`, index, kind: 'hls' })));
    if (dash) {
      try { subtitleItems.push(...dash.getTracksFor('text').map((item, index) => ({ id: `dash:${index}`, label: item.labels?.[0]?.text || item.lang || `字幕 ${index + 1}`, index, kind: 'dash' }))); } catch { /* Manifest loading. */ }
    }
    if (!hls && !dash) Array.from(video.textTracks).forEach((track, index) => {
      if (track !== externalTrack?.track && ['subtitles', 'captions'].includes(track.kind)) subtitleItems.push({ id: `native:${index}`, label: track.label || track.language || `字幕 ${index + 1}`, track, kind: 'native' });
    });
    subtitleItems.push(...backendSubtitles.map(item => ({ ...item, id: `external:${item.id}`, kind: 'external' })));
    const selected = subtitleItems.find(item => item.id === subtitle);
    const label = selected ? `字幕 · ${selected.label}` : '字幕';
    element('subtitle-label').textContent = label;
    element('subtitle-button').setAttribute('aria-label', label);
    element('subtitle-button').classList.toggle('selected', Boolean(selected));
    menu('subtitle', [{ id: 'off', label: '关闭字幕' }, ...subtitleItems], selected ? subtitle : 'off', chooseSubtitle,
      subtitleState || (!media ? '' : !subtitleItems.length && ready ? '暂无外挂字幕' : !subtitleItems.length ? '正在读取字幕…' : ''));
  }
  function disableSubtitles() {
    if (hls) { hls.subtitleTrack = -1; hls.subtitleDisplay = false; }
    if (dash) { try { dash.enableText(false); } catch { /* Player not ready. */ } }
    for (const track of Array.from(video.textTracks)) track.mode = 'disabled';
  }
  function chooseSubtitle(id) {
    const item = subtitleItems.find(candidate => candidate.id === id);
    if (id !== 'off' && !item) return;
    changingSubtitle = true; subtitle = id; pendingSubtitle = 'off'; disableSubtitles(); externalTrack?.remove(); externalTrack = null;
    if (item?.kind === 'hls') { hls.subtitleDisplay = true; hls.subtitleTrack = item.index; }
    if (item?.kind === 'dash') { dash.enableText(true); dash.setTextTrack(item.index); }
    if (item?.kind === 'native') item.track.mode = 'showing';
    if (item?.kind === 'external') {
      const track = doc.createElement('track'); const token = generation;
      track.kind = 'subtitles'; track.label = item.label; track.srclang = item.language || 'und'; track.src = item.url;
      track.onload = () => { if (token === generation && externalTrack === track) { track.track.mode = 'showing'; subtitleState = ''; renderSubtitles(); } };
      track.onerror = () => { if (token === generation && externalTrack === track) { subtitleState = '字幕暂时无法加载，可选择其他字幕'; subtitle = 'off'; track.remove(); externalTrack = null; renderSubtitles(); } };
      externalTrack = track; video.append(track); track.track.mode = 'showing'; subtitleState = '正在加载字幕…';
    } else subtitleState = '';
    changingSubtitle = false; renderSubtitles();
  }
  async function loadSubtitles(token, version) {
    if (!(media?.provider === 'bilibili' || /^\/api\/bilibili\/(manifest|track)\?/.test(media?.url || ''))) return;
    const controller = new AbortController(); subtitleRequest = controller; subtitleState = '正在查找字幕…'; renderSubtitles();
    try {
      const result = await subtitles(version, controller.signal);
      if (token !== generation) return;
      backendSubtitles = (result.subtitles || []).map(item => ({ ...item, label: item.label || item.language || '字幕', url: sameOriginTrack(item.url, location.origin) })).filter(item => item.url);
      subtitleState = result.message || ''; renderSubtitles(); restoreSubtitle();
    } catch (failure) {
      if (token !== generation || controller.signal.aborted) return;
      subtitleState = '字幕暂时不可用，视频可继续播放'; renderSubtitles();
    }
  }
  function begin(next, version, { preserve = false } = {}) {
    generation += 1; subtitleRequest?.abort(); hls = null; dash = null; ready = false; error = false;
    element('player-error').hidden = true;
    media = next; updateLandscapeLayout(); qualityItems = []; backendSubtitles = []; subtitleState = ''; subtitleItems = [];
    pendingSubtitle = preserve ? subtitle : 'off';
    if (!preserve) { quality = null; subtitle = 'off'; }
    externalTrack?.remove(); externalTrack = null; closeMenus(); loading(next ? '正在加载影片…' : '');
    renderQuality(); renderSubtitles(); void loadSubtitles(generation, version);
    return generation;
  }
  function restoreSubtitle() {
    if (pendingSubtitle !== 'off' && subtitleItems.some(item => item.id === pendingSubtitle)) chooseSubtitle(pendingSubtitle);
    else if (subtitle === 'off') disableSubtitles();
  }
  function attachDash(player, names) {
    dash = player; const token = generation;
    for (const name of [names.STREAM_INITIALIZED, names.REPRESENTATION_SWITCH, names.QUALITY_CHANGE_RENDERED, names.TEXT_TRACKS_ADDED].filter(Boolean)) player.on(name, () => {
      if (token !== generation || dash !== player) return;
      renderQuality(); renderSubtitles();
    });
    player.on(names.STREAM_INITIALIZED, () => { if (token === generation && dash === player) { applyInitialQuality(); restoreSubtitle(); } });
    if (names.TEXT_TRACKS_ADDED) player.on(names.TEXT_TRACKS_ADDED, () => { if (token === generation && dash === player) restoreSubtitle(); });
  }
  function attachHls(player, names) {
    hls = player; const token = generation;
    for (const name of [names.MANIFEST_PARSED, names.LEVEL_SWITCHED, names.SUBTITLE_TRACKS_UPDATED].filter(Boolean)) player.on(name, () => {
      if (token !== generation || hls !== player) return;
      renderQuality(); renderSubtitles();
    });
    player.on(names.MANIFEST_PARSED, () => { if (token === generation && hls === player) { applyInitialQuality(); restoreSubtitle(); } });
  }
  function fail(text = '影片加载失败') {
    error = true; loading('');
    element('player-error').hidden = false; element('player-error-text').textContent = text;
    revealOverlay({ autoHide: false });
  }
  settingsButton.onclick = () => setSettings(!settingsOpen);
  compactSettings?.addEventListener('change', () => {
    const focusInSettings = doc.activeElement === settingsButton || settingsMenu.contains(doc.activeElement);
    setSettings(false);
    if (focusInSettings) (compactSettings.matches ? settingsButton : element('quality-button')).focus();
  });
  for (const name of preferenceMenus) {
    element(`${name}-button`).onclick = () => { const open = element(`${name}-menu`).hidden; closeMenus(); element(`${name}-menu`).hidden = !open; element(`${name}-button`).setAttribute('aria-expanded', String(open)); if (open) { clearTimeout(overlayTimer); revealOverlay({ autoHide: false }); element(`${name}-options`).querySelector('button')?.focus(); } else scheduleOverlayHide(); };
    element(`${name}-menu`).onkeydown = event => {
      const buttons = Array.from(element(`${name}-options`).querySelectorAll('button')); const index = buttons.indexOf(doc.activeElement);
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); event.stopPropagation(); buttons[(index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus(); }
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeMenus(); element(`${name}-button`).focus(); }
    };
  }
  doc.addEventListener('click', event => {
    if (!event.target.closest('.player-settings')) setSettings(false);
    else if (!event.target.closest('.player-setting')) closeMenus();
  });
  let theaterMode = false;
  doc.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    const openMenu = preferenceMenus.find(name => !element(`${name}-menu`).hidden);
    if (openMenu) {
      event.preventDefault();
      closeMenus();
      element(`${openMenu}-button`).focus();
    } else if (settingsOpen) {
      event.preventDefault();
      setSettings(false);
      settingsButton.focus();
    } else if (shell.classList.contains('web-fullscreen')) {
      theaterMode = false;
      shell.classList.remove('web-fullscreen');
      doc.body.classList.remove('player-fullscreen');
      updateFullscreen();
    }
  });
  const touchScreen = doc.defaultView?.matchMedia('(pointer: coarse)');
  const orientation = doc.defaultView?.screen?.orientation;
  let landscapeLocked = false;
  function updateFullscreen() {
    const nativeFull = doc.fullscreenElement === shell || doc.webkitFullscreenElement === shell;
    if (!nativeFull && landscapeLocked) {
      landscapeLocked = false;
      orientation.unlock?.();
    }
    const webFull = shell.classList.contains('web-fullscreen');
    const full = nativeFull || (webFull && !theaterMode);
    const theater = webFull && !nativeFull;
    pointerOutside = false; progressPointer = undefined;
    element('fullscreen').setAttribute('aria-label', full ? '退出全屏' : '全屏'); element('fullscreen').setAttribute('aria-pressed', String(full));
    element('theater').setAttribute('aria-label', theater ? '退出影院模式' : '影院模式'); element('theater').setAttribute('aria-pressed', String(theater));
    showProgress();
    if (isOverlayMode()) revealOverlay();
    else { clearTimeout(overlayTimer); setOverlayHidden(false); }
  }
  async function toggleTheater() {
    const next = !(shell.classList.contains('web-fullscreen') && theaterMode);
    try {
      if (doc.fullscreenElement) await doc.exitFullscreen();
      else if (doc.webkitFullscreenElement) doc.webkitExitFullscreen();
    } catch { /* Ignore fullscreen exit failure when switching to theater mode. */ }
    theaterMode = next;
    shell.classList.toggle('web-fullscreen', next);
    doc.body.classList.toggle('player-fullscreen', next);
    updateFullscreen();
    setSettings(false);
    (compactSettings?.matches ? settingsButton : element('theater')).focus();
  }
  async function toggleFullscreen() {
    try {
      if (doc.fullscreenElement) await doc.exitFullscreen();
      else if (doc.webkitFullscreenElement) doc.webkitExitFullscreen();
      else if (shell.classList.contains('web-fullscreen') && (!theaterMode || (!shell.requestFullscreen && !shell.webkitRequestFullscreen))) {
        theaterMode = false; shell.classList.remove('web-fullscreen'); doc.body.classList.remove('player-fullscreen');
      } else if (touchScreen?.matches && (!orientation?.lock || !shell.requestFullscreen)) {
        theaterMode = false;
        shell.classList.add('web-fullscreen'); doc.body.classList.add('player-fullscreen');
      } else if (shell.requestFullscreen) {
        theaterMode = false; shell.classList.remove('web-fullscreen'); doc.body.classList.remove('player-fullscreen');
        await shell.requestFullscreen();
        if (touchScreen?.matches && orientation?.lock && doc.fullscreenElement === shell) {
          try {
            await orientation.lock('landscape');
            landscapeLocked = true;
          } catch {
            if (doc.fullscreenElement === shell) {
              await doc.exitFullscreen();
              shell.classList.add('web-fullscreen'); doc.body.classList.add('player-fullscreen');
            }
          }
        }
      } else if (shell.webkitRequestFullscreen) {
        theaterMode = false; shell.classList.remove('web-fullscreen'); doc.body.classList.remove('player-fullscreen');
        shell.webkitRequestFullscreen();
      } else {
        theaterMode = false; shell.classList.add('web-fullscreen'); doc.body.classList.add('player-fullscreen');
      }
    } catch {
      theaterMode = false;
      shell.classList.toggle('web-fullscreen');
      doc.body.classList.toggle('player-fullscreen', shell.classList.contains('web-fullscreen'));
    }
    updateFullscreen();
  }
  element('theater').onclick = toggleTheater;
  element('fullscreen').onclick = toggleFullscreen;
  const overlayBack = element('overlay-back');
  if (overlayBack) overlayBack.onclick = () => {
    if (doc.fullscreenElement || doc.webkitFullscreenElement || shell.classList.contains('web-fullscreen')) void toggleFullscreen();
    else if (landscapeOverlay?.matches) {
      landscapeDismissed = true;
      updateLandscapeLayout();
      revealOverlay({ autoHide: false });
    }
  };
  const controlsBar = element('player-controls') || shell.querySelector?.('.player-controls');
  controlsBar?.addEventListener?.('pointerdown', () => { if (isOverlayMode()) revealOverlay(); }, true);
  function syncLandscapeOverlay() {
    updateLandscapeLayout();
    revealOverlay({ autoHide: isOverlayMode() });
  }
  sourcePanel?.addEventListener('toggle', syncLandscapeOverlay);
  landscapeOverlay?.addEventListener?.('change', () => {
    landscapeDismissed = false;
    syncLandscapeOverlay();
  });
  doc.addEventListener('fullscreenchange', updateFullscreen); doc.addEventListener('webkitfullscreenchange', updateFullscreen);
  screen.addEventListener('pointerenter', event => {
    if (event.pointerType !== 'mouse') return;
    pointerOutside = false;
    showProgress();
  });
  screen.addEventListener('pointerleave', event => {
    if (event.pointerType !== 'mouse') return;
    pointerOutside = true;
    scheduleProgressHide();
  });
  screen.addEventListener('pointerdown', event => {
    if (event.pointerType !== 'mouse') {
      pointerOutside = false;
      showProgress();
      return;
    }
    if (!event.target.closest('.seek-label, .atom-video-progress')) return;
    progressPointer = event.pointerId;
    showProgress();
  }, true);
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) doc.addEventListener(name, event => {
    if (progressPointer === undefined || event.pointerId !== progressPointer) return;
    progressPointer = undefined;
    scheduleProgressHide();
  }, true);
  for (const name of ['loadstart', 'waiting', 'seeking']) video.addEventListener(name, () => {
    if (media && !error) {
      if (!ready) loading('正在加载影片…');
      else if (bufferingTimer === undefined) bufferingTimer = setTimeout(() => loading('正在缓冲…'), 350);
    }
  });
  for (const name of ['loadeddata', 'canplay', 'playing', 'seeked']) video.addEventListener(name, () => { ready = true; loading(''); renderQuality(); renderSubtitles(); });
  video.addEventListener('playing', () => {
    if (!media || video.error || video.paused) return;
    error = false;
    element('player-error').hidden = true;
  });
  video.addEventListener('play', () => { if (isOverlayMode()) scheduleOverlayHide(); });
  for (const name of ['pause', 'ended']) video.addEventListener(name, () => { loading(''); clearTimeout(overlayTimer); });
  video.addEventListener('loadedmetadata', () => { renderQuality(); renderSubtitles(); });
  video.textTracks.addEventListener('addtrack', event => { if (!changingSubtitle) { if (subtitle === 'off') event.track.mode = 'disabled'; renderSubtitles(); } });
  return { begin(next, version, options) { element('player-error').hidden = true; return begin(next, version, options); }, attachDash, attachHls, fail, loading, toggleTheater, toggleFullscreen, toggleOverlay, revealOverlay, isOverlayMode };
}
