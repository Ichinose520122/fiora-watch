const clock = seconds => [Math.floor(seconds / 60), Math.floor(seconds % 60)]
  .map(value => String(value).padStart(2, '0')).join(':');
const clamp = (n, min, max) => Math.min(max, Math.max(min, n));

// Only the video surface owns these gestures. The timeline and menus keep their own handlers.
export function bindVideoGestures({ video, screen, requestControl, canSeek, onTap }) {
  const doc = video.ownerDocument;
  const hint = doc.getElementById('gesture-hint');
  let touch, holdTimer, tapTimer, lastTap, lastTouchTime = -Infinity;
  let brightness = 1;
  const boosting = () => touch?.mode === 'boost';
  function show(text) {
    hint.textContent = text;
    hint.hidden = !text;
    hint.classList.toggle('fast-forward', boosting());
  }
  function finish(commit) {
    if (!touch) return;
    clearTimeout(holdTimer);
    const { mode, position } = touch;
    touch = undefined;
    show('');
    if (mode === 'boost') {
      video.playbackRate = 1;
      if (video.ended) return; // The room receives its normal ended event.
      if (commit && canSeek() && !video.paused) requestControl('seek', video.currentTime);
      else requestControl('boost-cancel');
    } else if (mode === 'seek' && commit && Number.isFinite(position) && canSeek()) {
      requestControl('seek', position);
    }
  }
  function cancel() {
    clearTimeout(tapTimer);
    lastTap = undefined;
    finish(false);
  }
  screen.addEventListener('pointerdown', event => {
    if (event.pointerType !== 'touch') return;
    if (!event.isPrimary) { cancel(); return; }
    if (event.target !== video) return;
    // Do not let Atom's pan and press recognizers race the same touch.
    event.stopPropagation();
    if (touch) cancel();
    video.setPointerCapture(event.pointerId);
    const rect = video.getBoundingClientRect();
    const rotated = doc.defaultView.getComputedStyle(video).getPropertyValue('--watch-rotated').trim() === '1';
    const width = rotated ? rect.height : rect.width;
    const height = rotated ? rect.width : rect.height;
    const { clientX: x, clientY: y } = event;
    const right = (rotated ? y - rect.top : x - rect.left) > width / 2;
    touch = { id: event.pointerId, start: event.timeStamp, x, y, width, height, rotated, right, mode: 'pending',
      time: video.currentTime, volume: video.muted ? 0 : video.volume, brightness };
    holdTimer = setTimeout(() => {
      if (!canSeek() || video.paused || video.ended || video.readyState < 3) return;
      touch.mode = 'boost';
      video.playbackRate = 3;
      show('3× 快进中');
    }, 450);
  }, true);
  video.addEventListener('pointermove', event => {
    if (!touch || event.pointerId !== touch.id || boosting()) return;
    const x = event.clientX - touch.x, y = event.clientY - touch.y;
    const dx = touch.rotated ? y : x, dy = touch.rotated ? -x : y;
    if (touch.mode === 'pending') {
      if (Math.hypot(dx, dy) < 12) return;
      clearTimeout(holdTimer);
      touch.mode = Math.abs(dx) > Math.abs(dy) ? 'seek' : touch.right ? 'volume' : 'brightness';
    }
    if (touch.mode === 'seek') {
      if (!canSeek() || !Number.isFinite(video.duration)) return;
      const span = Math.min(120, video.duration);
      touch.position = clamp(touch.time + dx / touch.width * span, 0, video.duration);
      show(clock(touch.position) + ' / ' + clock(video.duration));
    } else if (touch.mode === 'volume') {
      const volume = clamp(touch.volume - dy / touch.height, 0, 1);
      try { video.volume = volume; }
      catch { show('请使用设备音量键'); return; }
      if (Math.abs(video.volume - volume) > 0.01) { show('请使用设备音量键'); return; }
      video.muted = video.volume === 0;
      show('音量 ' + Math.round(video.volume * 100) + '%');
    } else {
      brightness = clamp(touch.brightness - dy / touch.height, 0.2, 1.5);
      video.style.filter = brightness === 1 ? '' : 'brightness(' + brightness + ')';
      show('亮度 ' + Math.round(brightness * 100) + '%');
    }
  });
  video.addEventListener('pointerup', event => {
    if (event.pointerType === 'touch') lastTouchTime = event.timeStamp;
    if (!touch || event.pointerId !== touch.id) return;
    if (touch.mode === 'pending' && event.timeStamp - touch.start < 300) {
      const double = lastTap && Math.hypot(lastTap.x - touch.x, lastTap.y - touch.y) < 48;
      clearTimeout(tapTimer);
      if (double) { lastTap = undefined; requestControl('toggle'); }
      else {
        lastTap = touch;
        tapTimer = setTimeout(() => { lastTap = undefined; onTap(); }, 280);
      }
    }
    finish(true);
  });
  for (const name of ['pointercancel', 'lostpointercapture']) video.addEventListener(name, event => {
    if (touch?.id === event.pointerId) cancel();
  });
  screen.addEventListener('click', event => {
    if (event.target === video && (event.pointerType === 'touch' || event.sourceCapabilities?.firesTouchEvents ||
        (!event.pointerType && event.timeStamp - lastTouchTime < 500))) {
      event.stopPropagation();
    }
  }, true);
  video.addEventListener('contextmenu', event => { if (touch) event.preventDefault(); });
  video.addEventListener('pause', () => { if (boosting()) cancel(); });
  video.addEventListener('error', cancel);
  doc.addEventListener('visibilitychange', () => { if (doc.hidden) cancel(); });
  doc.defaultView.addEventListener('blur', cancel);
  doc.defaultView.addEventListener('pagehide', cancel);
  return { get boosting() { return boosting(); }, cancel };
}
