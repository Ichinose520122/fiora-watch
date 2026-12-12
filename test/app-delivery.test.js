import { admit } from '../public/admission.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture(kind, timers = { setTimeout() {}, clearTimeout() {} }, globals = {}) {
  const elements = new Map(); const beginnings = []; const failures = []; const engines = [];
  let now = 0;
  const element = id => {
    if (!elements.has(id)) elements.set(id, { textContent: '', value: '', hidden: false, classList: { toggle() {} },
      setAttribute() {}, removeAttribute(name) { delete this[name]; }, addEventListener() {}, replaceChildren() {}, append() {} });
    return elements.get(id);
  };
  const video = element('video'); Object.assign(video, { paused: true, readyState: 0, currentTime: 0, duration: NaN,
    pause() { this.paused = true; }, load() {}, play: async () => {} });
  class Hls {
    static Events = { ERROR: 'error' };
    static isSupported() { return true; }
    constructor() { this.listeners = new Map(); engines.push(this); }
    loadSource(source) { this.source = source; }
    attachMedia() {}
    on(event, callback) { this.listeners.set(event, callback); }
    destroy() { this.destroyed = true; }
    fail() { this.listeners.get('error')?.('error', { fatal: true }); }
  }
  const context = vm.createContext({ URL, URLSearchParams, Promise, Hls,
    location: { pathname: '/test', hash: '', origin: 'https://watch.example' }, performance: { now: () => now },
    document: { getElementById: element, createElement: () => element('created') },
    setInterval() {}, ...timers,
    mountAtomPlayer: () => ({ video, active: true, atom: {}, setFullscreen() {}, reset() {}, update() {} }),
    createDanmaku: () => ({ clear() {}, ingest() {} }), loadMediaEngine: async () => {},
    createDiscovery: () => ({ refresh() {}, setSource() {} }),
    ...globals,
    createPlayer: () => ({ toggleFullscreen() {}, begin: (media, version, options) => beginnings.push({ media, version, ...options }), attachHls() {}, fail: text => failures.push(text) }),
  });
  // Stub imported adapters, then execute the complete application including its
  // real receive -> loadMedia -> engine error path. No playback logic is copied.
  const source = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8').replace(/^import .*;\r?\n/gm, '');
  vm.runInContext(source.replace('export async function startRoom', 'async function startRoom'), context);
  const select = (overrides = {}, version = 1, room = {}) => {
    context.next = { revision: version, mediaVersion: version, position: 42, paused: true, serverTime: 0, updatedAt: 0,
      user: { name: 'viewer' }, canControl: true, ...room, media: { kind, provider: 'girigiri', title: `Episode ${version}`, playbackMode: 'direct', url: `https://cdn.example/episode-${version}.${kind}`, fallbackUrl: `/api/relay?version=${version}`, ...overrides } };
    vm.runInContext('receive(next)', context);
  };
  const sourceUrl = () => kind === 'hls' ? engines.at(-1).source : video.src;
  const errorCallback = () => {
    if (kind === 'hls') { const engine = engines.at(-1); return () => engine.fail(); }
    const callback = video.onerror; return () => { video.error = { code: 4 }; callback(); };
  };
  return { element, start: id => context.startRoom(id), hasElement: id => elements.has(id), beginnings, failures, engines, select, sourceUrl, errorCallback,
    advance(ms) { now += ms; } };
}

test('the admission page keeps player scripts lazy and shares control styles with management', () => {
  const read = name => fs.readFileSync(new URL('../public/' + name, import.meta.url), 'utf8');
  const html = read('index.html');
  assert.doesNotMatch(html, /(?:APlayer\.watch|lottie_svg\.min|\/app)\.js/);
  assert.match(html, /src="\/entry\.js"/);
  for (const page of [html, read('manage.html')]) {
    assert.match(page, /href="\/controls\.css"/);
    assert.match(page, /src="\/theme\.js"/);
    assert.match(page, /class="theme-button"/);
  }
});

test('ticket exchange clears the fragment before sending and keeps the private invitation source', async () => {
  const room = 'c'.repeat(48);
  const visited = [];
  const session = await admit({
    location: { pathname: '/', hash: '#ticket=signed&source=https%3A%2F%2Fexample.org%2Ffilm' },
    history: { replaceState(_a, _b, path) { visited.push(path); } },
    fetch: async (url, request) => {
      assert.deepEqual(visited, ['/']);
      assert.equal(url, '/api/session');
      assert.deepEqual(JSON.parse(request.body), { ticket: 'signed' });
      return { ok: true, json: async () => ({ room }) };
    },
  });
  assert.deepEqual(visited, ['/', '/room/' + room]);
  assert.deepEqual(session, { room, inviteSource: 'https://example.org/film' });
});

test('both private room id lengths survive refresh and a closed public cinema stays closed', async () => {
  for (const length of [24, 48]) {
    const room = 'a'.repeat(length);
    assert.deepEqual(await admit({ location: { hash: '', pathname: '/room/' + room } }), { room });
  }
  await assert.rejects(admit({ location: { hash: '', pathname: '/' }, fetch: async () =>
    ({ ok: false, status: 404, json: async () => ({ error: 'closed' }) }) }), { status: 404 });
});

test('opening the root joins the public cinema without a ticket or private chat polling', async () => {
  const requests = [];
  const handlers = new Map();
  const state = { id: 'public', revision: 0, position: 0, paused: true, updatedAt: 0, serverTime: 0,
    user: { id: 'guest-1', name: 'Guest', guest: true }, canControl: false,
    cinema: { name: 'Open cinema', announcement: 'Today', canChat: true, driftSeconds: 8 } };
  const browser = {
    location: { pathname: '/', hash: '' }, crypto, AbortSignal, sessionStorage: { getItem() {} },
    fetch: async (url, options) => {
      requests.push([url, options.headers['X-Watch-Room']]);
      return { ok: true, json: async () => url === '/api/public/join' ? { room: 'public' } : state };
    },
    EventSource: class {
      constructor(url) { requests.push(url.split('&')[0]); }
      addEventListener(name, handler) { handlers.set(name, handler); }
    },
  };
  const f = fixture('mp4', undefined, browser);
  await f.start((await admit(browser)).room);
  await flush();
  assert.deepEqual(requests, [['/api/public/join', ''], ['/api/state', 'public'], '/api/events?room=public']);
  assert.equal(f.element('identity').textContent, 'Guest');
  assert.equal(f.element('manage').hidden, true);
  assert.equal(f.element('online-panel').hidden, true);
  assert.equal(f.element('comment').disabled, false);
  handlers.get('history')({ data: '[]' });
  handlers.get('audience')({ data: JSON.stringify([state.user]) });
  assert.equal(f.element('audience-button').textContent, '1 人在线');
});

test('selection preloads immediately and starts at the shared three-second deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture('mp4', { setTimeout, clearTimeout });
  const video = f.element('video');
  let starts = 0;
  Object.assign(video, { readyState: 4, duration: 60, play: async () => { starts++; video.paused = false; } });
  f.select({}, 1, { position: 0, paused: false, updatedAt: 3000 });
  await flush();
  assert.match(f.sourceUrl(), /episode-1/);
  assert.equal(f.element('connection').textContent, '预缓冲中');
  assert.equal(f.element('playback-status').textContent, '3 秒后同步播放');
  f.advance(2999);
  t.mock.timers.tick(2999);
  assert.equal(starts, 0);
  f.advance(1);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(starts, 1);
  assert.equal(f.element('playback-status').textContent, '同步播放中');
  assert.equal(video.currentTime, 0);
});

test('a late viewer can start before metadata and a silent startup stall retries the relay once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture('mp4', { setTimeout, clearTimeout });
  f.select({}, 1, { canControl: false, paused: false });
  await flush();
  assert.equal(f.element('join').hidden, false);
  let plays = 0;
  f.element('video').play = async () => { plays++; };
  await f.element('join').onclick();
  assert.equal(plays, 1);
  t.mock.timers.tick(15000); await flush();
  assert.equal(f.sourceUrl(), '/api/relay?version=1');
  t.mock.timers.tick(30000); await flush();
  assert.equal(f.failures.length, 1);
  assert.equal(f.beginnings.length, 2);
});

for (const kind of ['hls', 'mp4']) {
  test(`${kind}: direct failure falls back once to the same-origin relay and preserves player choices`, async () => {
    const f = fixture(kind); await flush(); f.select(); await flush();
    assert.equal(f.hasElement('delivery-status'), false); assert.equal(f.beginnings.length, 1);
    const staleError = f.errorCallback(); staleError(); await flush();
    assert.equal(f.sourceUrl(), '/api/relay?version=1'); assert.equal(f.hasElement('delivery-status'), false);
    assert.equal(f.element('playback-status').textContent, '已暂停');
    assert.equal(f.element('notice').textContent, '已自动调整播放方式，正在重新加载…');
    assert.doesNotMatch([f.element('playback-status').textContent, f.element('notice').textContent].join(' '), /中继|直连|proxy|direct/);
    assert.equal(f.beginnings.length, 2); assert.equal(f.beginnings[0].preserve, false); assert.equal(f.beginnings[1].preserve, true);
    assert.equal(f.beginnings[1].version, f.beginnings[0].version);
    staleError(); assert.equal(f.beginnings.length, 2); assert.equal(f.failures.length, 0);
    f.errorCallback()(); await flush();
    assert.equal(f.beginnings.length, 2); assert.equal(f.failures.length, 1); assert.equal(f.sourceUrl(), '/api/relay?version=1');
  });

  test(`${kind}: explicit proxy failure never switches to a direct source`, async () => {
    const f = fixture(kind); await flush(); f.select({ playbackMode: 'proxy', url: '/api/relay?version=1', fallbackUrl: 'https://cdn.example/direct' }); await flush();
    f.errorCallback()(); await flush();
    assert.equal(f.sourceUrl(), '/api/relay?version=1'); assert.equal(f.beginnings.length, 1); assert.equal(f.failures.length, 1);
    assert.equal(f.hasElement('delivery-status'), false);
  });

  test(`${kind}: errors from a replaced source cannot fail or reroute the new episode`, async () => {
    const f = fixture(kind); await flush(); f.select(); await flush(); const staleError = f.errorCallback();
    f.select({}, 2); await flush(); const source = f.sourceUrl(); staleError(); await flush();
    assert.equal(f.sourceUrl(), source); assert.equal(f.sourceUrl(), `https://cdn.example/episode-2.${kind}`);
    assert.equal(f.beginnings.length, 2); assert.equal(f.beginnings[1].preserve, false); assert.equal(f.failures.length, 0);
    assert.equal(f.hasElement('delivery-status'), false); assert.equal(f.element('notice').textContent, '');
  });

  test(`${kind}: direct failure refuses a fallback on another origin`, async () => {
    const f = fixture(kind); await flush(); f.select({ fallbackUrl: 'https://outside.example/relay' }); await flush();
    const source = f.sourceUrl(); f.errorCallback()(); await flush();
    assert.equal(f.sourceUrl(), source); assert.equal(f.beginnings.length, 1); assert.equal(f.failures.length, 1);
    assert.equal(f.hasElement('delivery-status'), false);
  });
}

test('cinema markup has no delivery badge', () => {
  assert.doesNotMatch(fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8'), /delivery-status|服务器中继|直连/);
});
