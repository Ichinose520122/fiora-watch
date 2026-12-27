/* global Hls, dashjs */
import { createPlayer } from './player.js';
import { mountAtomPlayer } from './atom-adapter.js';
import { createDanmaku } from './danmaku.js';
import { loadMediaEngine } from './media-engine.js';
import { createDiscovery } from './discovery.js';
const $ = id => document.getElementById(id);
let room;
let audience = [];
let publicMessages = [];
let state; let receivedAt = 0; let currentMedia = ''; let mediaVersion = -1; let hls; let dash; let enabled = true; let events; let applying = false; let controlBusy = false; let episodeBusy = false; let episodeSignature = '';
let chatBusy = false; let sending = false; let lastMessages = ''; let pendingSend; let scrollAfterSend = false; let noticeTimer;
let sourceGeneration = 0; let fallbackUsed = false; let activeSource = ''; let playAttempt = 0; let locallySeeking = false;
let seekTimer; let seekSequence = 0; let seekDragging = false;
let autoplayBlocked = false; let autoMuted = false; let startupTimer; let armStartup;
let pendingSeek = false; let queuedPlayback; let inflightPlayback; let drainingPlayback = false;
let prerollTimer;
let bufferClient, bufferRequest = false, bufferedRevision, waitSince, nextReport = 0, mediaFailed = false;
async function reportBuffering() {
  if (room === 'public' || !bufferClient || events?.readyState !== 1 || !state?.media || bufferRequest) return;
  const revision = state.revision;
  const now = performance.now();
  const waiting = enabled && !document.hidden && !state.paused && !mediaFailed && !video.error && !atomShell.gestures?.boosting &&
    !video.ended && !locallySeeking && video.readyState < 3;
  if (!waiting) waitSince = undefined;
  else waitSince ??= now;
  if (waiting && (now - waitSince < 750 || (bufferedRevision === revision && now < nextReport))) return;
  if (!waiting && bufferedRevision !== revision) return;
  bufferRequest = true;
  try {
    await api('/api/buffering', { client: bufferClient, revision, mediaVersion, waiting, at: video.currentTime || 0 });
    bufferedRevision = waiting ? revision : undefined;
    nextReport = performance.now() + 4000;
  } catch { /* The lease expires if reports stop reaching the server. */ }
  finally { bufferRequest = false; }
}
let chatCollapsed = false; let chatSeeded = false; let seenChatIds = new Set(); let unreadCount = 0; let lastUnreadPreview = '';
let viewerSignature = '';
const discovery = createDiscovery({ api, getState: () => state, select: selectMedia });
const atomShell = mountAtomPlayer({
  requestControl: requestPlayerControl,
  canSeek: () => enabled && state?.canControl && state.media && !state.buffering && !mediaFailed &&
    !episodeBusy && !controlBusy && !locallySeeking && !startDelay() && video.readyState >= 1,
  onTap: () => player.isOverlayMode() ? player.toggleOverlay() : togglePlayback(),
  isTouchOverlay: () => Boolean(player.isOverlayMode?.()),
});
const video = atomShell.video;
const danmaku = createDanmaku({ container: $('danmaku-layer'), button: $('danmaku-toggle'), video });
const player = createPlayer({ video, notify: text => notice(text, true), subtitles: async (version, signal) => {
  const response = await fetch(`/api/bilibili/subtitles?room=${encodeURIComponent(room)}&version=${encodeURIComponent(version)}`, { signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]), headers: { 'X-Watch-Request': '1', 'X-Watch-Room': room || '' } });
  if (!response.ok) throw new Error('字幕暂时不可用');
  return response.json();
} });
atomShell.setFullscreen(player.toggleFullscreen);
function notice(text, error = false) { clearTimeout(noticeTimer); $('notice').textContent = text; $('notice').hidden = !text; $('notice').classList.toggle('error', error); if (text && !error) noticeTimer = setTimeout(() => { $('notice').hidden = true; }, 3500); }
const time = value => { const seconds = Math.max(0, Math.floor(value || 0)); return `${Math.floor(seconds / 60).toString().padStart(2, '0')}:${(seconds % 60).toString().padStart(2, '0')}`; };
async function api(url, body) {
  const timeout = url === '/api/media' || url.startsWith('/api/catalog/') ? 45000 : 15000;
  const response = await fetch(url, { method: body === undefined ? 'GET' : 'POST', signal: AbortSignal.timeout(timeout), headers: { 'Content-Type': 'application/json', 'X-Watch-Request': '1', 'X-Watch-Room': room || '' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const result = await response.json();
  if (!response.ok) {
    if (response.status === 401 || (response.status === 403 && room !== 'public')) { video.pause(); enabled = false; }
    throw Object.assign(new Error(result.error || '请求失败'), { status: response.status });
  }
  return result;
}
function attempt(task) { return Promise.resolve().then(task).catch(error => notice(error.message, true)); }
function target() { return state ? state.position + (state.paused || state.buffering ? 0 : Math.max(0, (state.serverTime - state.updatedAt) / 1000 + (performance.now() - receivedAt) / 1000)) : 0; }
function startDelay() {
  if (!state?.media || state.paused) return 0;
  return Math.max(0, state.updatedAt - state.serverTime - (performance.now() - receivedAt));
}
function playbackStatus() {
  const delay = startDelay();
  const text = !state?.media ? '等待选片' : !enabled && !autoplayBlocked ? '等待重新连接'
    : mediaFailed ? '加载失败' : state.ended ? '已播完' : state.paused ? '已暂停'
    : state.buffering ? '等待观众缓冲' : delay > 0 && state.priming ? '服务器预缓冲中'
    : delay > 0 ? Math.ceil(delay / 1000) + ' 秒后同步播放'
    : autoplayBlocked ? '等待加入播放' : video.readyState < 3 ? '本机缓冲中' : '同步播放中';
  const label = $('playback-status');
  if (label.textContent !== text) label.textContent = text;
}
function replayPending() { return [queuedPlayback, inflightPlayback].some(intent => intent?.version === mediaVersion && intent.restart); }
function synchronize({ forceSeek = false } = {}) {
  clearTimeout(prerollTimer);
  if (!state?.media) return;
  const delay = startDelay();
  playbackStatus();
  if (delay > 0) prerollTimer = setTimeout(synchronize, Math.ceil(delay));
  else if (['预缓冲中', '服务器预缓冲中'].includes($('connection').textContent)) {
    $('connection').textContent = state.paused ? '已暂停' : '同步播放中';
    updateJoin();
  }
  if (forceSeek) pendingSeek = true;
  // An older room snapshot must not seek a requested replay back to the ending.
  if (replayPending()) return;
  if (state.paused || state.buffering || delay > 0) video.pause();
  if (video.readyState < 1 || locallySeeking || atomShell.gestures?.boosting) return;
  const goal = Math.min(target(), Number.isFinite(video.duration) ? video.duration : Infinity);
  const drift = Math.abs(video.currentTime - goal);
  // A stalled decoder needs time to fill its buffer. Repeated clock corrections discard that work.
  const canCorrect = state.paused || state.buffering || (!video.paused && video.played?.length > 0 && !video.seeking && video.readyState >= 3);
  const tolerance = state.cinema && !state.paused ? state.cinema.driftSeconds : 1.2;
  if (pendingSeek || (!applying && canCorrect && drift > tolerance)) {
    if (drift > 0.05) video.currentTime = goal;
    pendingSeek = false;
  }
  if (!applying && !state.paused && !state.buffering && !delay && enabled && video.paused && !video.ended) void playLocal();
}
async function playLocal({ manual = false } = {}) {
  if (startDelay() > 0) return;
  applying = true; const attempt = ++playAttempt; const generation = sourceGeneration;
  const current = () => generation === sourceGeneration && attempt === playAttempt;
  try { await video.play(); }
  catch (error) {
    if (!current() || (state?.paused && !manual) || error.name !== 'NotAllowedError') return;
    // Autoplay policy may allow silent playback even when audible play is blocked.
    if (!video.muted) {
      video.muted = true; autoMuted = true; $('unmute').hidden = false;
      try { await video.play(); return; }
      catch (retryError) { if (!current() || retryError.name !== 'NotAllowedError') return; }
    }
    if (current()) { autoplayBlocked = true; enabled = false; $('join').hidden = false; }
  } finally {
    if (current()) { applying = false; if (state?.paused || !enabled) video.pause(); updateJoin(); }
  }
}
function loadMedia(source, { preserve = false } = {}) {
  atomShell.gestures?.cancel();
  clearTimeout(startupTimer); armStartup = undefined;
  const generation = ++sourceGeneration; activeSource = source; playAttempt += 1; applying = false;
  mediaFailed = false; waitSince = undefined;
  pendingSeek = Boolean(source); if (!preserve) queuedPlayback = undefined;
  clearTimeout(seekTimer); seekSequence += 1; seekDragging = false; locallySeeking = false; danmaku.clear(); atomShell.reset();
  playbackStatus();
  video.onerror = null; $('seek').value = String(Math.max(0, target()));
  hls?.destroy(); hls = null; dash?.reset(); dash = null; video.pause(); video.removeAttribute('src');
  player.begin(state?.media, mediaVersion, { preserve }); video.load(); $('empty').hidden = !!source;
  if (!source) return;
  const failed = () => {
    if (generation !== sourceGeneration || source !== activeSource) return;
    clearTimeout(startupTimer); armStartup = undefined;
    const fallback = state?.media?.fallbackUrl;
    if (!fallbackUsed && state?.media?.playbackMode === 'direct' && fallback && fallback !== source && new URL(fallback, location.origin).origin === location.origin) {
      fallbackUsed = true; loadMedia(fallback, { preserve: true }); notice('已自动调整播放方式，正在重新加载…'); return;
    }
    mediaFailed = true;
    player.fail('影片暂时无法加载，请重试或更换片源。');
  };
  const kind = state.media.kind;
  void loadMediaEngine(kind, video).then(() => {
    if (generation !== sourceGeneration) return;
    if (kind === 'dash') {
      if (typeof dashjs === 'undefined') { player.fail('播放器未就绪，请刷新后重试。'); return; }
      const instance = dashjs.MediaPlayer().create(); dash = instance;
      instance.updateSettings({ streaming: { buffer: {
        bufferTimeDefault: 90, bufferTimeAtTopQuality: 90, bufferTimeAtTopQualityLongForm: 120, bufferToKeep: 30,
      } } });
      player.attachDash(instance, dashjs.MediaPlayer.events);
      instance.on(dashjs.MediaPlayer.events.ERROR, event => { if (event.error) failed(); });
      instance.initialize(video, source, false, target());
    } else if (kind === 'hls' && typeof Hls !== 'undefined' && Hls.isSupported()) {
      const instance = new Hls({ maxBufferLength: 90, maxMaxBufferLength: 120, backBufferLength: 30 }); hls = instance;
      player.attachHls(instance, Hls.Events); instance.loadSource(source); instance.attachMedia(video);
      instance.on(Hls.Events.ERROR, (_event, data) => { if (data.fatal) failed(); });
    } else video.src = source;
    video.onerror = () => { if (video.error) failed(); };
    // Engine scripts have their own deadline. Start timing the CDN only after attachment.
    if (generation !== sourceGeneration) return;
    armStartup = () => {
      clearTimeout(startupTimer);
      startupTimer = setTimeout(() => {
        if (!autoplayBlocked && (video.readyState < 2 || (!state.paused && !video.ended && !video.played.length))) failed();
      }, (!fallbackUsed && state.media.fallbackUrl ? 15000 : 30000) + startDelay());
    };
    armStartup();
  }).catch(error => {
    if (generation === sourceGeneration) { mediaFailed = true; player.fail(error.message || '播放组件加载失败，请重试。'); notice(error.message || '播放组件加载失败，请重试。', true); }
  });
}
function renderViewers(next) {
  const pill = $('viewers-pill'); const overlay = $('overlay-viewers');
  if (!pill) return;
  const list = Array.isArray(next?.viewers) && next.viewers.length ? next.viewers : next?.user?.name ? [next.user] : [];
  const sig = JSON.stringify([list.map(v => [v.id, v.name]), next?.user?.id]);
  if (sig === viewerSignature) return;
  viewerSignature = sig;
  pill.hidden = !list.length;
  if (overlay) overlay.hidden = !list.length;
  if (!list.length) return;
  const selfId = next?.user?.id;
  const others = list.filter(v => v.id !== selfId);
  const avatars = $('viewers-avatars');
  if (avatars) {
    avatars.replaceChildren();
    list.slice(0, 4).forEach(viewer => {
      const chip = document.createElement('span');
      chip.className = `viewer-avatar${viewer.id === selfId ? ' self' : ''}`;
      chip.textContent = Array.from(viewer.name || '?')[0] || '·';
      chip.title = viewer.id === selfId ? `${viewer.name}（你）` : viewer.name;
      avatars.append(chip);
    });
  }
  const summary = $('viewers-summary');
  if (summary) {
    if (!others.length) summary.textContent = '仅自己';
    else if (others.length === 1) summary.textContent = `${others[0].name} 在看`;
    else summary.textContent = `${others[0].name} 等 ${list.length} 人`;
  }
  if (overlay) {
    overlay.textContent = !others.length ? '仅自己' : others.length === 1 ? `${others[0].name} 在看` : `${list.length} 人`;
  }
}
function updateUnreadUi() {
  const dot = $('chat-unread-dot'); const mobileDot = $('mobile-chat-badge'); const label = $('toggle-chat-label');
  const hasUnread = unreadCount > 0;
  if (dot) dot.hidden = !hasUnread;
  if (mobileDot) mobileDot.hidden = !hasUnread;
  if (label) {
    if (chatCollapsed) label.textContent = hasUnread ? (lastUnreadPreview || `展开聊天 (${unreadCount})`) : '展开聊天';
    else label.textContent = '收起聊天';
  }
}
function clearUnread() {
  unreadCount = 0; lastUnreadPreview = '';
  updateUnreadUi();
}
function setChatCollapsed(collapsed) {
  chatCollapsed = Boolean(collapsed);
  $('cinema-layout').setAttribute('data-chat', chatCollapsed ? 'collapsed' : 'open');
  $('toggle-chat')?.setAttribute('aria-expanded', String(!chatCollapsed));
  if (!chatCollapsed) {
    clearUnread();
    const list = $('messages');
    if (list) list.scrollTop = list.scrollHeight;
  } else {
    updateUnreadUi();
  }
}
function receive(next) {
  if (state && (next.revision < state.revision ||
      (next.revision === state.revision && next.serverTime < state.serverTime))) return;
  const timelineChanged = state && next.revision > state.revision && next.mediaVersion === state.mediaVersion &&
    (((next.paused || !state.paused) && next.position !== state.position) ||
      next.position < state.position || (state.ended && !next.ended));
  if (timelineChanged || (state?.canControl && !next.canControl) || (state && next.paused !== state.paused) ||
      (atomShell.gestures?.boosting && (next.buffering || next.ended))) {
    atomShell.gestures?.cancel();
  }
  state = next; receivedAt = performance.now();
  if (!next.canControl || !next.media) queuedPlayback = undefined;
  if (!next.canControl && locallySeeking) {
    clearTimeout(seekTimer); seekSequence += 1; seekDragging = false; locallySeeking = false;
  }
  $('identity').textContent = next.user.name;
  $('logout').hidden = !!next.user.guest;
  $('manage').hidden = !!next.cinema && !next.user.admin;
  if (next.publicEnabled !== undefined && $('public-link')) $('public-link').hidden = !!next.cinema || !next.publicEnabled;
  if (next.cinema) {
    document.title = next.cinema.name + ' · Fiora Watch';
    $('chat-title').textContent = next.cinema.name;
    $('chat-title').title = next.cinema.name;
    $('audience-button').hidden = false;
    $('comment').disabled = !next.cinema.canChat;
    $('comment').placeholder = next.cinema.canChat ? '发条公共消息…' : '当前仅可观看';
    $('send-comment').disabled = sending || !next.cinema.canChat;
    $('online-panel').hidden = !!next.user.guest;
    next.viewers = audience;
    if (($('cinema-announcement')?.textContent || '') !== next.cinema.announcement) renderMessages(publicMessages, true);
  }
  const connText = !next.media ? '等待选片' : next.paused ? '已暂停' : next.priming ? '服务器预缓冲中' : next.buffering ? '等待观众缓冲' : startDelay() > 0 ? '预缓冲中' : '同步播放中';
  $('connection').textContent = connText;
  if ($('connection').dataset) $('connection').dataset.state = !next.media ? 'idle' : next.paused ? 'paused' : startDelay() > 0 ? 'preroll' : 'playing';
  $('choose-source').hidden = !next.canControl;
  $('toggle-source').hidden = !next.canControl && (!next.cinema || next.user.guest);
  $('empty-title').textContent = next.canControl ? '今天看什么？' : '等待选片';
  $('empty-hint').textContent = next.canControl ? '搜索片名，或粘贴视频链接。' : '选好影片后，这里会自动开始播放。';
  updateSourceButton();
  $('movie-meta').hidden = !next.media;
  const movieTitle = next.media?.title || '尚未选择影片';
  $('title').textContent = movieTitle; $('title').title = movieTitle;
  if ($('overlay-title')) $('overlay-title').textContent = movieTitle;
  playbackStatus();
  renderViewers(next);
  $('back-to-fiora').href = next.fioraUrl;
  $('toggle').setAttribute('aria-label', next.paused ? '播放' : '暂停');
  $('toggle').classList?.toggle?.('is-playing', !next.paused);
  $('toggle').disabled = $('seek').disabled = !next.canControl || !next.media;
  atomShell.update(next);
  renderEpisodes();
  discovery.refresh();
  const source = next.media?.url || '';
  if (source !== currentMedia || (next.mediaVersion || 0) !== mediaVersion) {
    currentMedia = source; mediaVersion = next.mediaVersion || 0; fallbackUsed = false; notice(''); video.poster = next.media?.cover || '';
    locallySeeking = false; loadMedia(source);
  }
  synchronize({ forceSeek: Boolean(timelineChanged) });
  updateJoin();
}
function updateJoin() {
  const waitingForGesture = !state?.canControl && video.paused && video.readyState < 2 && !applying;
  $('join').hidden = !state?.media || state.paused || startDelay() > 0 || (enabled && !waitingForGesture);
}
async function action(action, extra = {}) {
  if (controlBusy || !state?.canControl || !state.media || episodeBusy) return false;
  controlBusy = true;
  try { await api('/api/control', { action, revision: state.revision, mediaVersion, ...extra }); receive(await api('/api/state')); return true; }
  catch (error) { receive(await api('/api/state')); throw error; }
  finally { controlBusy = false; void drainPlayback(); }
}
function effectivePaused() {
  return queuedPlayback?.paused ?? (inflightPlayback?.version === mediaVersion ? inflightPlayback.paused : state?.paused);
}
async function drainPlayback() {
  if (drainingPlayback || controlBusy) return;
  drainingPlayback = true;
  try {
    while (queuedPlayback) {
      const intent = queuedPlayback; queuedPlayback = undefined;
      if (intent.version !== mediaVersion || !state?.canControl || !state.media || episodeBusy) continue;
      inflightPlayback = intent;
      if (intent.restart || intent.paused !== state.paused) await action(intent.paused ? 'pause' : 'play', intent.restart ? { restart: true } : {});
      inflightPlayback = undefined;
      synchronize();
    }
  } catch (error) { notice(error.message, true); }
  finally { inflightPlayback = undefined; drainingPlayback = false; synchronize(); if (queuedPlayback) void drainPlayback(); }
}
function queuePlayback(command) {
  if (!state?.media || episodeBusy) return;
  if (!state.canControl) {
    if (!state.paused && (video.paused || !enabled)) void unlock();
    else notice('当前房间由房主或管理员控制播放');
    return;
  }
  const finished = Boolean(state.ended || video.ended);
  const paused = command === 'toggle' ? finished && !replayPending() ? false : !effectivePaused() : command === 'pause';
  const restart = !paused && (finished || replayPending());
  queuedPlayback = { paused, restart, version: mediaVersion };
  if (restart && video.readyState >= 1) video.currentTime = 0;
  if (!paused) void unlock({ start: true });
  void drainPlayback();
}
function unlock({ start = false } = {}) {
  enabled = true; autoplayBlocked = false; $('join').hidden = true;
  armStartup?.();
  if (autoMuted) { video.muted = false; autoMuted = false; $('unmute').hidden = true; }
  if (state?.paused && !start) return Promise.resolve();
  return playLocal({ manual: start });
}
function togglePlayback() {
  queuePlayback('toggle');
}
function requestPlayerControl(command, position) {
  if (command === 'boost-cancel') { pendingSeek = true; return; }
  if (!state?.media || !activeSource || episodeBusy) return;
  if (['toggle', 'play', 'pause'].includes(command)) { queuePlayback(command); return; }
  if (!state.canControl) return;
  if (command === 'seek-start') {
    if (video.readyState < 1) return;
    clearTimeout(seekTimer); seekSequence += 1; seekDragging = true; locallySeeking = true;
    return;
  }
  if (command === 'seek-cancel') {
    if (seekDragging) { seekDragging = false; locallySeeking = false; synchronize(); }
    return;
  }
  if (command === 'seek') {
    if (!Number.isFinite(position) || video.readyState < 1) return;
    const generation = sourceGeneration; const sequence = ++seekSequence;
    const value = Math.max(0, Math.min(position, Number.isFinite(video.duration) ? video.duration : position));
    clearTimeout(seekTimer); seekDragging = false; locallySeeking = true;
    // Keep the released handle at the user's destination while the room confirms it.
    if (video.currentTime !== value) video.currentTime = value;
    const commit = () => {
      if (generation !== sourceGeneration || sequence !== seekSequence) return;
      if (controlBusy) { seekTimer = setTimeout(commit, 100); return; }
      attempt(async () => {
        let success = false;
        try { success = await action('seek', { position: value }); }
        finally {
          // An earlier response must never release a newer drag or seek.
          if (generation === sourceGeneration && sequence === seekSequence) {
            locallySeeking = false;
            // The local seek already started on release. Preserve its buffered frames on acknowledgement.
            if (success && state.position === value && Math.abs(video.currentTime - target()) <= 1.2) pendingSeek = false;
            synchronize();
          }
        }
      });
    };
    seekTimer = setTimeout(commit, 100);
    return;
  }
}
$('join').onclick = () => state?.canControl && state.paused ? togglePlayback() : unlock();
$('unmute').onclick = () => { video.muted = false; autoMuted = false; $('unmute').hidden = true; if (!state?.paused && video.paused) void unlock(); };
const volume = $('volume');
let preferredVolume = 0.8;
try {
  const saved = localStorage.getItem('watch.volume');
  const value = Number(saved);
  if (saved?.trim() && Number.isFinite(value) && value >= 0 && value <= 1) preferredVolume = value;
} catch { /* Storage may be unavailable in private browsing. */ }
video.volume = preferredVolume;
function updateVolume() {
  volume.value = String(video.muted ? 0 : video.volume);
  $('mute-toggle')?.setAttribute('aria-label', video.muted || video.volume === 0 ? '取消静音' : '静音');
  $('mute-toggle')?.classList?.toggle?.('muted', Boolean(video.muted || video.volume === 0));
  if (!video.muted) { autoMuted = false; $('unmute').hidden = true; }
}
video.addEventListener('volumechange', updateVolume);
if ($('mute-toggle')) $('mute-toggle').onclick = () => {
  if (video.muted || video.volume === 0) { video.muted = false; if (video.volume === 0) video.volume = preferredVolume || 0.8; }
  else video.muted = true;
};
volume.oninput = () => {
  preferredVolume = Number(volume.value);
  video.volume = preferredVolume;
  try { localStorage.setItem('watch.volume', String(preferredVolume)); } catch {}
  if (video.volume > 0) video.muted = false;
};
updateVolume();
$('toggle').onclick = togglePlayback;
if (!atomShell.active) video.addEventListener('click', () => {
  if (player.isOverlayMode?.()) player.toggleOverlay?.();
  else togglePlayback();
});
function adjacentEpisode(direction) {
  const episodes = state?.media?.episodes || []; const index = state?.media?.episodeIndex || 0;
  const next = index + direction;
  return episodes[next] && episodes[next].group === episodes[index]?.group ? next : -1;
}
$('previous-episode').onclick = () => attempt(() => selectEpisode(adjacentEpisode(-1)));
$('next-episode').onclick = () => attempt(() => selectEpisode(adjacentEpisode(1)));
function showRoomPanel(panel) {
  $('cinema-layout').setAttribute('data-panel', panel);
  $('show-chat').setAttribute('aria-pressed', String(panel === 'chat'));
  $('show-episodes').setAttribute('aria-pressed', String(panel === 'episodes'));
  if (panel === 'chat' && !chatCollapsed) clearUnread();
}
$('show-chat').onclick = () => {
  if (chatCollapsed) setChatCollapsed(false);
  showRoomPanel('chat');
  const list = $('messages');
  list.scrollTop = list.scrollHeight;
};
$('show-episodes').onclick = () => showRoomPanel('episodes');
if ($('toggle-chat')) $('toggle-chat').onclick = () => setChatCollapsed(!chatCollapsed);
if ($('collapse-chat')) $('collapse-chat').onclick = () => setChatCollapsed(true);
if ($('quick-episodes')) $('quick-episodes').onclick = () => {
  if (typeof window !== 'undefined' && window.matchMedia?.('(max-width: 760px)')?.matches) {
    showRoomPanel('episodes');
    $('episode-panel')?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  } else {
    $('episode-panel')?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  }
};
function renderEpisodes() {
  const episodes = state?.media?.episodes || []; const index = state?.media?.episodeIndex || 0;
  $('episode-panel').hidden = $('room-panel-switch').hidden = !episodes.length;
  if ($('quick-episodes')) $('quick-episodes').hidden = !episodes.length;
  if ($('movie-episode-badge')) $('movie-episode-badge').hidden = !episodes.length;
  if (episodes.length) {
    const epBadgeText = `第 ${index + 1}/${episodes.length} 集`;
    if ($('movie-episode-badge')) $('movie-episode-badge').textContent = epBadgeText;
    if ($('quick-episodes')) $('quick-episodes').textContent = `选集 ${index + 1}/${episodes.length}`;
    if ($('mobile-episode-total')) $('mobile-episode-total').textContent = `(${episodes.length})`;
  }
  if (!episodes.length) showRoomPanel('chat');
  $('episode-panel').setAttribute('aria-busy', String(episodeBusy));
  const groupCount = new Set(episodes.map(episode => episode.group || '')).size;
  const groupEpisodes = episodes.filter(episode => episode.group === episodes[index]?.group).length;
  $('episode-count').textContent = groupCount > 1 ? `${groupEpisodes} 集 · ${groupCount} 条线路` : `${episodes.length}`;
  $('previous-episode').disabled = episodeBusy || !state?.canControl || adjacentEpisode(-1) < 0;
  $('next-episode').disabled = episodeBusy || !state?.canControl || adjacentEpisode(1) < 0;
  const signature = JSON.stringify([episodes, index, state?.canControl, episodeBusy]);
  if (signature === episodeSignature) return; episodeSignature = signature;
  $('episodes').replaceChildren();
  let previousGroup;
  episodes.forEach((episode, position) => {
    if (episode.group && episode.group !== previousGroup) { const heading = document.createElement('div'); heading.className = 'episode-group'; heading.textContent = episode.group; $('episodes').append(heading); previousGroup = episode.group; }
    const button = document.createElement('button'); button.textContent = episode.title || `第 ${position + 1} 集`;
    button.className = position === index ? 'episode active' : 'episode'; button.title = episode.group ? `${episode.group} · ${button.textContent}` : button.textContent;
    button.setAttribute('aria-current', position === index ? 'true' : 'false');
    button.disabled = episodeBusy || !state.canControl || position === index;
    button.onclick = () => attempt(() => selectEpisode(position)); $('episodes').append(button);
  });
}
async function selectMedia(media) {
  if (state?.cinema && !state.canControl && !state.user.guest && media.mode === 'enqueue') {
    await api('/api/chat', { content: '想看：' + media.url, requestId: crypto.randomUUID() });
    return { warning: '已将点片请求发送到公共聊天' };
  }
  if (media.mode === 'enqueue' && state?.canControl) {
    const result = await api('/api/media', media);
    receive(await api('/api/state'));
    return result;
  }
  if (!state?.canControl || episodeBusy || controlBusy) return;
  episodeBusy = true; renderEpisodes();
  try {
    const result = await api('/api/media', { ...media, revision: state.revision });
    receive(await api('/api/state'));
    $('online-panel').open = false;
    return result;
  } catch (error) {
    try { receive(await api('/api/state')); } catch { /* Report the selection error. */ }
    throw error;
  }
  finally { episodeBusy = false; renderEpisodes(); }
}
async function selectEpisode(index) {
  const episode = state?.media?.episodes?.[index];
  if (!episode || index === state.media.episodeIndex) return;
  const result = await selectMedia({ mode: 'online', url: episode.url });
  if (result?.warning) notice(result.warning, true);
}
$('seek').oninput = () => requestPlayerControl('seek-start');
$('seek').onchange = event => requestPlayerControl('seek', Number(event.target.value));
$('seek').onblur = () => requestPlayerControl('seek-cancel');
$('retry-player').onclick = () => { if (state?.media) { notice(''); loadMedia(fallbackUsed ? state.media.fallbackUrl : currentMedia, { preserve: true }); } };
video.addEventListener('loadedmetadata', synchronize); video.addEventListener('canplay', synchronize);
function renderTimeline() {
  const hasDuration = Number.isFinite(video.duration);
  const value = `${time(video.currentTime)} / ${time(hasDuration ? video.duration : 0)}`;
  if ($('time').textContent !== value) $('time').textContent = value;
  if (!hasDuration) return;
  const seek = $('seek');
  if (seek.max !== String(video.duration)) seek.max = String(video.duration);
  if (!locallySeeking && document.activeElement !== seek) seek.value = String(video.currentTime);
}
video.addEventListener('loadedmetadata', renderTimeline);
video.addEventListener('timeupdate', renderTimeline);
for (const event of ['loadeddata', 'canplay', 'playing']) video.addEventListener(event, () => {
  if (video.readyState >= 2 && (event === 'playing' || state?.paused)) { clearTimeout(startupTimer); armStartup = undefined; }
  updateJoin();
});
video.addEventListener('ended', () => {
  if (!video.ended || !state?.canControl || state.paused || replayPending()) return;
  // Capture both versions now; a delayed ending must never pause a newer replay.
  const extra = { position: video.duration, revision: state.revision, mediaVersion };
  attempt(() => action('ended', extra));
});
const messageClock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' });
const decodeText = value => String(value || '').replace(/&(?:lt|gt|amp|quot|#39);/g, entity => ({ '&lt;': '<', '&gt;': '>', '&amp;': '&', '&quot;': '"', '&#39;': "'" })[entity]);
function renderMessages(messages, force = false, append = false) {
  const signature = state?.cinema ? messages.at(-1)?.id : JSON.stringify(messages);
  if (!force && signature === lastMessages && !scrollAfterSend) return;
  const list = $('messages'); const nearBottom = lastMessages === '' || list.scrollHeight - list.scrollTop - list.clientHeight < 64;
  const oldScroll = list.scrollTop; lastMessages = signature;
  if (append && list.querySelector('.chat-message')) {
    if (list.childElementCount >= 200 + (state.cinema?.announcement ? 1 : 0)) list.querySelector('.chat-message').remove();
  } else {
    append = false;
    list.replaceChildren();
    if (state?.cinema?.announcement) {
      const note = document.createElement('p');
      note.id = 'cinema-announcement'; note.textContent = state.cinema.announcement; list.append(note);
    }
  }
  if (!messages.length) { const empty = document.createElement('div'); empty.className = 'chat-empty'; empty.textContent = '还没有人发言'; list.append(empty); }
  let prevId = ''; let prevTime = 0;
  if (append && messages.length > 1) {
    prevId = messages.at(-2).user.id; prevTime = new Date(messages.at(-2).createdAt).getTime();
  }
  for (const message of append ? messages.slice(-1) : messages) {
    const msgTime = new Date(message.createdAt).getTime() || 0;
    const grouped = prevId === message.user.id && Math.abs(msgTime - prevTime) < 180000;
    prevId = message.user.id; prevTime = msgTime;
    const row = document.createElement('div'); row.className = `chat-message${message.user.id === state.user.id ? ' self' : ''}${message.deleted ? ' deleted' : ''}${grouped ? ' grouped' : ''}`;
    const avatar = document.createElement('div'); avatar.className = 'avatar'; avatar.textContent = Array.from(message.user.name)[0] || '·';
    const main = document.createElement('div'); main.className = 'message-main';
    const byline = document.createElement('div'); byline.className = 'message-byline';
    byline.textContent = message.user.name + (message.user.admin ? ' · 管理员' : '');
    const stamp = document.createElement('time'); stamp.textContent = messageClock.format(msgTime); byline.append(stamp);
    const bubble = document.createElement('div'); bubble.className = 'bubble'; bubble.textContent = message.deleted ? '消息已撤回' : state?.cinema ? message.content : decodeText(message.content);
    main.append(byline, bubble); row.append(avatar, main); list.append(row);
  }
  list.scrollTop = nearBottom || scrollAfterSend ? list.scrollHeight : oldScroll; scrollAfterSend = false;
}
function trackUnread(messages) {
  if (!Array.isArray(messages)) return;
  const compactPanelHidden = typeof window !== 'undefined' && window.matchMedia?.('(max-width: 760px)')?.matches && $('cinema-layout')?.getAttribute?.('data-panel') === 'episodes';
  const hiddenFromView = chatCollapsed || compactPanelHidden;
  let newIncoming = 0; let latest = null;
  for (const msg of messages) {
    if (!msg?.id) continue;
    const isNew = chatSeeded && !seenChatIds.has(msg.id);
    seenChatIds.add(msg.id);
    if (isNew && !msg.deleted && msg.user?.id !== state?.user?.id) {
      newIncoming += 1;
      latest = msg;
    }
  }
  while (seenChatIds.size > 500) seenChatIds.delete(seenChatIds.values().next().value);
  chatSeeded = true;
  if (!hiddenFromView) {
    if (unreadCount > 0) clearUnread();
    return;
  }
  if (newIncoming > 0 && latest) {
    unreadCount += newIncoming;
    const snippet = Array.from(decodeText(latest.content).replace(/\s+/g, ' ').trim()).slice(0, 14).join('');
    lastUnreadPreview = `${latest.user?.name || '朋友'}: ${snippet}${latest.content?.length > 14 ? '…' : ''}`;
    updateUnreadUi();
  }
}
function showAudience() {
  const list = $('audience-list');
  list.replaceChildren();
  for (const person of audience) {
    const row = document.createElement('div');
    const label = document.createElement('span');
    label.textContent = person.name + (person.admin ? ' · 管理员' : person.host ? ' · 主持' : '') + (person.muted ? ' · 已禁言' : '');
    row.append(label);
    function button(title, action) {
      const node = document.createElement('button');
      node.className = 'quiet'; node.textContent = title;
      node.onclick = async () => {
        if (action === 'kick' && !confirm('将该观众移出公共放映室？')) return;
        try {
          await api('/api/public/moderate', { id: person.id, action });
          $('moderation-status').textContent = '';
        } catch (error) { $('moderation-status').textContent = error.message; }
      };
      row.append(node);
    }
    if (state.user.admin && !person.admin) {
      if (!person.guest && !state.cinema.memberControl) button(person.host ? '收回主持' : '设为主持', person.host ? 'revoke' : 'host');
      button(person.muted ? '解除禁言' : '禁言', person.muted ? 'unmute' : 'mute');
      button('移出', 'kick');
    }
    list.append(row);
  }
}
function bindCinema(stream) {
  $('audience-button').onclick = () => { showAudience(); $('audience').showModal(); };
  stream.addEventListener('audience', event => {
    audience = JSON.parse(event.data);
    $('audience-button').textContent = audience.length + ' 人在线';
    renderViewers({ ...state, viewers: audience });
    if ($('audience').open) showAudience();
  });
  stream.addEventListener('history', event => {
    publicMessages = JSON.parse(event.data);
    danmaku.ingest(publicMessages, state.user.id);
    trackUnread(publicMessages);
    renderMessages(publicMessages, true);
  });
  stream.addEventListener('comment', event => {
    const message = JSON.parse(event.data);
    publicMessages.push(message);
    if (publicMessages.length > 200) publicMessages.shift();
    danmaku.ingest([message], state.user.id);
    trackUnread([message]);
    if (message.user.id === state.user.id) scrollAfterSend = true;
    renderMessages(publicMessages, false, true);
  });
  stream.addEventListener('clock', event => {
    const now = Number(event.data);
    if (now >= state.serverTime) { state.serverTime = now; receivedAt = performance.now(); }
  });
  stream.addEventListener('closed', () => {
    stream.close(); enabled = false; video.pause(); location.replace('/');
  });
}
let chatTimer;
let chatRevision = '';
let lastFullChat = 0;
let chatRetryMs = 0;
function scheduleChat() {
  clearTimeout(chatTimer);
  chatTimer = setTimeout(refreshChat, Math.max(document.hidden ? 15000 : 2000, chatRetryMs));
}
async function refreshChat() {
  if (!state || state.cinema || chatBusy) return;
  clearTimeout(chatTimer);
  chatBusy = true;
  try {
    // Refresh profiles periodically even when the recent messages have not changed.
    const revision = Date.now() - lastFullChat < 60000 ? chatRevision : '';
    const result = await api(`/api/chat?revision=${revision}`);
    if (!result.unchanged) {
      chatRevision = /^[a-f0-9]{64}$/.test(result.revision || '') ? result.revision : '';
      lastFullChat = Date.now();
      danmaku.ingest(result.messages, state.user.id); trackUnread(result.messages); renderMessages(result.messages);
    }
    chatRetryMs = 0;
    $('chat-status').textContent = ''; $('chat-error').hidden = true;
    $('comment').disabled = false; $('send-comment').disabled = sending;
  } catch (error) {
    chatRetryMs = [401, 403, 409].includes(error.status) ? 30000 : Math.min(15000, Math.max(4000, chatRetryMs * 2));
    $('chat-status').textContent = '未连接'; $('chat-error').hidden = false; $('chat-error').textContent = error.message;
    if ([401, 403, 409].includes(error.status)) { $('comment').disabled = true; $('send-comment').disabled = true; }
  } finally { chatBusy = false; scheduleChat(); }
}
function autoSizeComment() {
  const field = $('comment');
  if (!field?.style) return;
  field.style.height = 'auto';
  field.style.height = `${Math.min(96, Math.max(32, field.scrollHeight))}px`;
}
if ($('comment')) $('comment').oninput = autoSizeComment;
$('comment-form').onsubmit = async event => {
  event.preventDefault(); const text = $('comment').value.trim(); if (!text || sending || !state) return;
  if (!pendingSend || pendingSend.text !== text) pendingSend = { text, id: crypto.randomUUID() };
  sending = true; $('send-comment').disabled = true;
  try {
    await api('/api/chat', { content: text, requestId: pendingSend.id });
    pendingSend = null; if ($('comment').value.trim() === text) { $('comment').value = ''; autoSizeComment(); }
    if (!state.cinema) { scrollAfterSend = true; await refreshChat(); }
    else { $('chat-error').hidden = true; $('messages').scrollTop = $('messages').scrollHeight; }
  } catch (error) { $('chat-error').textContent = error.message; $('chat-error').hidden = false; }
  finally { sending = false; $('send-comment').disabled = $('comment').disabled; }
};
$('comment').onkeydown = event => { if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); $('comment-form').requestSubmit(); } };
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  const syncViewport = () => {
    const isPortraitMobile = window.matchMedia?.('(max-width: 760px) and (orientation: portrait), (max-width: 760px) and (min-height: 460px)')?.matches;
    const vv = window.visualViewport;
    if (vv) document.documentElement?.style?.setProperty?.('--vvh', `${Math.round(vv.height)}px`);
    const focused = document.activeElement === $('comment');
    const kb = Boolean(isPortraitMobile && focused);
    document.body?.classList?.toggle?.('keyboard-open', kb);
    if (kb) {
      const list = $('messages');
      if (list) list.scrollTop = list.scrollHeight;
      window.scrollTo?.(0, 0);
    }
  };
  window.visualViewport?.addEventListener?.('resize', syncViewport);
  window.visualViewport?.addEventListener?.('scroll', syncViewport);
  window.addEventListener?.('resize', syncViewport);
  $('comment')?.addEventListener?.('focus', syncViewport);
  $('comment')?.addEventListener?.('blur', () => document.body.classList.remove('keyboard-open'));
}
$('logout').onclick = () => attempt(async () => { await api('/api/logout', {}); events?.close(); location.replace('/'); });
setInterval(synchronize, 1000);
setInterval(reportBuffering, 1000);
video.addEventListener('canplay', reportBuffering);
document.addEventListener?.('visibilitychange', () => {
  if (!state || state.cinema) return;
  if (document.hidden) scheduleChat();
  else void refreshChat();
});
function updateSourceButton() {
  const open = $('online-panel').open;
  $('toggle-source').textContent = open ? '收起选片' : !state?.canControl ? '点片' : state.media ? '换片' : '选片';
  $('toggle-source').setAttribute('aria-expanded', String(!!open));
}
export async function startRoom(roomId, inviteSource) {
  room = roomId;
  $('home').href = room === 'public' ? '/' : `/room/${room}`;
  $('manage').href = `/room/${room}/manage`;
  const discoveryPanel = $('online-panel');
  const toggleSource = $('toggle-source');
  function setSourcePanel(open) {
    discoveryPanel.open = open;
    updateSourceButton();
    if (open) {
      if (window.matchMedia('(max-width: 760px)').matches) showRoomPanel('chat');
      discoveryPanel.scrollIntoView({ block: 'nearest' });
      $('search').focus({ preventScroll: true });
    } else toggleSource.focus();
  }
  toggleSource.onclick = () => setSourcePanel(!discoveryPanel.open);
  $('choose-source').onclick = event => { event.preventDefault(); setSourcePanel(true); };
  discoveryPanel.addEventListener('toggle', updateSourceButton);
  discoveryPanel.addEventListener('keydown', event => {
    if (event.key === 'Escape' && discoveryPanel.open) setSourcePanel(false);
  });
  discovery.setSource(inviteSource || sessionStorage.getItem(`watch-source:${room}`) || '');
  receive(await api('/api/state')); void refreshChat();
  discoveryPanel.hidden = !!state.user.guest;
  if (!atomShell.active) notice('已使用基础播放器，刷新可重试。', true);
  bufferClient = crypto.randomUUID();
  events = new EventSource(`/api/events?room=${encodeURIComponent(room)}&client=${bufferClient}`);
  if (state.cinema) bindCinema(events);
  let disconnectTimer;
  events.onopen = () => { $('connection').textContent = '正在同步'; };
  events.onmessage = event => {
    const next = JSON.parse(event.data);
    clearTimeout(disconnectTimer); disconnectTimer = undefined;
    enabled = !autoplayBlocked; receive(next);
  };
  events.onerror = () => {
    $('connection').textContent = '重新连接中';
    $('connection').dataset.state = 'disconnected';
    const pauseDisconnected = () => { video.pause(); enabled = false; $('join').hidden = !state?.media; };
    if (events.readyState === EventSource.CLOSED) {
      clearTimeout(disconnectTimer); pauseDisconnected();
      if (state.cinema) {
        $('connection').textContent = '连接已断开';
        $('comment').disabled = $('send-comment').disabled = true;
        notice('公共放映室连接已结束，请刷新页面重新加入。', true);
      }
    }
    else if (disconnectTimer === undefined) disconnectTimer = setTimeout(pauseDisconnected, 15000);
  };
  if (inviteSource && state.canControl) void attempt(async () => {
    try {
      notice('正在读取邀请片源…');
      await discovery.openInvite(inviteSource);
      notice('');
      sessionStorage.removeItem(`watch-source:${room}`);
    } catch (error) {
      discoveryPanel.open = true;
      throw error;
    }
  });
}
