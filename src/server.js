import express from 'express';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyTicket, randomId } from './auth.js';
import { PUBLIC, createCinema } from './public-cinema.js';
import { publicPreroll } from './public-preroll.js';
import { Store, control, position } from './store.js';
import { MediaLibrary, safeFile } from './media.js';
import { resolveMedia } from './resolver.js';
import { loadConfig } from './config.js';
import { createChatBridge } from './chat.js';
import { createCatalog } from './catalog.js';
import { isBilibiliUrl, listBilibiliEpisodes, resolveBilibili, buildBilibiliManifest, requestBilibiliTrack, authenticatedBilibiliReader, mediaUrl, validateByteRange } from './bilibili.js';
import { listBilibiliSubtitles, fetchBilibiliSubtitle } from './bilibili-subtitles.js';
import { BilibiliAccount } from './bilibili-account.js';
import { YoutubeAccount } from './youtube-account.js';
import QRCode from 'qrcode';
import { pipeline } from 'node:stream/promises';
import { PassThrough } from 'node:stream';
import { publicAssets } from './assets.js';
import { MediaRelay } from './relay.js';
import { socialHosts, youtubeTrackUrl } from './social.js';
import { buildDashManifest } from './dash.js';
import { registerLibraryRoutes } from './library-api.js';
import { RelayCache } from './relay-cache.js';
import { RelayPrefetch, hlsSegments, dashSegments, mp4Ahead } from './prefetch.js';
import { cacheSettings, updateCacheSettings, cachePolicies, cacheProvider } from './cache-settings.js';

export const SESSION_MS = 180 * 60000;
const PLAYBACK_PREROLL_MS = 3000;

const here = path.dirname(fileURLToPath(import.meta.url));

export function createApp(config, dependencies = {}) {
  const app = express();
  const store = dependencies.store || new Store(config.dataDir);
  const sessions = new Map(); const streams = new Set(); const limits = new Map();
  const cinema = createCinema(store, streams);
  const preroll = publicPreroll(room => {
    room.updatedAt = Date.now() + PLAYBACK_PREROLL_MS;
    store.save(); publish(room);
  });
  const library = dependencies.library || new MediaLibrary(config, store);
  const account = dependencies.account || new BilibiliAccount(config);
  const youtube = dependencies.youtubeAccount || new YoutubeAccount(config);
  const readBilibili = authenticatedBilibiliReader(account);
  const resolveBili = input => resolveBilibili(input, config.hosts, readBilibili);
  const resolve = dependencies.resolve || ((input, hosts) => isBilibiliUrl(input) ? resolveBili(input) : resolveMedia(input, hosts, undefined, youtube));
  const chat = dependencies.chat || createChatBridge(config);
  const catalog = dependencies.catalog || createCatalog(config.hosts);
  const requestTrack = dependencies.requestTrack || requestBilibiliTrack;
  const listSubtitles = dependencies.listSubtitles || (media => listBilibiliSubtitles({ ...media.bilibili, source: media.source }, readBilibili));
  const fetchSubtitle = dependencies.fetchSubtitle || fetchBilibiliSubtitle;
  let subtitleCache = new WeakMap();
  const defaultRelay = new MediaRelay(config.hosts, dependencies.requestMedia);
  const platformRelays = new Map(Object.entries(socialHosts).map(([provider, hosts]) => [provider, new MediaRelay(hosts, dependencies.requestMedia)]));
  const relayFor = media => platformRelays.get(media?.provider) || defaultRelay;
  const relayStreams = new Set();
  const relayLimit = config.relayLimit ?? 256;
  function relayFull(req) {
    if (relayStreams.size >= relayLimit) return true;
    const shared = req.room.id === PUBLIC;
    let count = 0, own = 0;
    for (const active of relayStreams) {
      if (active.room !== req.room.id) continue;
      if (++count >= (shared ? 160 : 24)) return true;
      if (shared && active.session === req.session && ++own >= 8) return true;
    }
    return false;
  }
  let policies = cachePolicies(store.data.settings?.relayCache);
  const relayCache = new RelayCache({ directory: path.join(config.dataDir, 'relay-cache'), settings: () => policies });
  const congested = () => relayStreams.size >= Math.ceil(relayLimit * 0.75);
  const prefetch = new RelayPrefetch(congested, config.prefetchConcurrency ?? 3);
  const prefetchEnabled = () => store.data.settings?.prefetch !== false;
  const bufferWaitSeconds = () => store.data.settings?.bufferWaitSeconds ?? 20;
  const prefetchMinutes = () => store.data.settings?.prefetchMinutes ?? 5;
  let bufferedMp4Streams = 0;
  async function forwardMedia(response, res, media, range) {
    const timed = media.kind !== 'mp4' && prefetchEnabled() && relayCache.policy(cacheProvider(media)).enabled;
    const prefix = !timed && preroll.prefix(media, response);
    if (prefix) return pipeline(response, prefix, res);
    // Native players commonly use an open-ended GET. Read ahead on that same
    // connection instead of issuing a competing request for the same bytes.
    if (media.kind !== 'mp4' || (range && !/^bytes=\d+-$/.test(range)) || bufferedMp4Streams >= 4 ||
        !prefetchEnabled() || !relayCache.policy(cacheProvider(media)).enabled) return pipeline(response, res);
    bufferedMp4Streams++;
    try { await pipeline(response, new PassThrough({ highWaterMark: 1024 * 1024 }), res); }
    finally { bufferedMp4Streams--; }
  }
  const playbackSettings = () => {
    return { delivery: 'proxy', bilibiliDelivery: 'proxy', prefetch: prefetchEnabled(), prefetchMinutes: prefetchMinutes(), bufferWaitSeconds: bufferWaitSeconds(), relayCache: cacheSettings(store.data.settings?.relayCache), cacheUsage: relayCache.stats() };
  };
  const refreshing = new Map();
  const invitationUpdates = new Map();
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.set({ 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https: data:; media-src 'self' https: blob:; connect-src 'self' https:; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'" }); next();
  });
  app.get('/health', (_req, res) => res.json({ ok: true }));
  app.use(express.json({ limit: '128kb' }));
  const cookieId = req => /(?:^|;\s*)watch_session=([a-f0-9]{48})(?:;|$)/.exec(req.headers.cookie || '')?.[1];
  const sameOrigin = (req, res, next) => {
    if (req.headers.origin !== config.audience || req.headers['x-watch-request'] !== '1') return res.status(403).json({ error: '请求来源无效' });
    next();
  };
  const throttle = (key, maximum) => {
    const now = Date.now(); let item = limits.get(key);
    if (!item || item.since < now - 60000) { item = { since: now, count: 0 }; limits.set(key, item); }
    if (++item.count > maximum) throw new Error('操作过于频繁，请稍后重试');
  };
  app.post('/api/session', sameOrigin, (req, res) => {
    throttle(`login:${req.socket.remoteAddress}`, 60);
    const payload = verifyTicket(req.body?.ticket, config);
    store.consumeTicket(payload);
    let id = cookieId(req); let session = sessions.get(id);
    if (!session || session.user.id !== payload.sub) {
      if (sessions.size >= 2000) throw new Error('影院会话数量已达上限');
      id = randomId(); session = { user: {}, grants: {} }; sessions.set(id, session);
    }
    session.user = { id: payload.sub, name: payload.name, avatar: typeof payload.avatar === 'string' ? payload.avatar : '', admin: payload.admin };
    session.grants[payload.room] = { canControl: payload.canControl, expires: Date.now() + SESSION_MS,
      chatGrant: typeof payload.chatGrant === 'string' && payload.chatGrant.length <= 4096 ? payload.chatGrant : '' };
    store.room(payload.room);
    res.cookie('watch_session', id, { httpOnly: true, sameSite: 'strict', secure: config.audience.startsWith('https:'), maxAge: SESSION_MS, path: '/' });
    res.json({ room: payload.room });
  });
  const hasPrivate = session => Object.entries(session.grants).some(([key, grant]) => key !== PUBLIC && grant.expires > Date.now());
  app.post('/api/public/join', sameOrigin, (req, res) => {
    if (!cinema.settings.enabled) return res.status(404).json({ error: '公共放映室尚未开放，请从 Fiora 邀请进入私人影院' });
    let id = cookieId(req);
    let session = sessions.get(id);
    if (session?.removedUntil > Date.now()) return res.status(403).json({ error: '已被移出公共放映室' });
    if (session && !session.user.guest && !hasPrivate(session)) session = undefined;
    if (!session || (session.user.guest && !(session.grants.public?.expires > Date.now()))) {
      if (!cinema.settings.guests) return res.status(403).json({ error: '请先从 Fiora 邀请进入影院，再打开公共放映室' });
      if (sessions.size >= 1800 || cinema.full({})) return res.status(503).json({ error: '公共放映室已满' });
      throttle('public-join:' + req.socket.remoteAddress, 180);
      const guest = randomId();
      id = randomId();
      session = { user: { id: 'guest-' + guest, name: '游客#' + guest.slice(0, 5), guest: true, admin: false }, grants: {} };
      sessions.set(id, session);
    }
    if (!cinema.permitted(session.user)) return res.status(403).json({ error: '当前无法加入公共放映室' });
    if (cinema.full(session.user)) return res.status(503).json({ error: '公共放映室已满' });
    const expiry = session.user.guest ? Date.now() + SESSION_MS :
      Math.max(...Object.entries(session.grants).filter(([key]) => key !== PUBLIC).map(([, grant]) => grant.expires));
    if (!session.grants.public) {
      session.grants.public = { get canControl() { return cinema.canControl(session.user); } };
    }
    session.grants.public.expires = expiry;
    store.room(PUBLIC);
    if (session.user.guest) res.cookie('watch_session', id, { httpOnly: true, sameSite: 'strict', secure: config.audience.startsWith('https:'), maxAge: SESSION_MS, path: '/' });
    res.json({ room: PUBLIC });
  });
  const authenticate = (req, res, next) => {
    const session = sessions.get(cookieId(req));
    if (!session || !Object.values(session.grants).some(grant => grant.expires > Date.now())) return res.status(401).json({ error: '影院登录已过期，请从 Fiora 重新进入' });
    req.session = session; next();
  };
  app.use('/api', authenticate);
  app.use('/api', (req, res, next) => req.method === 'POST' ? sameOrigin(req, res, next) : next());
  const admin = (req, res, next) => req.session.user.admin ? next() : res.status(403).json({ error: '只有站点管理员可以使用此功能' });
  function refreshPublic() {
    const room = store.data.rooms[PUBLIC];
    if (!room) return;
    for (const session of sessions.values()) {
      if (!session.grants.public || cinema.permitted(session.user)) continue;
      session.grants.public.expires = 0;
    }
    for (const active of relayStreams) if (active.room === PUBLIC && active.grant.expires <= Date.now()) active.controller.abort();
    for (const stream of streams) if (stream.room === room && stream.grant.expires <= Date.now()) {
      stream.res.end('event: closed\ndata: {}\n\n');
      streams.delete(stream);
    }
    if (!cinema.settings.enabled) pauseEmpty(room);
    else { publish(room); checkEmpty(room); }
  }
  app.get('/api/settings/cinema', admin, (_req, res) => res.json(cinema.settings));
  app.post('/api/settings/cinema', admin, (req, res) => {
    cinema.configure(req.body); refreshPublic(); res.json(cinema.settings);
  });
  app.post('/api/public/moderate', admin, (req, res) => {
    cinema.moderate(req.body);
    if (req.body.action === 'kick') {
      for (const session of sessions.values()) if (session.user.id === req.body.id) session.removedUntil = Date.now() + SESSION_MS;
    }
    refreshPublic(); res.json({ ok: true });
  });
  app.get('/api/settings/playback', admin, (_req, res) => res.json(playbackSettings()));
  app.get('/api/youtube/account', admin, (_req, res) => res.json(youtube.status()));
  app.post('/api/youtube/account', admin, async (req, res) => {
    throttle(`youtube-bind:${req.session.user.id}`, 6);
    res.json(await youtube.bind(req.body?.cookies));
  });
  app.post('/api/youtube/account/logout', admin, (_req, res) => res.json(youtube.remove()));
  app.post('/api/settings/playback', admin, async (req, res) => {
    const delivery = req.body?.delivery ?? req.body?.bilibiliDelivery ?? playbackSettings().delivery;
    if (!['proxy', 'direct'].includes(delivery)) throw new Error('请选择直连或服务器中继');
    const settings = req.body?.relayCache === undefined ? cacheSettings(store.data.settings?.relayCache) : updateCacheSettings(store.data.settings?.relayCache, req.body.relayCache);
    const enabled = req.body?.prefetch ?? prefetchEnabled();
    if (typeof enabled !== 'boolean') throw new Error('预取开关无效');
    const minutes = req.body?.prefetchMinutes ?? prefetchMinutes();
    if (!Number.isInteger(minutes) || minutes < 2 || minutes > 5) throw new Error('预取时长应为 2 至 5 分钟');
    const seconds = req.body?.bufferWaitSeconds ?? bufferWaitSeconds();
    if (!Number.isInteger(seconds) || seconds < 15 || seconds > 30) throw new Error('缓冲等待上限应为 15 至 30 秒');
    store.data.settings = { ...store.data.settings, bufferWaitSeconds: seconds, prefetchMinutes: minutes, delivery: 'proxy', bilibiliDelivery: 'proxy', prefetch: enabled, relayCache: settings };
    policies = cachePolicies(settings);
    prefetch.cancel();
    store.save(); await relayCache.prune(); res.json(playbackSettings());
  });
  app.get('/api/bilibili/account', admin, async (_req, res) => res.json(await account.publicStatus()));
  app.post('/api/bilibili/account/refresh', admin, async (req, res) => {
    throttle(`bili-refresh:${req.session.user.id}`, 6);
    res.json(await account.publicStatus({ refresh: true }));
  });
  app.post('/api/bilibili/account/login', admin, async (req, res) => {
    throttle(`bili-login:${req.session.user.id}`, 6);
    const result = await account.start(cookieId(req));
    res.json({ id: result.id, expiresAt: result.expiresAt, qrImage: await QRCode.toDataURL(result.qrUrl, { width: 256, margin: 2, errorCorrectionLevel: 'M' }) });
  });
  app.post('/api/bilibili/account/poll', admin, async (req, res) => {
    throttle(`bili-poll:${req.session.user.id}`, 30);
    const result = await account.poll(cookieId(req), req.body?.id);
    subtitleCache = new WeakMap(); res.json(result);
  });
  app.post('/api/bilibili/account/logout', admin, async (_req, res) => {
    await account.remove(); subtitleCache = new WeakMap(); res.json(await account.publicStatus());
  });
  const roomAccess = (req, res, next) => {
    const roomId = req.headers['x-watch-room'] || req.query.room;
    if (roomId !== PUBLIC && (typeof roomId !== 'string' || !/^(?:[a-f0-9]{24}|[a-f0-9]{48})$/.test(roomId))) return res.status(400).json({ error: '房间编号无效' });
    if (roomId === PUBLIC && !cinema.permitted(req.session.user)) return res.status(403).json({ error: '当前无法加入公共放映室' });
    const grant = req.session.grants[roomId];
    if (!grant || grant.expires <= Date.now()) return res.status(403).json({ error: '没有此影院权限，请从对应聊天重新进入' });
    req.grant = grant; req.room = store.room(roomId); next();
  };
  const trackPath = (room, index) => `/api/bilibili/track?room=${room.id}&version=${room.mediaVersion}&track=${index}`;
  const publicMedia = room => {
    if (!room.media) return null;
    const { bilibili, youtubeDash, ...media } = room.media;
    const relay = relayFor(media);
    if (youtubeDash) {
      media.playbackMode = 'proxy';
      media.url = `/api/youtube/manifest?room=${room.id}&version=${room.mediaVersion}`;
    } else if (bilibili) {
      media.provider = 'bilibili';
      media.playbackMode = 'proxy';
      media.url = media.kind === 'dash' ? `/api/bilibili/manifest?room=${room.id}&version=${room.mediaVersion}` : trackPath(room, 0);
      const labels = { 6: '240P', 16: '360P', 32: '480P', 64: '720P', 74: '720P 60帧', 80: '1080P', 112: '1080P 高码率', 116: '1080P 60帧', 120: '4K', 125: 'HDR', 126: '杜比视界', 127: '8K' };
      media.qualities = bilibili.tracks.filter(track => track.type === 'video').map(track => ({ id: track.id, representationId: track.id, label: labels[track.quality] || `${Math.min(track.width, track.height)}P`, width: track.width, height: track.height, frameRate: track.frameRate }));
    } else if (['hls', 'mp4'].includes(media.kind) && /^https?:\/\//i.test(media.url)) {
      media.playbackMode = 'proxy';
      if (media.source === media.url) delete media.source;
      media.url = relay.path(room);
    }
    return media;
  };
  const roomViewers = room => {
    const seen = new Map();
    for (const stream of streams) {
      if (stream.room !== room) continue;
      const { id, name, avatar } = stream.session.user;
      if (id && !seen.has(id)) seen.set(id, { id, name, avatar: avatar || '' });
    }
    return [...seen.values()];
  };
  const snapshot = (room, session, grant) => {
    const { youtubeDelivery, openedInvitations, playlist = [], ...state } = room;
    if (room.id === PUBLIC) {
      const media = publicMedia(room);
      if (media && !grant.canControl) {
        for (const key of Object.keys(media)) if (!['title', 'url', 'kind', 'provider', 'playbackMode', 'qualities', 'cover'].includes(key)) delete media[key];
      }
      return { id: PUBLIC, position: room.position, updatedAt: room.updatedAt, revision: room.revision, paused: room.paused,
        mediaVersion: room.mediaVersion, ended: room.ended, media, priming: preroll.active(room),
        serverTime: Date.now(), user: session.user, canControl: grant.canControl, fioraUrl: config.issuer,
        cinema: cinema.info(session.user), playlist: playlist.map(({ id, title }) => ({ id, title })) };
    }
    return { ...state, playlist: playlist.map(({ id, title }) => ({ id, title })), media: publicMedia(room), serverTime: Date.now(), user: session.user, canControl: grant.canControl, fioraUrl: config.issuer, viewers: roomViewers(room) };
  };
  const publish = room => {
    for (const stream of streams) if (stream.room.id === room.id) stream.res.write(`data: ${JSON.stringify(snapshot(room, stream.session, stream.grant))}\n\n`);
  };
  app.get('/api/state', roomAccess, (req, res) => res.json({ ...snapshot(req.room, req.session, req.grant), publicEnabled: cinema.settings.enabled }));
  app.use('/api/catalog', (req, res, next) => req.session.user.guest ? res.status(403).json({ error: '请登录后搜索影片' }) : next());
  app.get('/api/catalog/search', roomAccess, async (req, res) => {
    throttle(`catalog:${req.session.user.id}`, 30);
    res.json(await catalog.search(req.query.q, req.query.page || 1));
  });
  app.get('/api/catalog/episodes', roomAccess, async (req, res) => {
    throttle(`catalog:${req.session.user.id}`, 30);
    res.json(isBilibiliUrl(req.query.url) ? await listBilibiliEpisodes(req.query.url, config.hosts, readBilibili) : await catalog.episodes(req.query.url));
  });
  app.get('/api/youtube/manifest', roomAccess, (req, res) => {
    const room = req.room;
    if (!room.media?.youtubeDash || String(room.mediaVersion) !== req.query.version) return res.sendStatus(404);
    const relay = relayFor(room.media);
    res.type('application/dash+xml').send(buildDashManifest(room.media.youtubeDash, track =>
      relay.path(room, track.type), { discoverRanges: true }));
  });
  const cacheKey = (room, url, range) => JSON.stringify([room.id, room.mediaVersion, url, range || '']);
  const isSegment = (url, type) => /^(video|audio)\//i.test(type || '') || /\.(ts|m4s|mp4|m4a|aac|webm)(?:[?#]|$)/i.test(url);

  // Observe only authorized foreground GETs. A manifest alone never downloads every rendition.
  function audienceExpiry(room) {
    let expires = 0;
    for (const stream of streams) if (stream.room === room) expires = Math.max(expires, stream.grant.expires);
    return expires;
  }
  function observeGet(room, revision, url, range, response, load, type) {
    const media = room.media, provider = cacheProvider(media);
    if (!provider || !prefetchEnabled() || !relayCache.policy(provider).enabled) return;
    const valid = () => room.media === media && room.revision === revision && !room.paused &&
      prefetchEnabled() && relayCache.policy(provider).enabled && audienceExpiry(room) > Date.now();
    const contentRange = response.headers['content-range'];
    if (media.kind === 'dash' && response.statusCode === 206) {
      const start = /^bytes (\d+)-/.exec(contentRange || '');
      const size = Number(response.headers['content-length']);
      if (start && Number(start[1]) < 256 * 1024 && size > 0 && size <= 256 * 1024) {
        let length = 0; const chunks = [];
        response.on('data', chunk => { length += chunk.length; if (length <= size) chunks.push(Buffer.from(chunk)); });
        response.once('end', () => {
          if (room.media === media && length === size) prefetch.remember(media, url, dashSegments(Buffer.concat(chunks), Number(start[1]), url));
        });
      }
    }
    response.once('end', () => {
      if (!valid()) return;
      const plan = prefetch.match(media, url, range);
      if (!plan && media.kind !== 'mp4') return;
      if (plan && preroll.active(room) && relayCache.has(provider, cacheKey(room, url, range))) {
        preroll.buffered(media, plan.lane, plan.current, type);
      }
      const warm = async (task, interrupt) => {
        const signal = AbortSignal.any([interrupt, AbortSignal.timeout(Math.max(1, audienceExpiry(room) - Date.now()))]);
        const ok = await relayCache.warm(provider, cacheKey(room, task.url, task.range), () => load(task, signal), {
          signal, cacheable: upstream => {
            const source = upstream.response;
            if (relayFor(media).isManifest(task, upstream) || (!task.range && source.statusCode !== 200)) return false;
            if (task.range && (source.statusCode !== 206 || source.headers['content-range']?.split('/')[0] !== task.range.replace('=', ' '))) return false;
            return media.kind === 'dash' || isSegment(task.url, source.headers['content-type']);
          },
        });
        if (ok && plan && !signal.aborted && valid()) preroll.buffered(media, plan.lane, task, type);
        return ok;
      };
      if (plan) prefetch.follow(room, plan, valid, warm, () => position(room), prefetchMinutes() * 60);
      else prefetch.queue(room, url, mp4Ahead(url, range, contentRange), valid, warm);
    });
  }
  // Signed URLs may expire mid-film. Only resume a byte range against the same encoded file.
  const youtubeRefreshes = new WeakMap();
  async function reopenYoutubeTrack(room, media, resource, type, range, signal, relay) {
    const currentTrack = () => media.youtubeDash.tracks.find(track => track.type === type);
    if (currentTrack()?.url === resource.url) {
      let entry = youtubeRefreshes.get(media);
      if (!entry || Date.now() - entry.started > 60000) {
        const refresh = async () => {
          const renewed = await resolve(media.source, config.hosts);
          if (room.media !== media) throw new Error('房间已切换影片');
          const tracks = media.youtubeDash.tracks.map(old => {
            const match = renewed.youtubeDash?.tracks.find(t => t.type === old.type && t.codecs === old.codecs);
            if (!match) throw new Error('YouTube 轨道已改变，请重新选片');
            const a = new URL(old.url), b = new URL(youtubeTrackUrl(match.url));
            for (const key of ['itag', 'clen', 'lmt']) {
              if (!a.searchParams.get(key) || a.searchParams.get(key) !== b.searchParams.get(key)) {
                throw new Error('YouTube 轨道版本已改变，请重新选片');
              }
            }
            return { ...old, url: b.href };
          });
          media.youtubeDash.tracks = tracks;
          store.save();
        };
        entry = { started: Date.now(), promise: refresh() };
        youtubeRefreshes.set(media, entry);
      }
      await entry.promise;
    }
    if (room.media !== media || signal.aborted) throw new Error('本次播放请求已结束');
    return relay.open({ ...resource, url: currentTrack().url }, range, signal);
  }
  app.get('/api/media/relay', roomAccess, async (req, res, next) => {
    const media = req.room.media;
    const relay = relayFor(media);
    if (!media || media.bilibili || String(req.room.mediaVersion) !== req.query.version || typeof req.query.resource !== 'string') return res.sendStatus(404);
    let resource;
    if (media.youtubeDash) {
      const track = media.youtubeDash.tracks.find(item => item.type === req.query.resource);
      if (track) resource = { url: youtubeTrackUrl(track.url), manifest: false };
    } else if (['hls', 'mp4'].includes(media.kind) && /^https?:\/\//i.test(media.url)) {
      resource = relay.resource(req.room, req.query.resource);
    }
    if (!resource) return res.sendStatus(404);
    if (relayFull(req)) return res.status(503).json({ error: '中继请求过多，请稍后重试' });
    const controller = new AbortController();
    const selection = { id: req.room.id, mediaVersion: req.room.mediaVersion, media };
    const revision = req.room.revision;
    const active = { room: req.room.id, session: req.session, grant: req.grant, controller }; relayStreams.add(active);
    if (congested()) prefetch.interrupt();
    const expiry = setTimeout(() => controller.abort(), Math.max(1, req.grant.expires - Date.now()));
    const abort = () => controller.abort(); res.on('close', abort);
    try {
      const range = validateByteRange(req.headers.range);
      const provider = cacheProvider(media);
      const load = async () => {
        try { return await relay.open(resource, range, controller.signal); }
        catch (error) {
          if (!media.youtubeDash || !media.source || !/HTTP (403|410)$/.test(error.message) ||
              req.room.media !== media || controller.signal.aborted) throw error;
          return reopenYoutubeTrack(req.room, media, resource, req.query.resource, range, controller.signal, relay);
        }
      };
      const upstream = provider && req.method === 'GET' && !resource.manifest
        ? await relayCache.open(provider, cacheKey(selection, resource.url, range), load, {
          signal: controller.signal,
          cacheable: value => !relay.isManifest(resource, value) && (media.youtubeDash || isSegment(resource.url, value.response.headers['content-type'])),
        }) : await load();
      const response = upstream.response;
      if (req.room.media !== media || req.grant.expires <= Date.now()) { response.destroy(); return res.sendStatus(409); }
      res.set({ 'X-Accel-Buffering': 'no', 'Cache-Control': 'no-store, no-transform' });
      if (response.statusCode === 416) {
        res.status(416).set('Content-Length', '0');
        if (response.headers['content-range']) res.set('Content-Range', response.headers['content-range']);
        response.destroy(); return res.end();
      }
      if (relay.isManifest(resource, upstream)) {
        const manifest = await relay.manifest(selection, upstream, controller.signal, (text, base) => {
          if (prefetchEnabled() && relayCache.policy(provider).enabled) prefetch.remember(media, resource.url, hlsSegments(text, base));
        });
        if (req.room.media !== media || req.grant.expires <= Date.now()) return res.sendStatus(409);
        return res.type('application/vnd.apple.mpegurl').send(manifest);
      }
      const contentType = String(response.headers['content-type'] || '');
      res.status(response.statusCode).type(/^(?:video\/|audio\/|application\/(?:octet-stream|mp4)(?:;|$))/i.test(contentType) ? contentType : media.kind === 'mp4' ? 'video/mp4' : 'application/octet-stream');
      for (const name of ['content-length', 'content-range', 'accept-ranges', 'content-encoding']) if (response.headers[name]) res.set(name, response.headers[name]);
      if (req.method === 'HEAD') { response.destroy(); return res.end(); }
      observeGet(req.room, revision, resource.url, range, response, (task, signal) => relay.open({ url: task.url, manifest: false }, task.range || undefined, signal), media.youtubeDash ? req.query.resource : undefined);
      await forwardMedia(response, res, media, range);
    } catch (error) { if (!res.headersSent && !res.destroyed) next(error); else res.destroy(); }
    finally { relayStreams.delete(active); clearTimeout(expiry); res.off('close', abort); controller.abort(); prefetch.wake(); }
  });
  const bilibiliAccess = (req, res, next) => {
    if (!req.room.media?.bilibili || String(req.room.mediaVersion) !== req.query.version) return res.status(404).json({ error: '影片已切换，请刷新播放页' });
    next();
  };
  app.get('/api/bilibili/manifest', roomAccess, bilibiliAccess, (req, res) => {
    res.type('application/dash+xml').send(buildBilibiliManifest(req.room.media, (_track, index) => trackPath(req.room, index)));
  });
  async function subtitlesFor(media) {
    let cached = subtitleCache.get(media);
    if (!cached || cached.expires <= Date.now()) {
      cached = { expires: Date.now() + 60000, tracks: new Map(), pending: Promise.resolve().then(() => listSubtitles(media)) };
      subtitleCache.set(media, cached);
      cached.pending.catch(() => { if (subtitleCache.get(media) === cached) subtitleCache.delete(media); });
    }
    return { cached, result: await cached.pending };
  }
  app.get('/api/bilibili/subtitles', roomAccess, bilibiliAccess, async (req, res) => {
    throttle(`subtitles:${req.session.user.id}`, 60);
    const media = req.room.media; const { result } = await subtitlesFor(media);
    if (req.room.media !== media || req.grant.expires <= Date.now()) return res.sendStatus(409);
    res.json({ status: result.status, message: result.message, subtitles: result.subtitles.map(track => ({ id: track.id, label: track.label, language: track.language,
      url: `/api/bilibili/subtitle?room=${req.room.id}&version=${req.room.mediaVersion}&id=${encodeURIComponent(track.id)}` })) });
  });
  app.get('/api/bilibili/subtitle', roomAccess, bilibiliAccess, async (req, res) => {
    if (typeof req.query.id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(req.query.id)) return res.sendStatus(404);
    throttle(`subtitle-file:${req.session.user.id}`, 60);
    const media = req.room.media; const { cached, result } = await subtitlesFor(media);
    const track = result.subtitles.find(item => item.id === req.query.id);
    if (!track) return res.sendStatus(404);
    if (!cached.tracks.has(track.id)) {
      const pending = Promise.resolve().then(() => fetchSubtitle(track)); cached.tracks.set(track.id, pending);
      pending.catch(() => cached.tracks.delete(track.id));
    }
    const text = await cached.tracks.get(track.id);
    if (req.room.media !== media || req.grant.expires <= Date.now()) return res.sendStatus(409);
    res.type('text/vtt').send(text);
  });
  app.get('/api/bilibili/track', roomAccess, bilibiliAccess, async (req, res, next) => {
    if (typeof req.query.track !== 'string' || !/^\d{1,2}$/.test(req.query.track)) return res.sendStatus(404);
    const index = Number(req.query.track); const media = req.room.media;
    const revision = req.room.revision;
    if (!media.bilibili.tracks[index]) return res.sendStatus(404);
    if (relayFull(req)) return res.status(503).json({ error: '播放请求过多，请稍后重试' });
    const controller = new AbortController();
    const active = { room: req.room.id, session: req.session, grant: req.grant, controller }; relayStreams.add(active);
    if (congested()) prefetch.interrupt();
    const expiry = setTimeout(() => controller.abort(), Math.max(1, req.grant.expires - Date.now()));
    const abort = () => controller.abort(); res.on('close', abort);
    try {
      const range = validateByteRange(req.headers.range);
      const trackUrl = mediaUrl(media.bilibili.tracks[index].url);
      const load = async () => {
        try { return await requestTrack(media.bilibili.tracks[index], range, controller.signal); }
        catch (error) {
          // Refresh expired CDN links, retaining exactly the same DASH representations.
          if (!/HTTP (403|410)/.test(error.message)) throw error;
          const key = `${req.room.id}:${req.query.version}`;
          if (!refreshing.has(key)) refreshing.set(key, resolveBili(media.source).finally(() => refreshing.delete(key)));
          const renewed = await refreshing.get(key);
          if (req.room.media !== media) throw new Error('影片已切换，请刷新播放页');
          const replacements = media.bilibili.tracks.map(old => renewed.bilibili.tracks.find(track => track.id === old.id && track.codecs === old.codecs && track.bandwidth === old.bandwidth && track.initialization === old.initialization && track.indexRange === old.indexRange));
          if (replacements.some(track => !track)) throw new Error('B站片源已改变，请重新选择当前分P');
          media.bilibili.tracks = replacements; store.save();
          return requestTrack(media.bilibili.tracks[index], range, controller.signal);
        }
      };
      const upstream = req.method === 'GET' ? await relayCache.open('bilibili', cacheKey(req.room, trackUrl, range), load, { signal: controller.signal }) : await load();
      if (req.grant.expires <= Date.now() || req.room.media !== media) { upstream.response.destroy(); return res.sendStatus(403); }
      const response = upstream.response;
      res.status(response.statusCode).type(media.bilibili.tracks[index].mimeType);
      // Keep range responses streaming through reverse proxies without buffering
      // or transforming the byte representation used by DASH SegmentBase.
      res.set({ 'X-Accel-Buffering': 'no', 'Cache-Control': 'no-store, no-transform' });
      for (const name of ['content-length', 'content-range', 'accept-ranges']) if (response.headers[name]) res.set(name, response.headers[name]);
      if (response.statusCode === 416 || req.method === 'HEAD') { response.destroy(); if (response.statusCode === 416) res.set('Content-Length', '0'); return res.end(); }
      const track = media.bilibili.tracks[index];
      if (mediaUrl(track.url) === trackUrl) observeGet(req.room, revision, trackUrl, range, response, (task, signal) => requestTrack(track, task.range, signal), track.type);
      await forwardMedia(response, res, media, range);
    } catch (error) { if (!res.headersSent && !res.destroyed) next(error); else res.destroy(); }
    finally { relayStreams.delete(active); clearTimeout(expiry); res.off('close', abort); controller.abort(); prefetch.wake(); }
  });
  app.get('/api/chat', roomAccess, async (req, res) => {
    throttle(`read:${req.session.user.id}`, 120);
    if (req.room.id === PUBLIC) return res.json({ messages: cinema.messages });
    const revision = req.query.revision;
    const conditional = typeof revision === 'string' && /^(?:[a-f0-9]{64})?$/.test(revision);
    try { res.json(await chat(req.grant, { action: 'read', ...(conditional ? { revision } : {}) })); }
    catch (error) {
      if ([401, 403].includes(error.status)) req.grant.expires = 0;
      throw error;
    }
  });
  app.post('/api/chat', roomAccess, async (req, res) => {
    if (req.room.id === PUBLIC) {
      throttle('public-chat:' + req.session.user.id, 30);
      return res.json(cinema.send(req.session, req.body));
    }
    throttle(`comment:${req.session.user.id}`, 30);
    if (typeof req.body?.content !== 'string' || req.body.content.length > 2048 || !req.body.content.trim() ||
        !/^[a-f0-9-]{36}$/.test(req.body.requestId)) throw new Error('评论或发送编号无效');
    res.json(await chat(req.grant, { action: 'send', content: req.body.content, requestId: req.body.requestId }));
  });
  // Each tab owns a renewable hold on this media revision. A disconnected tab
  // or a permanently broken decoder must never stop the other viewers forever.
  function reconcileBuffering(room, now = Date.now()) {
    if (!room.buffering) return;
    for (const stream of streams) {
      if (stream.room === room && stream.holdRevision === room.revision &&
          stream.holdUntil > now && stream.grant.expires > now) return;
    }
    room.buffering = false;
    room.updatedAt = Math.max(room.updatedAt, now);
    store.save(); publish(room);
  }
  app.post('/api/buffering', roomAccess, (req, res) => {
    if (req.room.id === PUBLIC) return res.json({ accepted: false });
    const { client, revision, mediaVersion, waiting, at } = req.body;
    const room = req.room;
    const stream = [...streams].find(s => s.room === room && s.session === req.session && s.client && s.client === client);
    if (!stream || revision !== room.revision || mediaVersion !== room.mediaVersion || room.paused || !room.media) return res.json({ accepted: false });
    if (typeof waiting !== 'boolean' || !Number.isFinite(at) || at < 0) throw new Error('缓冲状态无效');
    const now = Date.now();
    if (!waiting) {
      clearTimeout(stream.holdTimer);
      stream.holdUntil = 0;
      stream.holdRevision = undefined;
      reconcileBuffering(room, now);
    } else {
      if (stream.holdRevision !== revision) {
        stream.holdRevision = revision;
        stream.holdDeadline = now + bufferWaitSeconds() * 1000;
      }
      stream.holdUntil = Math.min(now + 12000, stream.holdDeadline);
      clearTimeout(stream.holdTimer);
      if (stream.holdUntil <= now) {
        reconcileBuffering(room, now);
        return res.json({ accepted: false });
      }
      stream.holdTimer = setTimeout(() => reconcileBuffering(room), stream.holdUntil - now);
      stream.holdTimer.unref();
      if (!room.buffering) {
        const clock = position(room, now);
        room.position = Math.min(clock, Math.max(0, clock - 2, at));
        room.buffering = true;
        store.save(); publish(room);
      }
    }
    res.json({ accepted: true });
  });
  let emptyTimer;
  let closing = false;
  function checkEmpty(room) {
    if (closing || room.id !== PUBLIC || [...streams].some(s => s.room === room)) return;
    prefetch.cancel(room);
    clearTimeout(emptyTimer);
    emptyTimer = setTimeout(() => pauseEmpty(room), 10000);
    emptyTimer.unref();
  }
  function pauseEmpty(room) {
    if (room.id !== PUBLIC || [...streams].some(s => s.room === room)) return;
    prefetch.cancel(room);
    if (room.paused || !room.media) return;
    preroll.cancel();
    control(room, { action: 'pause', revision: room.revision });
    store.save();
  }
  app.get('/api/events', roomAccess, (req, res) => {
    const shared = req.room.id === PUBLIC;
    if (shared && (cinema.full(req.session.user) || [...streams].filter(s => s.room === req.room && s.session === req.session).length >= 3)) {
      return res.status(503).json({ error: '观众或同时打开的页面已达上限' });
    }
    if (streams.size >= 100) throw new Error('影院连接数量已达上限');
    res.set({ 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no', Connection: 'keep-alive' }); res.flushHeaders();
    const beforeCount = shared ? 0 : roomViewers(req.room).length;
    const client = typeof req.query.client === 'string' && /^[a-f0-9-]{36}$/.test(req.query.client) ? req.query.client : undefined;
    const stream = { res, client, room: req.room, session: req.session, grant: req.grant }; streams.add(stream);
    res.write(`data: ${JSON.stringify(snapshot(req.room, req.session, req.grant))}\n\n`);
    if (shared) {
      clearTimeout(emptyTimer);
      cinema.connect(stream);
    } else if (roomViewers(req.room).length !== beforeCount) {
      for (const other of streams) if (other !== stream && other.room.id === req.room.id) other.res.write(`data: ${JSON.stringify(snapshot(req.room, other.session, other.grant))}\n\n`);
    }
    req.on('close', () => {
      const prevCount = shared ? 0 : roomViewers(req.room).length;
      clearTimeout(stream.holdTimer);
      streams.delete(stream);
      if (shared) return checkEmpty(req.room);
      reconcileBuffering(req.room);
      if (![...streams].some(other => other.room === req.room)) prefetch.cancel(req.room);
      else if (roomViewers(req.room).length !== prevCount) publish(req.room);
    });
  });
  app.post('/api/control', roomAccess, async (req, res) => {
    if (!req.grant.canControl) return res.status(403).json({ error: '此影院授权仅可观看，请从 Fiora 重新进入' });
    throttle(req.session.user.id, 120);
    control(req.room, req.body);
    if (req.room.id === PUBLIC && preroll.active(req.room)) {
      preroll.cancel(); req.room.updatedAt = Date.now();
    }
    req.room.buffering = false; prefetch.cancel(req.room); store.save(); publish(req.room);
    checkEmpty(req.room);
    if (req.body.action === 'ended' && req.room.playlist?.length) {
      return res.json(await playQueued(req, req.room.playlist[0], req.room.revision));
    }
    res.json({ ok: true });
  });
  app.post('/api/media', roomAccess, async (req, res) => {
    if (!req.grant.canControl) return res.status(403).json({ error: '此影院授权仅可观看，请从 Fiora 重新进入' });
    throttle(`media:${req.session.user.id}`, 15);
    const { revision, mode, url, fromInvite } = req.body;
    const room = req.room;
    if (mode === 'enqueue') {
      if (typeof url !== 'string' || !url.trim() || url.length > 4096) throw new Error('视频地址格式错误');
      const source = url.trim();
      const checkQueue = () => {
        if (!req.grant.canControl) throw new Error('播放权限已变更');
        if (req.grant.expires <= Date.now()) throw new Error('影院授权已过期');
        if (room.playlist?.some(item => item.source === source)) return false;
        if (room.playlist?.length >= 100) throw new Error('播放队列已满（最多 100 部）');
        return true;
      };
      if (checkQueue()) {
        const media = await resolve(source, config.hosts);
        if (checkQueue()) {
          (room.playlist ??= []).push({ id: randomId(), source, title: String(media.title || '在线视频').slice(0, 180) });
          store.save(); publish(room);
          return res.json({ ok: true });
        }
      }
      return res.json({ ok: true, warning: '该链接已在播放队列中' });
    }
    if (mode === 'queued') {
      const item = room.playlist?.find(entry => entry.id === req.body.id);
      if (!item) throw new Error('影片已离开队列');
      return res.json(await playQueued(req, item, revision));
    }
    let invitationKey;
    if (fromInvite === true) {
      if (mode !== 'online' || typeof url !== 'string' || url.length > 4096) throw new Error('邀请片源无效');
      invitationKey = createHash('sha256').update(url).digest('hex');
      if (room.openedInvitations?.includes(invitationKey)) return res.json({ ok: true, skipped: true });
    }
    const verifySelection = () => {
      if (!req.grant.canControl) throw new Error('播放权限已变更');
      if (req.grant.expires <= Date.now() || revision !== room.revision) throw new Error('房间状态已改变，请刷新后重新选择');
    };
    verifySelection();
    const delivery = req.body.youtubeDelivery;
    if (delivery !== undefined && !['default', 'direct', 'proxy'].includes(delivery)) throw new Error('YouTube 播放方式无效');
    let media = null;
    if (mode === 'online') media = await resolve(url, config.hosts);
    else if (mode === 'local') {
      media = library.list().find(item => item.id === req.body.id);
      if (!media) throw new Error('本地视频不存在');
    } else if (mode !== 'clear') throw new Error('播放模式无效');
    if (invitationKey && room.openedInvitations?.includes(invitationKey)) return res.json({ ok: true, skipped: true });
    verifySelection();
    if (invitationKey) {
      room.openedInvitations = [...(room.openedInvitations || []), invitationKey].slice(-100);
      if (room.media && media.source && room.media.source === media.source) {
        store.save();
        return res.json({ ok: true, skipped: true });
      }
    }
    if (media && mode === 'online') media.playbackMode = 'proxy';
    res.json(await switchMedia(req, media));
  });

  async function playQueued(req, item, revision) {
    const room = req.room;
    const verify = () => {
      if (!req.grant.canControl) throw new Error('播放权限已变更');
      if (room.revision !== revision || !room.playlist.includes(item) || req.grant.expires <= Date.now()) {
        throw new Error('房间状态已改变，请重新选择');
      }
    };
    verify();
    const media = await resolve(item.source, config.hosts);
    verify();
    media.playbackMode = 'proxy';
    room.playlist.splice(room.playlist.indexOf(item), 1);
    return switchMedia(req, media);
  }

  async function switchMedia(req, media) {
    const room = req.room;
    prefetch.cancel(req.room);
    for (const active of relayStreams) if (active.room === req.room.id) active.controller.abort();
    const nextRevision = room.revision + 1;
    if (room.id === PUBLIC) preroll.cancel();
    Object.assign(room, { media, buffering: false, mediaVersion: nextRevision, paused: !media, ended: false, position: 0,
      updatedAt: Date.now() + (media ? PLAYBACK_PREROLL_MS : 0), revision: nextRevision });
    if (room.id === PUBLIC) {
      if (media && cacheProvider(media)) {
        room.updatedAt += 8000;
        preroll.begin(room);
      }
      store.save(); publish(room); checkEmpty(room);
      return { ok: true };
    }
    store.save(); publish(req.room);
    // Serialize cover/title changes so a slow earlier choice cannot overwrite a newer card.
    const selected = media;
    const previous = invitationUpdates.get(req.room.id) || Promise.resolve();
    const update = previous.catch(() => {}).then(async () => {
      if (req.room.media !== selected) return;
      await chat(req.grant, { action: 'media', title: (selected?.seriesTitle || selected?.title || '一起看').slice(0, 180),
        cover: selected?.cover || '', source: selected?.source?.startsWith('https://') ? selected.source : '' });
    });
    invitationUpdates.set(req.room.id, update);
    let warning;
    try { await update; } catch { warning = '影片已加载，Fiora 邀请卡片暂未更新'; }
    finally { if (invitationUpdates.get(req.room.id) === update) invitationUpdates.delete(req.room.id); }
    return { ok: true, ...(warning ? { warning } : {}) };
  }
  app.use('/api/library', (req, res, next) => req.session.user.guest ? res.status(403).json({ error: '访客无法浏览媒体库' }) : next());
  registerLibraryRoutes(app, { library, requireAdmin: admin });
  app.get('/api/downloads', admin, (_req, res) => res.json({ jobs: library.jobs?.() || store.data.jobs, usedBytes: library.usedBytes(), quota: config.cacheBytes }));
  app.post('/api/downloads', admin, (req, res) => { throttle(`download:${req.session.user.id}`, 10); res.json(library.enqueue(req.body.url, req.session.user.id)); });
  app.post('/api/downloads/batch', admin, (req, res) => { throttle(`download-batch:${req.session.user.id}`, 6); res.json(library.enqueueBatch(req.body.urls, req.session.user.id)); });
  app.post('/api/downloads/:id/remove', admin, (req, res) => { library.cancel(req.params.id); res.json({ ok: true }); });
  app.post('/api/logout', (req, res) => {
    account.cancel(cookieId(req));
    const session = req.session; sessions.delete(cookieId(req));
    if (session.user.guest) cinema.forget(session.user.id);
    for (const grant of Object.values(session.grants)) grant.expires = 0;
    for (const active of relayStreams) if (active.session === session) active.controller.abort();
    const affectedRooms = new Set();
    for (const stream of streams) if (stream.session === session) { stream.res.end(); streams.delete(stream); affectedRooms.add(stream.room); }
    for (const room of affectedRooms) {
      if (audienceExpiry(room) <= Date.now()) prefetch.cancel(room);
      publish(room); checkEmpty(room);
    }
    res.clearCookie('watch_session', { path: '/' }); res.json({ ok: true });
  });
  app.use('/media', authenticate, (req, res) => {
    try {
      const relative = decodeURIComponent(req.path);
      if (req.session.user.guest) {
        const current = store.data.rooms[PUBLIC]?.media?.url;
        const selected = current?.startsWith('/media/') ? decodeURIComponent(current.slice(6)) : '';
        const segment = /^\/download\/[a-f0-9-]{36}\/\d+\.ts$/.test(relative) &&
          selected === relative.replace(/\d+\.ts$/, 'index.m3u8');
        if (!cinema.permitted(req.session.user) || !selected || (relative !== selected && !segment)) return res.sendStatus(403);
        req.room = store.data.rooms[PUBLIC];
        if (relayFull(req)) return res.sendStatus(503);
        const active = { room: PUBLIC, session: req.session, grant: req.session.grants.public, controller: new AbortController() };
        active.controller.signal.addEventListener('abort', () => res.destroy(), { once: true });
        relayStreams.add(active);
        res.once('close', () => { relayStreams.delete(active); prefetch.wake(); });
      }
      let file;
      if (relative.startsWith('/local/') && /\.(mp4|webm)$/i.test(relative)) file = safeFile(config.libraryDir, relative.slice(7));
      else if (/^\/download\/[a-f0-9-]{36}\/(?:index\.m3u8|video\.mp4|\d+\.ts)$/.test(relative)) file = safeFile(library.root, relative.slice(10));
      else return res.sendStatus(404);
      // Express implements byte ranges for seeking, including 206 and 416 responses.
      return res.sendFile(file, { dotfiles: 'deny', cacheControl: false }, error => { if (error && !res.headersSent) res.sendStatus(error.status === 416 ? 416 : 404); });
    } catch { return res.sendStatus(404); }
  });
  const assets = publicAssets(path.resolve(here, '..'));
  app.use(assets);
  app.get('/fiora', (_req, res) => res.redirect(config.issuer));
  app.get(['/', '/index.html', '/room/:id'], (_req, res) => res.type('html').send(assets.html('index.html')));
  app.get(['/manage.html', '/room/:id/manage'], (_req, res) => res.type('html').send(assets.html('manage.html')));
  app.use(express.static(path.resolve(here, '../public'), { etag: false }));
  app.use((error, _req, res, _next) => { if (!res.headersSent) res.status([401, 403, 409, 503].includes(error.status) ? error.status : 400).json({ error: String(error.message || '请求失败').slice(0, 240) }); });
  const timer = setInterval(() => {
    const now = Date.now();
    for (const room of new Set([...streams].map(stream => stream.room))) reconcileBuffering(room, now);
    for (const active of relayStreams) if (active.grant.expires <= now) active.controller.abort();
    for (const stream of streams) {
      if (stream.grant.expires <= now) { stream.res.end(); streams.delete(stream); }
      else if (stream.room.id === PUBLIC) {
        if (stream.res.writableLength > 512 * 1024) stream.res.destroy();
        else stream.res.write('event: clock\ndata: ' + Date.now() + '\n\n');
      } else stream.res.write(`data: ${JSON.stringify(snapshot(stream.room, stream.session, stream.grant))}\n\n`);
    }
    prefetch.tick();
    for (const [id, session] of sessions) if (!(session.removedUntil > now) && !Object.values(session.grants).some(grant => grant.expires > now)) {
      account.cancel(id); sessions.delete(id);
      if (session.user.guest) cinema.forget(session.user.id);
    }
    for (const [key, value] of limits) if (value.since < now - 60000) limits.delete(key);
  }, 5000);
  timer.unref();
  return { app, store, library, close: () => {
    closing = true;
    clearInterval(timer); clearTimeout(emptyTimer); preroll.cancel(); prefetch.close(); library.abort?.abort();
    for (const stream of streams) stream.res.end();
    for (const active of relayStreams) active.controller.abort();
    return relayCache.close();
  } };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const config = loadConfig();
  const instance = createApp(config);
  const server = instance.app.listen(config.port, config.host, () => console.log(`Fiora Watch listening on port ${config.port}`));
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { instance.close(); server.close(); });
}
