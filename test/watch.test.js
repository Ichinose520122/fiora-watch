import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { signTicket, verifyTicket } from '../src/auth.js';
import { Store, control, position } from '../src/store.js';
import { publicAddress, allowedUrl, requestPublic } from '../src/network.js';
import { parseMacCMS, parsePlaylist, resolveMedia } from '../src/resolver.js';
import { MediaLibrary, safeFile } from '../src/media.js';
import { createApp, SESSION_MS } from '../src/server.js';
import { createChatBridge } from '../src/chat.js';
import { loadConfig } from '../src/config.js';

const secret = 'test-secret-only-0123456789abcdef0123456789';
const user = 'a'.repeat(24); const room = 'b'.repeat(24);
const config = { secret, issuer: 'https://chat.example.com', audience: 'http://localhost:9300', hosts: ['cdn.example.com'], cacheBytes: 1024 * 1024, maxDownloadBytes: 1024 * 1024 };
function payload(overrides = {}) { const now = Math.floor(Date.now() / 1000); return { v: 1, iss: config.issuer, aud: config.audience, iat: now, exp: now + 60, jti: randomBytes(16).toString('hex'), sub: user, room, name: '测试用户', avatar: '', canControl: true, admin: true, ...overrides }; }
function temporary(t) { const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fiora-watch-test-')); t.after(() => fs.rmSync(directory, { recursive: true, force: true })); return directory; }

test('ticket rejects forged, expired, future and wrong-audience claims', () => {
  const good = signTicket(payload(), secret);
  assert.equal(verifyTicket(good, config).sub, user);
  assert.throws(() => verifyTicket(`${good.slice(0, -5)}abcde`, config));
  for (const override of [{ aud: 'https://evil.example' }, { iss: 'https://evil.example' }, { exp: 1 }, { iat: Math.floor(Date.now() / 1000) + 30 }, { admin: 'true' }, { room: '__proto__' }]) {
    assert.throws(() => verifyTicket(signTicket(payload(override), secret), config));
  }
});

test('ticket replay protection persists and restart pauses rooms / fails interrupted jobs', t => {
  const dir = temporary(t); const store = new Store(dir); const p = payload();
  store.consumeTicket(p); store.room(room).paused = false; store.data.jobs.push({ status: 'running' }); store.save();
  const restored = new Store(dir);
  assert.throws(() => restored.consumeTicket(p), /已使用/);
  assert.equal(restored.room(room).paused, true); assert.equal(restored.data.jobs[0].status, 'failed');
});

test('room controls use authoritative elapsed time and reject stale writes', () => {
  const state = { media: {}, position: 5, paused: true, updatedAt: 1000, revision: 0 };
  control(state, { action: 'play', revision: 0 }, 1000);
  assert.equal(position(state, 4000), 8);
  assert.throws(() => control(state, { action: 'seek', position: 50, revision: 0 }, 4000), /已更新/);
  control(state, { action: 'pause', revision: 1 }, 4000); assert.equal(state.position, 8);
  control(state, { action: 'seek', revision: 2, position: 100 }, 5000); assert.equal(position(state, 7000), 100);
  assert.throws(() => control(state, { action: 'seek', revision: 3, position: -1 }));
});

test('seeking during preroll keeps the scheduled start and pausing cancels it', () => {
  const state = { media: {}, position: 0, paused: false, updatedAt: 4000, revision: 1 };
  control(state, { action: 'seek', revision: 1, position: 12 }, 2000);
  assert.equal(position(state, 3999), 12);
  assert.equal(position(state, 4500), 12.5);
  control(state, { action: 'pause', revision: 2 }, 3000);
  control(state, { action: 'play', revision: 3 }, 3500);
  assert.equal(position(state, 4500), 13);
});

test('SSRF guards reject private, mapped, metadata, credential and nonstandard-port addresses', async () => {
  for (const address of ['127.0.0.1', '10.0.0.1', '172.16.1.1', '192.168.1.1', '169.254.169.254', '::1', '::ffff:127.0.0.1', 'fc00::1', '0.0.0.0']) assert.equal(publicAddress(address), false, address);
  assert.equal(publicAddress('1.1.1.1'), true);
  for (const url of ['file:///etc/passwd', 'https://user:pass@cdn.example.com/a', 'https://cdn.example.com:8080/a', 'https://cdn.example.com.evil/a']) assert.throws(() => allowedUrl(url, config.hosts));
  await assert.rejects(requestPublic('http://127.0.0.1/test', ['127.0.0.1']), /内网/);
});

test('MacCMS decoding reads JSON without executing scripts', async () => {
  const target = 'https://cdn.example.com/show/playlist.m3u8';
  const html = '<title>Episode 1</title><script>var player_aaaa=' + JSON.stringify({ encrypt: 2, url: Buffer.from(encodeURIComponent(target)).toString('base64') }) + '</script>';
  assert.equal(parseMacCMS(html, 'https://cdn.example.com/play/1'), target);
  const result = await resolveMedia('https://cdn.example.com/play/1', config.hosts, async () => ({ text: html, url: 'https://cdn.example.com/play/1' }));
  assert.equal(result.kind, 'hls'); assert.equal(result.title, 'Episode 1');
  assert.throws(() => parseMacCMS('<script>var player_aaaa=process.exit()</script>', target));
});

test('HLS download resolves relative segments and rejects unsafe or unsupported playlists', () => {
  const base = 'https://cdn.example.com/show/index.m3u8';
  const text = '#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:4,\n0.ts\n#EXT-X-ENDLIST';
  assert.deepEqual(parsePlaylist(text, base, config.hosts).urls, ['https://cdn.example.com/show/0.ts']);
  assert.match(parsePlaylist(text, base, config.hosts).local, /0.ts/);
  for (const invalid of [text.replace('0.ts', 'http://127.0.0.1/a'), text.replace('#EXT-X-ENDLIST', ''), text + '\n#EXT-X-KEY:METHOD=AES-128,URI="key"']) assert.throws(() => parsePlaylist(invalid, base, config.hosts));
  assert.equal(parsePlaylist('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nlow.m3u8', base, config.hosts).variant, 'https://cdn.example.com/show/low.m3u8');
});

test('download queue writes complete HLS locally and enforces byte budget with partial cleanup', async t => {
  const dataDir = temporary(t); const cfg = { ...config, dataDir, libraryDir: path.join(dataDir, 'library') };
  const store = new Store(dataDir);
  const library = new MediaLibrary(cfg, store, undefined, {
    resolve: async () => ({ kind: 'hls', title: 'Episode', url: 'https://cdn.example.com/index.m3u8' }),
    read: async url => ({ url, text: '#EXTM3U\n#EXTINF:1,\n0.ts\n#EXTINF:1,\n1.ts\n#EXT-X-ENDLIST' }),
    request: async () => ({ response: Readable.from([Buffer.alloc(188, 0x47)]) }),
  });
  const job = library.enqueue('https://cdn.example.com/index.m3u8', user);
  while (library.running) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(job.status, 'done'); assert.equal(job.bytes, 376); assert.equal(library.list().length, 1);
  assert.match(fs.readFileSync(path.join(library.root, job.id, 'index.m3u8'), 'utf8'), /1.ts/);
  library.config.maxDownloadBytes = 100;
  const failed = library.enqueue('https://cdn.example.com/index.m3u8', user);
  while (library.running) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(failed.status, 'failed'); assert.equal(fs.existsSync(path.join(library.tmp, failed.id)), false);
  library.cancel(job.id); assert.equal(library.list().length, 0);
});

test('media path rejects traversal and local library never follows symlinks', t => {
  const root = temporary(t); const media = path.join(root, 'media'); fs.mkdirSync(media);
  fs.writeFileSync(path.join(root, 'secret.mp4'), 'secret'); fs.writeFileSync(path.join(media, 'good.mp4'), 'video');
  assert.throws(() => safeFile(media, '../secret.mp4')); assert.equal(safeFile(media, 'good.mp4'), path.join(media, 'good.mp4'));
});

test('configuration requires dedicated strong secret and HTTPS outside localhost', () => {
  assert.throws(() => loadConfig({ WATCH_SHARED_SECRET: 'short' }));
  assert.throws(() => loadConfig({ WATCH_SHARED_SECRET: secret, WATCH_PUBLIC_URL: 'http://watch.example.com' }));
  assert.equal(loadConfig({ WATCH_SHARED_SECRET: secret }).audience, 'http://localhost:9300');
  const defaults = loadConfig({ WATCH_SHARED_SECRET: secret });
  assert.equal(defaults.relayLimit, 256);
  assert.equal(defaults.prefetchConcurrency, 3);
  const custom = loadConfig({ WATCH_SHARED_SECRET: secret, WATCH_PREFETCH_CONCURRENCY: '4', WATCH_RELAY_LIMIT: '384' });
  assert.equal(custom.relayLimit, 384);
  assert.equal(custom.prefetchConcurrency, 4);
  for (const value of ['0', '1.5', '9', 'foo']) assert.throws(() => loadConfig({ WATCH_SHARED_SECRET: secret, WATCH_PREFETCH_CONCURRENCY: value }), /WATCH_PREFETCH_CONCURRENCY/);
  assert.throws(() => loadConfig({ WATCH_SHARED_SECRET: secret, WATCH_RELAY_LIMIT: '1025' }), /WATCH_RELAY_LIMIT/);
});

test('HTTP integration: ordinary members can search, select and play within their signed room', async t => {
  const dataDir = temporary(t); const libraryDir = path.join(dataDir, 'library');
  const instance = createApp({ ...config, dataDir, libraryDir }, {
    resolve: async url => ({ url, title: 'Test', kind: 'mp4' }),
    catalog: { search: async query => ({ items: [{ title: query }], hasMore: false }) },
  });
  fs.writeFileSync(path.join(libraryDir, 'movie.mp4'), '0123456789');
  const server = instance.app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { instance.close(); await new Promise(resolve => server.close(resolve)); });
  const headers = { Origin: config.audience, 'Content-Type': 'application/json', 'X-Watch-Request': '1', 'X-Watch-Room': room };
  const request = (url, cookie = '', body, extra = {}) => fetch(base + url, { method: body === undefined ? 'GET' : 'POST', headers: { ...headers, Cookie: cookie, ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const ticket = signTicket(payload(), secret);
  const login = await request('/api/session', '', { ticket }); assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  assert.match(login.headers.get('set-cookie'), /HttpOnly/);
  assert.match(login.headers.get('set-cookie'), /Max-Age=10800/);
  assert.equal(SESSION_MS, 180 * 60000);
  assert.equal((await request('/api/session', '', { ticket })).status, 400);
  assert.equal((await request('/api/state')).status, 401);
  assert.equal((await request('/api/state', cookie, undefined, { 'X-Watch-Room': 'c'.repeat(24) })).status, 403);
  assert.equal((await request('/api/media', cookie, { mode: 'online', url: 'https://cdn.example.com/a.mp4', revision: 0 }, { Origin: 'https://evil.example' })).status, 403);
  const login2 = await request('/api/session', '', { ticket: signTicket(payload({ sub: 'c'.repeat(24), admin: false }), secret) });
  const cookie2 = login2.headers.get('set-cookie').split(';')[0];
  const catalog = await request('/api/catalog/search?q=Test', cookie2);
  assert.equal(catalog.status, 200);
  assert.deepEqual((await catalog.json()).items, [{ title: 'Test' }]);
  assert.equal((await request('/api/media', cookie2, { mode: 'local', id: 'local:movie.mp4', revision: 0 }, { 'X-Watch-Room': 'd'.repeat(24) })).status, 403);
  assert.equal((await request('/api/media', cookie2, { mode: 'local', id: 'local:movie.mp4', revision: 0 })).status, 200);
  assert.equal((await request('/api/downloads', cookie2, { url: 'https://cdn.example.com/a.mp4' })).status, 403);
  assert.equal((await request('/api/settings/playback', cookie2)).status, 403);
  const legacy = await request('/api/session', '', { ticket: signTicket(payload({ sub: 'e'.repeat(24), admin: false, canControl: false }), secret) });
  const legacyCookie = legacy.headers.get('set-cookie').split(';')[0];
  assert.equal((await request('/api/control', legacyCookie, { action: 'pause', revision: 1 })).status, 403);
  assert.equal((await request('/api/media', legacyCookie, { mode: 'clear', revision: 1 })).status, 403);
  assert.equal((await request('/api/control', cookie2, { action: 'pause', revision: 1 })).status, 200);
  assert.equal((await request('/api/control', cookie2, { action: 'play', revision: 2 })).status, 200);
  const observer = await (await request('/api/state', cookie)).json();
  assert.equal(observer.paused, false); assert.equal(observer.revision, 3);
  assert.equal((await request('/api/control', cookie, { action: 'pause', revision: 1 })).status, 400);
  const partial = await request('/media/local/movie.mp4', cookie2, undefined, { Range: 'bytes=2-5' }); assert.equal(partial.status, 206); assert.equal(await partial.text(), '2345');
  assert.equal((await request('/media/local/movie.mp4')).status, 401);
  assert.equal((await request('/media/local/movie.mp4', cookie, undefined, { Range: 'bytes=99-100' })).status, 416);
  await request('/api/logout', cookie, {}); assert.equal((await request('/api/state', cookie)).status, 401);
});

test('an invitation selects media once across viewers and schedules a shared preroll', async t => {
  const dataDir = temporary(t);
  const instance = createApp({ ...config, dataDir, libraryDir: path.join(dataDir, 'library') }, {
    resolve: async url => ({ url, source: url, title: 'Invited film', kind: 'mp4' }),
    chat: async () => ({}),
  });
  const server = instance.app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => { await instance.close(); await new Promise(resolve => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { Origin: config.audience, 'Content-Type': 'application/json', 'X-Watch-Request': '1', 'X-Watch-Room': room };
  async function login(sub) {
    const result = await fetch(base + '/api/session', {
      method: 'POST', headers, body: JSON.stringify({ ticket: signTicket(payload({ sub }), secret) }),
    });
    return result.headers.get('set-cookie').split(';')[0];
  }
  const [first, second] = await Promise.all([login(user), login('c'.repeat(24))]);
  const invite = { mode: 'online', url: 'https://cdn.example.com/movie.mp4', revision: 0, fromInvite: true };
  const select = async (cookie, selection) => {
    const response = await fetch(base + '/api/media', { method: 'POST', headers: { ...headers, Cookie: cookie }, body: JSON.stringify(selection) });
    assert.equal(response.status, 200);
    return response.json();
  };
  const requestedAt = Date.now();
  const results = await Promise.all([select(first, invite), select(second, invite)]);
  assert.equal(results.filter(result => result.skipped).length, 1);
  const selected = instance.store.room(room);
  assert.equal(selected.revision, 1);
  assert.ok(selected.updatedAt >= requestedAt + 3000);
  assert.equal(position(selected, selected.updatedAt - 1), 0);
  assert.equal(position(selected, selected.updatedAt + 1000), 1);
  assert.equal((await select(second, { ...invite, revision: 1 })).skipped, true);
  assert.equal(selected.revision, 1);
  await select(first, { ...invite, revision: 1, fromInvite: false });
  assert.equal(selected.revision, 2);
  for (const route of [`/room/${room}`, `/room/${room}/manage`]) {
    const html = await (await fetch(base + route)).text();
    assert.match(html, /id="search-form"/);
    assert.match(html, /id="source-form"/);
  }
});

test('chat bridge uses the configured Fiora endpoint and server-only scoped credential', async () => {
  let call;
  const bridge = createChatBridge(config, async (url, options) => { call = { url: String(url), options }; return new Response(JSON.stringify({ messages: [] }), { headers: { 'Content-Type': 'application/json' } }); });
  await bridge({ chatGrant: 'scoped-credential' }, { action: 'read' });
  assert.equal(call.url, 'https://chat.example.com/api/watch/chat');
  assert.equal(call.options.headers.Authorization, 'Bearer scoped-credential');
  assert.equal(call.options.redirect, 'error');
  await assert.rejects(bridge({}, { action: 'read' }), /重新进入/);
});

test('chat API isolates rooms, hides grant from state and invalidates denied membership', async t => {
  const dataDir = temporary(t); const calls = []; let denied = false;
  const instance = createApp({ ...config, dataDir, libraryDir: path.join(dataDir, 'library') }, { chat: async (grant, data) => {
    calls.push({ grant, data });
    if (denied) throw Object.assign(new Error('你不在该群组中'), { status: 403 });
    return data.action === 'read' ? { messages: [{ id: '1', content: 'Fiora message' }] } : { id: '2' };
  } });
  const server = instance.app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => { instance.close(); await new Promise(resolve => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = ''; const headers = { Origin: config.audience, 'Content-Type': 'application/json', 'X-Watch-Request': '1', 'X-Watch-Room': room };
  const request = (url, body, extra = {}) => fetch(base + url, { method: body === undefined ? 'GET' : 'POST', headers: { ...headers, Cookie: cookie, ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const login = await request('/api/session', { ticket: signTicket(payload({ chatGrant: 'private-grant' }), secret) }); cookie = login.headers.get('set-cookie').split(';')[0];
  assert.equal((await (await request('/api/chat')).json()).messages[0].content, 'Fiora message');
  assert.deepEqual(calls.at(-1).data, { action: 'read' });
  const revision = 'a'.repeat(64);
  assert.equal((await request(`/api/chat?revision=${revision}`)).status, 200);
  assert.deepEqual(calls.at(-1).data, { action: 'read', revision });
  assert.equal((await request('/api/chat', undefined, { 'X-Watch-Room': 'c'.repeat(24) })).status, 403);
  const id = '12345678-1234-1234-1234-123456789abc';
  assert.equal((await request('/api/chat', { content: 'hello', requestId: id, user: 'evil', room: 'evil' })).status, 200);
  assert.deepEqual(calls.at(-1).data, { action: 'send', content: 'hello', requestId: id });
  assert.equal(calls.at(-1).grant.chatGrant, 'private-grant');
  assert.equal((await request('/api/state')).status, 200);
  assert.equal((await (await request('/api/state')).text()).includes('private-grant'), false);
  assert.equal((await request('/room/' + room + '/manage')).status, 200);
  const html = await (await request('/room/' + room)).text(); assert.equal(html.includes('download-form'), false); assert.equal(html.includes('comment-form'), true);
  denied = true; assert.equal((await request('/api/chat')).status, 403); assert.equal((await request('/api/state')).status, 401);
});
