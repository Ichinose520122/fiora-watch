import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { createApp } from '../src/server.js';
import { signTicket } from '../src/auth.js';
import { publicPreroll } from '../src/public-preroll.js';

const privateRoom = 'f'.repeat(24);
const auth = response => response.headers.get('set-cookie').split(';')[0];

async function fixture(t, overrides = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-public-'));
  const config = { dataDir, libraryDir: path.join(dataDir, 'library'), audience: 'http://localhost:9300',
    issuer: 'http://localhost:9200', hosts: ['cdn.example.com'], secret: randomBytes(32).toString('hex') };
  const payload = Buffer.alloc(600000, 42);
  let bridgeCalls = 0;
  const instance = createApp(config, {
    chat: async () => { bridgeCalls++; return { messages: [] }; },
    resolve: async url => ({ title: 'Public film', kind: 'mp4', source: 'private source', url }),
    requestMedia: async url => {
      const response = Readable.from([payload.subarray(0, 4096), payload.subarray(4096)]);
      response.headers = { 'content-length': String(payload.length), 'content-type': 'video/mp4' };
      response.statusCode = 200;
      return { response, url };
    },
    ...overrides,
  });
  const server = instance.app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  t.after(async () => {
    await instance.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const request = (url, cookie = '', body, room = 'public') => fetch(base + url, {
    method: body === undefined ? 'GET' : 'POST', signal: AbortSignal.timeout(6000),
    headers: { Origin: config.audience, Cookie: cookie, 'X-Watch-Request': '1', 'X-Watch-Room': room, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  async function login(admin) {
    const iat = Math.floor(Date.now() / 1000);
    const ticket = signTicket({ v: 1, iss: config.issuer, aud: config.audience, iat, exp: iat + 60,
      sub: randomBytes(12).toString('hex'), name: admin ? 'Host' : 'Member', admin, canControl: true,
      room: privateRoom, jti: randomBytes(16).toString('hex') }, config.secret);
    return auth(await request('/api/session', '', { ticket }));
  }
  const admin = await login(true);
  const configure = settings => request('/api/settings/cinema', admin, settings);
  const join = cookie => request('/api/public/join', cookie, {});
  const state = async cookie => (await request('/api/state', cookie)).json();
  async function open(cookie) {
    const response = await request('/api/events', cookie);
    assert.equal(response.status, 200);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let body = '';
    return async event => {
      while (true) {
        while (!body.includes('\n\n')) {
          const part = await reader.read();
          assert.equal(part.done, false);
          body += part.value;
        }
        const index = body.indexOf('\n\n');
        const block = body.slice(0, index);
        body = body.slice(index + 2);
        if (block.startsWith('event: ' + event + '\n')) return JSON.parse(block.split('data: ')[1]);
      }
    };
  }
  return { ...instance, admin, configure, state, join, login, request, open, payload, config, bridgeCalls: () => bridgeCalls };
}

test('the root room is opt-in and cannot grant a visitor private media or control', async t => {
  const { configure, join, state, request, admin, config, bridgeCalls } = await fixture(t);
  assert.equal((await join()).status, 404);
  assert.equal((await configure({ enabled: true, driftSeconds: 45 })).status, 400);
  assert.equal((await configure({ enabled: true, guests: false })).status, 200);
  assert.equal((await join()).status, 403);
  await configure({ guests: true });
  const guest = auth(await join());
  const first = await state(guest);
  assert.equal(first.id, 'public');
  assert.equal(first.canControl, false);
  assert.equal(first.user.guest, true);
  assert.equal((await state(auth(await join(guest)))).user.id, first.user.id);
  assert.equal((await request('/api/state', guest, undefined, privateRoom)).status, 403);
  for (const url of ['/api/settings/cinema', '/api/library', '/api/downloads', '/api/catalog/search?q=test']) {
    assert.equal((await request(url, guest)).status, 403);
  }
  for (const url of ['/api/control', '/api/media', '/api/public/moderate', '/api/settings/cinema']) {
    assert.equal((await request(url, guest, { enabled: true, action: 'play' })).status, 403);
  }
  fs.writeFileSync(path.join(config.libraryDir, 'chosen.mp4'), 'movie');
  fs.writeFileSync(path.join(config.libraryDir, 'other.mp4'), 'private');
  await join(admin);
  assert.equal((await request('/api/media', admin, { mode: 'local', id: 'local:chosen.mp4', revision: 0 })).status, 200);
  assert.equal(await (await request('/media/local/chosen.mp4', guest)).text(), 'movie');
  assert.equal((await request('/media/local/other.mp4', guest)).status, 403);
  assert.equal(bridgeCalls(), 0);
  await configure({ enabled: false });
  assert.equal((await request('/api/state', guest)).status, 401);
  assert.equal((await request('/api/state', admin, undefined, privateRoom)).status, 200);
});

test('public comments use SSE and stay out of Fiora; moderation and delegated control are enforced', async t => {
  const { configure, join, state, request, admin, login, open, bridgeCalls } = await fixture(t);
  await configure({ enabled: true });
  const guest = auth(await join());
  const member = await login(false);
  await join(member);
  const events = await open(guest);
  assert.deepEqual(await events('history'), []);
  const guestId = (await state(guest)).user.id;
  const memberId = (await state(member)).user.id;
  await open(member);
  const data = { content: 'Hello', requestId: randomUUID() };
  const send = () => request('/api/chat', guest, data);
  const comment = await (await send()).json();
  assert.equal((await events('comment')).id, comment.id);
  assert.equal((await (await send()).json()).id, comment.id);
  assert.equal((await (await request('/api/chat', member)).json()).messages.length, 1);
  assert.equal(bridgeCalls(), 0);
  const moderate = (id, action) => request('/api/public/moderate', admin, { id, action });
  assert.equal((await moderate(guestId, 'host')).status, 400);
  await moderate(guestId, 'mute');
  assert.equal((await state(guest)).cinema.canChat, false);
  assert.equal((await send()).status, 400);
  assert.equal((await state(member)).canControl, false);
  await moderate(memberId, 'host');
  assert.equal((await state(member)).canControl, true);
  await moderate(memberId, 'revoke');
  assert.equal((await state(member)).canControl, false);
  await moderate(guestId, 'kick');
  assert.equal((await join(guest)).status, 403);
  assert.deepEqual(await events('closed'), {});
});

test('public HLS waits for twelve continuous seconds of cached media despite out-of-order completion', async t => {
  const gate = Promise.withResolvers(), last = Promise.withResolvers();
  const seen = [];
  const { configure, join, state, request, admin, open } = await fixture(t, {
    resolve: async url => ({ title: 'VOD', kind: 'hls', url }),
    requestMedia: async url => {
      const manifest = url.endsWith('.m3u8');
      if (url.endsWith('/1.ts')) await gate.promise;
      const data = manifest ? Buffer.from('#EXTM3U\n#EXTINF:4,\n0.ts\n#EXTINF:4,\n1.ts\n#EXTINF:4,\n2.ts\n#EXT-X-ENDLIST') : Buffer.alloc(600000, 42);
      const response = Readable.from([data]);
      response.headers = { 'content-length': String(data.length), 'content-type': manifest ? 'application/vnd.apple.mpegurl' : 'video/mp2t' };
      response.statusCode = 200;
      if (!manifest) seen.push(url);
      if (url.endsWith('/2.ts')) last.resolve();
      return { response, url };
    },
  });
  await configure({ enabled: true });
  await join(admin);
  const guest = auth(await join());
  await open(guest);
  await open(admin);
  await request('/api/media', admin, { mode: 'online', url: 'https://cdn.example.com/v.m3u8', revision: 0 });
  const initial = await state(guest);
  const manifest = await (await request(initial.media.url, guest)).text();
  const first = manifest.split('\n').find(line => line.startsWith('/api/'));
  try {
    assert.equal((await (await request(first, guest)).arrayBuffer()).byteLength, 600000);
    await request('/api/logout', guest, {});
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('third segment did not start')), 3000);
      last.promise.then(() => { clearTimeout(timer); resolve(); });
    });
    assert.equal((await state(admin)).priming, true);
  } finally { gate.resolve(); }
  for (let i = 0; i < 100 && (await state(admin)).priming; i++) await new Promise(resolve => setTimeout(resolve, 20));
  const ready = await state(admin);
  assert.equal(ready.priming, false);
  assert.ok(ready.updatedAt < initial.updatedAt);
  assert.equal(seen.length, 3);
});

test('DASH preroll counts contiguous ranges once per track and ignores old selections', () => {
  const media = { kind: 'dash', youtubeDash: { tracks: [{ type: 'audio' }, { type: 'video' }] } };
  const room = { media, revision: 1 };
  let starts = 0;
  const preroll = publicPreroll(() => starts++);
  preroll.begin(room);
  const send = (type, time) => preroll.buffered(media, type, { time, duration: 6 }, type);
  send('audio', 0); send('audio', 6); send('video', 6); send('video', 6);
  assert.equal(starts, 0);
  send('video', 0);
  assert.equal(starts, 1);
  room.media = { kind: 'hls' };
  preroll.begin(room);
  send('video', 0); send('video', 6);
  assert.equal(starts, 1);
  preroll.cancel();
});

test('public relay buffers real data before shared start and one viewer cannot hold the room', async t => {
  const { configure, join, state, request, admin, open, payload } = await fixture(t);
  await configure({ enabled: true });
  await join(admin);
  const guest = auth(await join());
  await open(guest);
  assert.equal((await request('/api/media', admin, { mode: 'online', url: 'https://cdn.example.com/film.mp4', revision: 0 })).status, 200);
  const initial = await state(guest);
  assert.equal(initial.priming, true);
  assert.equal(initial.media.source, undefined);
  const response = await request(initial.media.url, guest);
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), payload);
  const ready = await state(guest);
  assert.equal(ready.priming, false);
  assert.ok(ready.updatedAt < initial.updatedAt && ready.updatedAt > ready.serverTime);
  assert.equal((await state(admin)).updatedAt, ready.updatedAt);
  const waiting = await request('/api/buffering', guest, { waiting: true, at: 0, revision: 1, mediaVersion: 1 });
  assert.deepEqual(await waiting.json(), { accepted: false });
  assert.equal((await state(admin)).paused, false);
});
