import { bindVideoGestures } from './video-gestures.js';

// Atom supplies the timeline and desktop controls. Watch owns touch gestures and room state.
export function mountAtomPlayer({ requestControl, canSeek, onTap, isTouchOverlay, document: doc = document }) {
  const shell = doc.getElementById('player-shell');
  const original = doc.getElementById('video');
  const mount = doc.createElement('div'); mount.id = 'atom-mount';
  const screen = original.parentElement;
  const bindTouch = video => bindVideoGestures({ video, screen, requestControl, canSeek, onTap });
  let atom; let fullscreenRequest; let lastPointerType = 'mouse';
  const isFullscreen = () => doc.fullscreenElement === shell || doc.webkitFullscreenElement === shell || shell.classList.contains('web-fullscreen');
  screen.addEventListener('pointerdown', event => { lastPointerType = event.pointerType || 'mouse'; }, true);
  try {
    if (!window.aplayer || !window.lottie) throw new Error('Atom runtime unavailable');
    screen.prepend(mount);
    atom = new window.aplayer({
      id: 'FioraWatch', container: '#atom-mount', lang: 'zh-CN', dark: true,
      color: '#8ab4e8', video: { url: '', type: 'watch', key: '', volume: 0.8, moreAttr: { playsinline: '', preload: 'auto' } },
      control: { button: { volume: false, fullScreen: false, back: false } },
      watchControl: requestControl,
      watchTap: kind => {
        if (kind === 'tap' || lastPointerType !== 'mouse' || isTouchOverlay?.()) onTap?.();
        else requestControl('toggle');
      },
      watchDoubleTap: kind => {
        if (kind === 'tap' || lastPointerType !== 'mouse') requestControl('toggle');
        else fullscreenRequest?.();
      },
      watchFullscreen: () => fullscreenRequest?.(), watchIsFullscreen: isFullscreen,
    });
    const video = atom.player.template.$video;
    original.remove(); video.id = 'video';
    // Only a held gesture may temporarily depart from the shared clock.
    const gestures = bindTouch(video);
    const rate = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'playbackRate');
    Object.defineProperty(video, 'playbackRate', { configurable: true, get() { return rate.get.call(this); }, set() { rate.set.call(this, gestures.boosting ? 3 : 1); } });
    // Room synchronization seeks the native video even while playback is paused.
    // Atom's animation loop only updates its timeline while playing.
    const updateTimeline = () => atom.emit('timeUpdate', video.currentTime, video.duration);
    video.addEventListener('timeupdate', updateTimeline);
    video.addEventListener('seeked', updateTimeline);
    atom.on('destroy', () => {
      video.removeEventListener('timeupdate', updateTimeline);
      video.removeEventListener('seeked', updateTimeline);
    });
    shell.classList.add('uses-atom');
    const updateFullscreen = () => atom.emit('fullScreen', Boolean(isFullscreen()));
    doc.addEventListener('fullscreenchange', updateFullscreen);
    doc.addEventListener('webkitfullscreenchange', updateFullscreen);
    // Touch gestures and desktop controls are both routed through watchControl.
    // Programmatic DASH/HLS actions use the native video and never issue room commands.
    return {
      video, gestures, active: true,
      setFullscreen(handler) { fullscreenRequest = async () => { await handler(); updateFullscreen(); }; },
      reset() { atom.player.error = false; atom.loading = false; atom.player.hover = true; },
      update(state) {
        shell.classList.toggle('room-readonly', !state?.canControl);
      },
    };
  } catch (error) {
    try { atom?.destroy(); } catch { /* Keep native fallback usable after partial initialization. */ }
    mount.remove(); shell.classList.remove('uses-atom');
    if (!original.isConnected) screen.prepend(original);
    console.warn('Atom initialization failed; using Watch controls.', error);
    return { video: original, gestures: bindTouch(original), active: false, setFullscreen() {}, reset() {}, update() {} };
  }
}
