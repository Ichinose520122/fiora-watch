import test from 'node:test';
import assert from 'node:assert/strict';
import { bindVideoGestures } from '../public/video-gestures.js';

function fixture(t, { rotated = false, control = true } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const screen = new EventTarget();
  const doc = new EventTarget();
  const hint = { hidden: true, classList: { toggle() {} } };
  doc.getElementById = () => hint;
  doc.defaultView = Object.assign(new EventTarget(), {
    getComputedStyle: () => ({ getPropertyValue: () => rotated ? '1' : '' }),
  });
  const video = Object.assign(new EventTarget(), {
    ownerDocument: doc, style: {}, setPointerCapture() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 200 }),
    readyState: 4, currentTime: 30, duration: 600, playbackRate: 1, volume: 0.5,
  });
  const commands = [];
  const gestures = bindVideoGestures({ video, screen, canSeek: () => control,
    requestControl: (...args) => commands.push(args), onTap: () => commands.push(['tap']) });
  function pointer(name, x = 100, y = 100, id = 1) {
    const event = Object.assign(new Event(name), {
      pointerId: id, isPrimary: id === 1, pointerType: 'touch', clientX: x, clientY: y,
    });
    Object.defineProperty(event, 'target', { value: video });
    (name === 'pointerdown' ? screen : video).dispatchEvent(event);
  }
  return { pointer, video, doc, commands, hint, gestures };
}

test('holding accelerates locally and commits exactly one position on release', t => {
  const { pointer, video, commands, hint } = fixture(t);
  pointer('pointerdown'); t.mock.timers.tick(440);
  assert.equal(video.playbackRate, 1);
  pointer('pointermove', 103); t.mock.timers.tick(10);
  assert.equal(video.playbackRate, 3);
  assert.equal(hint.hidden, false);
  video.currentTime = 48;
  pointer('pointermove', 180);
  assert.deepEqual(commands, []);
  pointer('pointerup'); pointer('lostpointercapture');
  assert.equal(video.playbackRate, 1);
  assert.equal(hint.hidden, true);
  assert.deepEqual(commands, [['seek', 48]]);
});

test('touch cancellation, app backgrounding, pause and multi-touch discard a boost', t => {
  const { pointer, video, doc, commands } = fixture(t);
  for (const interrupt of [
    () => pointer('pointercancel'), () => pointer('lostpointercapture'),
    () => { doc.hidden = true; doc.dispatchEvent(new Event('visibilitychange')); doc.hidden = false; },
    () => video.dispatchEvent(new Event('pause')), () => pointer('pointerdown', 150, 120, 2),
  ]) {
    pointer('pointerdown'); t.mock.timers.tick(500);
    assert.equal(video.playbackRate, 3);
    interrupt(); pointer('pointerup');
    assert.equal(video.playbackRate, 1);
    assert.deepEqual(commands.splice(0), [['boost-cancel']]);
  }
});

test('horizontal preview uses screen coordinates and prevents hold or tap', t => {
  const { pointer, video, commands, hint } = fixture(t, { rotated: true });
  pointer('pointerdown'); pointer('pointermove', 100, 150); t.mock.timers.tick(800);
  assert.equal(video.playbackRate, 1);
  assert.equal(hint.textContent, '01:00 / 10:00');
  assert.deepEqual(commands, []);
  pointer('pointerup');
  assert.deepEqual(commands, [['seek', 60]]);
});

test('a viewer can adjust brightness and volume but cannot accelerate or seek', t => {
  const { pointer, video, commands } = fixture(t, { control: false });
  pointer('pointerdown'); t.mock.timers.tick(500);
  assert.equal(video.playbackRate, 1);
  pointer('pointermove', 250); pointer('pointerup');
  pointer('pointerdown', 300); pointer('pointermove', 300, 50); pointer('pointerup');
  pointer('pointerdown'); pointer('pointermove', 100, 150); pointer('pointerup');
  assert.equal(video.volume, 0.75);
  assert.equal(video.style.filter, 'brightness(0.75)');
  assert.deepEqual(commands, []);
});

test('one double tap generates one playback command and no delayed tap', t => {
  const { pointer, commands } = fixture(t);
  pointer('pointerdown'); pointer('pointerup'); t.mock.timers.tick(100);
  pointer('pointerdown'); pointer('pointerup'); t.mock.timers.tick(500);
  assert.deepEqual(commands, [['toggle']]);
});
