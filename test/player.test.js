import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlayer, qualityLabel, sameOriginTrack } from '../public/player.js';

class Element extends EventTarget {
  constructor(id = '') { super(); this.id = id; this.hidden = true; this.children = []; this.attributes = {}; this.textContent = ''; this.track = { mode: 'disabled', kind: 'subtitles' }; const classes = new Set(); this.classList = { add: x => classes.add(x), remove: x => classes.delete(x), contains: x => classes.has(x), toggle: (x, on = !classes.has(x)) => on ? classes.add(x) : classes.delete(x) }; }
  setAttribute(name, value) { this.attributes[name] = value; }
  replaceChildren(...children) { this.children = children; }
  append(child) { this.children.push(child); child.parent = this; }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); }
  focus() { this.focused = true; }
  closest() { return null; }
  querySelectorAll() { return this.children; }
  querySelector(selector) { return selector === 'button' ? this.children[0] : null; }
}
function fixture(subtitles = async () => ({ subtitles: [] }), view) {
  const elements = new Map(); const doc = new EventTarget();
  doc.defaultView = view;
  doc.getElementById = id => { if (!elements.has(id)) elements.set(id, new Element(id)); return elements.get(id); };
  doc.createElement = () => new Element(); doc.body = new Element();
  const video = new Element('video'); video.textTracks = Object.assign([], { addEventListener() {} }); video.paused = true; video.ended = false;
  const notices = []; const controls = createPlayer({ video, document: doc, subtitles, notify: message => notices.push(message) });
  return { controls, video, elements, get: doc.getElementById, notices, doc };
}
function engine(representations) {
  const listeners = new Map(); const settings = []; const selections = [];
  return {
    on(name, callback) { if (!listeners.has(name)) listeners.set(name, []); listeners.get(name).push(callback); },
    emit(name) { listeners.get(name)?.forEach(callback => callback()); },
    getRepresentationsByType: () => representations,
    getCurrentRepresentationForType: () => representations[0], getTracksFor: () => [], enableText() {},
    updateSettings: value => settings.push(value), setRepresentationForTypeById: (type, id) => selections.push({ type, id }), settings, selections,
  };
}
const events = { STREAM_INITIALIZED: 'ready', REPRESENTATION_SWITCH: 'switch', QUALITY_CHANGE_RENDERED: 'quality', TEXT_TRACKS_ADDED: 'text' };
const flush = () => new Promise(resolve => setImmediate(resolve));

test('only mouse exit hides the timeline after one second, without interrupting a drag', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  const screen = f.get('player-screen');
  const shell = f.get('player-shell');
  const pointer = (type, pointerType = 'mouse') => Object.assign(new Event(type), { pointerType, pointerId: 1 });
  const hidden = () => shell.classList.contains('progress-hidden');

  screen.dispatchEvent(pointer('pointerleave'));
  t.mock.timers.tick(999);
  assert.equal(hidden(), false);
  t.mock.timers.tick(1);
  assert.equal(hidden(), true);
  f.video.dispatchEvent(new Event('playing'));
  assert.equal(hidden(), true);
  screen.dispatchEvent(pointer('pointerenter'));
  assert.equal(hidden(), false);

  screen.closest = () => screen;
  screen.dispatchEvent(pointer('pointerdown'));
  screen.dispatchEvent(pointer('pointerleave'));
  t.mock.timers.tick(1500);
  assert.equal(hidden(), false);
  f.doc.dispatchEvent(pointer('pointerup'));
  t.mock.timers.tick(1000);
  assert.equal(hidden(), true);

  screen.dispatchEvent(pointer('pointerdown', 'touch'));
  screen.dispatchEvent(pointer('pointerleave', 'touch'));
  t.mock.timers.tick(1500);
  assert.equal(hidden(), false);
});

test('brief stalls and buffered seeks do not flash the loading overlay', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(); f.controls.begin({ kind: 'mp4' }, 1);
  f.video.dispatchEvent(new Event('canplay'));
  f.video.dispatchEvent(new Event('seeking')); t.mock.timers.tick(100);
  f.video.dispatchEvent(new Event('seeked')); t.mock.timers.tick(500);
  assert.equal(f.get('player-loading').hidden, true);
  f.video.dispatchEvent(new Event('waiting')); t.mock.timers.tick(400);
  assert.equal(f.get('player-loading').hidden, false);
  f.video.dispatchEvent(new Event('playing'));
  assert.equal(f.get('player-loading').hidden, true);
});

test('playback failure restores hidden fullscreen controls', async () => {
  const f = fixture();
  f.controls.begin({ kind: 'mp4' }, 1);
  await f.controls.toggleFullscreen();
  f.controls.toggleOverlay();
  assert.equal(f.get('player-shell').classList.contains('overlay-hidden'), true);
  f.controls.fail();
  assert.equal(f.get('player-shell').classList.contains('overlay-hidden'), false);
});

test('playback recovery dismisses the error once video is actually playing', () => {
  const f = fixture();
  f.controls.begin({ kind: 'mp4' }, 1);
  f.controls.fail('test');
  f.video.dispatchEvent(new Event('canplay'));
  assert.equal(f.get('player-error').hidden, false);
  f.video.paused = false;
  f.video.dispatchEvent(new Event('playing'));
  assert.equal(f.get('player-error').hidden, true);
});

test('quality labels use actual representation metadata and approved labels', () => {
  assert.equal(qualityLabel({ id: 'video-0', height: 1080, frameRate: 60 }), '1080P 60帧');
  assert.equal(qualityLabel({ id: 'video-0', height: 1080 }, [{ representationId: 'video-0', label: '1080P 高码率' }]), '1080P 高码率');
  assert.equal(qualityLabel({ bandwidth: 2500000 }), '2.5 Mbps');
});

test('subtitles allow only same-origin HTTP media URLs', () => {
  assert.equal(sameOriginTrack('/api/subtitle?id=1', 'https://watch.example'), 'https://watch.example/api/subtitle?id=1');
  for (const value of ['https://external.example/a.vtt', '//external.example/a.vtt', 'javascript:alert(1)', 'data:text/vtt,WEBVTT', 'https://user:secret@watch.example/a.vtt']) assert.equal(sameOriginTrack(value, 'https://watch.example'), null);
});

test('DASH 5 starts in adaptive mode and allows local manual and automatic modes', () => {
  const f = fixture(); const player = engine([{ id: 'sd', height: 480 }, { id: 'hd', height: 1080 }]);
  f.controls.begin({ url: '/movie.mpd', kind: 'dash' }, 1); f.controls.attachDash(player, events); player.emit('ready');
  const choices = f.get('quality-options').children;
  assert.deepEqual(choices.map(choice => choice.textContent), ['自动 · 随网络调整', '1080P', '480P']);
  assert.deepEqual(player.selections, []);
  assert.equal(player.settings.at(-1).streaming.abr.autoSwitchBitrate.video, true);
  choices[2].onclick(); assert.deepEqual(player.selections.at(-1), { type: 'video', id: 'sd' });
  assert.equal(player.settings.at(-1).streaming.abr.autoSwitchBitrate.video, false);
  f.get('quality-options').children[0].onclick(); assert.equal(player.settings.at(-1).streaming.abr.autoSwitchBitrate.video, true);
});

test('HLS starts with adaptive quality and allows automatic mode', () => {
  const f = fixture();
  const handlers = [];
  const hls = {
    levels: [{ height: 480 }, { height: 1080 }, { height: 720 }],
    subtitleTracks: [],
    on(name, callback) { if (name === 'manifest') handlers.push(callback); },
  };
  f.controls.begin({ kind: 'hls' }, 1);
  f.controls.attachHls(hls, { MANIFEST_PARSED: 'manifest' });
  for (const handle of handlers) handle();
  assert.equal(hls.startLevel, -1);
  assert.equal(hls.nextLevel, -1);
  f.get('quality-options').children[1].onclick();
  assert.equal(hls.nextLevel, 1);
  f.get('quality-options').children[0].onclick();
  assert.equal(hls.nextLevel, -1);
});

test('destroyed engine events cannot replace the current media menu', () => {
  const f = fixture(); const old = engine([{ id: 'old', height: 2160 }]); const next = engine([{ id: 'new', height: 720 }]);
  f.controls.begin({ url: '/old.mpd' }, 1); f.controls.attachDash(old, events); old.emit('ready');
  f.controls.begin({ url: '/new.mpd' }, 2); f.controls.attachDash(next, events); next.emit('ready'); old.emit('ready');
  assert.deepEqual(f.get('quality-options').children.map(choice => choice.textContent), ['自动 · 随网络调整', '720P']);
});

test('local quality survives a transport fallback but resets for a new episode', () => {
  const f = fixture(); const old = engine([{ id: 'hd', height: 1080 }, { id: 'sd', height: 480 }]);
  f.controls.begin({ url: '/direct.mpd' }, 1); f.controls.attachDash(old, events); old.emit('ready'); f.get('quality-options').children[2].onclick();
  const proxy = engine([{ id: 'hd', height: 1080 }, { id: 'sd', height: 480 }]);
  f.controls.begin({ url: '/proxy.mpd' }, 1, { preserve: true }); f.controls.attachDash(proxy, events); proxy.emit('ready');
  assert.deepEqual(proxy.selections, [{ type: 'video', id: 'sd' }]);
  f.controls.begin({ url: '/next.mpd' }, 2); assert.equal(f.get('quality-button').textContent, '清晰度');
});

test('late subtitle response is ignored after an episode switch and requests are aborted', async () => {
  const priorLocation = globalThis.location; globalThis.location = { origin: 'https://watch.example' };
  try {
    const requests = []; const f = fixture((version, signal) => new Promise(resolve => requests.push({ version, signal, resolve })));
    f.controls.begin({ provider: 'bilibili', url: '/first' }, 1); f.controls.begin({ provider: 'bilibili', url: '/second' }, 2);
    assert.equal(requests[0].signal.aborted, true);
    requests[1].resolve({ subtitles: [{ id: 'new', label: '简体中文', url: '/new.vtt' }, { id: 'unsafe', label: '外部', url: 'https://external.example/sub.vtt' }] }); await flush();
    requests[0].resolve({ subtitles: [{ id: 'old', label: '旧字幕', url: '/old.vtt' }] }); await flush();
    assert.deepEqual(f.get('subtitle-options').children.map(button => button.textContent), ['关闭字幕', '简体中文']);
    f.get('subtitle-options').children[1].onclick(); assert.equal(f.video.children[0].src, 'https://watch.example/new.vtt');
    const track = f.video.children[0]; f.controls.begin({ url: '/third' }, 3); track.onerror();
    assert.equal(f.get('subtitle-label').textContent, '字幕'); assert.equal(f.get('subtitle-message').textContent, '正在读取字幕…');
  } finally { globalThis.location = priorLocation; }
});

test('subtitle failure does not stop loading the video and fallback fullscreen retains controls', async () => {
  const f = fixture(async () => { throw new Error('unavailable'); });
  f.controls.begin({ provider: 'bilibili', url: '/video' }, 1); await flush();
  assert.equal(f.get('subtitle-message').textContent, '字幕暂时不可用，视频可继续播放');
  assert.equal(f.get('player-loading').hidden, false);
  f.video.dispatchEvent(new Event('canplay')); assert.equal(f.get('player-loading').hidden, true);
  await f.get('theater').onclick(); assert.equal(f.get('player-shell').classList.contains('web-fullscreen'), true);
  assert.equal(f.get('theater').attributes['aria-label'], '退出影院模式');
  await f.get('theater').onclick(); assert.equal(f.get('player-shell').classList.contains('web-fullscreen'), false);
  await f.get('fullscreen').onclick(); assert.equal(f.get('player-shell').classList.contains('web-fullscreen'), true);
  assert.equal(f.get('fullscreen').attributes['aria-label'], '退出全屏');
  await f.get('fullscreen').onclick(); assert.equal(f.get('player-shell').classList.contains('web-fullscreen'), false);
});

test('landscape keeps source selection visible across rotation and media changes', () => {
  const orientation = Object.assign(new EventTarget(), { matches: false });
  const f = fixture(undefined, { matchMedia: query => query.includes('landscape') ? orientation : Object.assign(new EventTarget(), { matches: false }) });
  const panel = f.get('online-panel');
  const immersive = () => f.controls.isOverlayMode();
  f.controls.begin({ url: '/first.mp4' }, 1);
  panel.hidden = false;
  panel.open = true;
  orientation.matches = true;
  orientation.dispatchEvent(new Event('change'));
  assert.equal(immersive(), false);
  f.controls.begin({ url: '/second.mp4' }, 2);
  assert.equal(immersive(), false);
  panel.open = false;
  panel.dispatchEvent(new Event('toggle'));
  assert.equal(immersive(), true);
  f.get('overlay-back').onclick();
  panel.open = true;
  panel.dispatchEvent(new Event('toggle'));
  panel.open = false;
  panel.dispatchEvent(new Event('toggle'));
  assert.equal(immersive(), false);
});

test('landscape keeps empty rooms accessible and Back restores the room until rotation', () => {
  const orientation = Object.assign(new EventTarget(), { matches: true });
  const f = fixture(undefined, { matchMedia: query => query.includes('landscape') ? orientation : Object.assign(new EventTarget(), { matches: false }) });
  const immersive = () => f.doc.body.classList.contains('landscape-cinema');
  assert.equal(immersive(), false);
  f.controls.begin({ url: '/movie.mp4' }, 1);
  assert.equal(immersive(), true);
  f.get('overlay-back').onclick();
  assert.equal(immersive(), false);
  assert.equal(f.controls.isOverlayMode(), false);
  orientation.dispatchEvent(new Event('change'));
  assert.equal(immersive(), true);
  f.controls.begin(null, 2);
  assert.equal(immersive(), false);
});

for (const policy of ['allowed', 'rejected', 'unavailable']) {
  test('mobile fullscreen orientation: ' + policy, async () => {
    let requested = ''; let unlocked = false;
    const orientation = policy === 'unavailable' ? {} : {
      async lock(value) {
        requested = value;
        if (policy === 'rejected') throw new Error('orientation denied');
      },
      unlock() { unlocked = true; },
    };
    const f = fixture(undefined, { screen: { orientation }, matchMedia: query =>
      Object.assign(new EventTarget(), { matches: query.includes('coarse') }) });
    const shell = f.get('player-shell');
    shell.requestFullscreen = async () => { f.doc.fullscreenElement = shell; };
    f.doc.exitFullscreen = async () => { f.doc.fullscreenElement = null; };
    await f.controls.toggleFullscreen();
    assert.equal(requested, policy === 'unavailable' ? '' : 'landscape');
    assert.equal(shell.classList.contains('web-fullscreen'), policy !== 'allowed');
    assert.equal(f.get('fullscreen').attributes['aria-pressed'], 'true');
    await f.controls.toggleFullscreen();
    assert.equal(f.get('fullscreen').attributes['aria-pressed'], 'false');
    assert.equal(unlocked, policy === 'allowed');
  });
}
