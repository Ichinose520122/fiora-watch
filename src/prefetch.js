// Entries use the exact URL and HTTP Range that the player's next GET will use.
export function hlsSegments(text, base) {
  if (!text.includes('#EXT-X-ENDLIST') || text.includes('#EXT-X-STREAM-INF')) return [];
  const segments = [];
  let time = 0, duration = 0, bytes, lastEnd, lastUrl, urlLength = 0, gap = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('#EXTINF:')) duration = Number(line.slice(8).split(',')[0]);
    else if (line === '#EXT-X-GAP') gap = true;
    else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      bytes = /^(\d+)(?:@(\d+))?$/.exec(line.slice(17));
      if (!bytes) return [];
    } else if (line && !line.startsWith('#')) {
      if (!(duration > 0 && Number.isFinite(duration)) || segments.length >= 8192) return [];
      const url = new URL(line, base).href;
      urlLength += url.length;
      if (urlLength > 1024 * 1024) return [];
      let range = '';
      if (bytes) {
        const start = bytes[2] === undefined ? (lastUrl === url ? lastEnd + 1 : NaN) : Number(bytes[2]);
        lastEnd = start + Number(bytes[1]) - 1;
        if (!Number.isSafeInteger(lastEnd) || lastEnd < start) return [];
        range = 'bytes=' + start + '-' + lastEnd;
      } else lastEnd = undefined;
      if (!gap) segments.push({ time, duration, url, range });
      gap = false;
      time += duration; duration = 0; lastUrl = url; bytes = undefined;
    }
  }
  return segments;
}

// dash.js requests either the exact sidx box or a prefix containing it.
// Skip hierarchical indexes and malformed offsets rather than guessing a range.
export function dashSegments(buffer, offset, url) {
  for (let box = 0; box + 8 <= buffer.length;) {
    const size = buffer.readUInt32BE(box);
    if (size < 8 || box + size > buffer.length) return [];
    if (buffer.toString('ascii', box + 4, box + 8) !== 'sidx') { box += size; continue; }
    const data = buffer.subarray(box, box + size);
    const wide = data[8] === 1;
    if (data[8] > 1 || size < (wide ? 40 : 32)) return [];
    const scale = data.readUInt32BE(16);
    let pos = wide ? 40 : 32;
    const count = data.readUInt16BE(pos - 2);
    let time = Number(wide ? data.readBigUInt64BE(20) : data.readUInt32BE(20)) / scale;
    let start = offset + box + size + Number(wide ? data.readBigUInt64BE(28) : data.readUInt32BE(24));
    if (!scale || count > 8192 || pos + count * 12 > size) return [];
    const segments = [];
    for (let i = 0; i < count; i++, pos += 12) {
      const length = data.readUInt32BE(pos), duration = data.readUInt32BE(pos + 4);
      if (!length || length >= 0x80000000 || !duration || !Number.isSafeInteger(start + length)) return [];
      segments.push({ time, duration: duration / scale, url, range: 'bytes=' + start + '-' + (start + length - 1) });
      start += length; time += duration / scale;
    }
    return segments;
  }
  return [];
}

export function mp4Ahead(url, range, contentRange) {
  const received = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(contentRange || '');
  if (!received || range !== 'bytes=' + received[1] + '-' + received[2]) return [];
  const size = Number(received[2]) - Number(received[1]) + 1, total = Number(received[3]);
  if (!Number.isSafeInteger(total) || Number(received[2]) >= total || size < 32768 || size > 4 * 1024 * 1024) return [];
  const tasks = [];
  for (let start = Number(received[2]) + 1; start < total && tasks.length < 4; start += size) {
    tasks.push({ url, range: 'bytes=' + start + '-' + Math.min(total - 1, start + size - 1) });
  }
  return tasks;
}

export class RelayPrefetch {
  indexes = new Map();
  plans = new Map();
  active = new Map();
  windows = new Map();
  constructor(busy, concurrency = 1) { this.busy = busy; this.concurrency = concurrency; }

  remember(media, lane, segments) {
    if (!segments.length) return;
    // Bound retained indexes for dormant rooms and superseded representations.
    for (const [key, index] of this.indexes) if (index.media === media && index.lane === lane) this.indexes.delete(key);
    if (this.indexes.size >= 24) this.indexes.delete(this.indexes.keys().next().value);
    const singleTrack = media.kind === 'dash';
    const offsets = new Map(segments.map((s, i) => [singleTrack ? s.range : JSON.stringify([s.url, s.range]), i]));
    this.indexes.set(offsets, { media, lane, segments, singleTrack });
  }

  match(media, url, range) {
    const key = JSON.stringify([url, range || '']);
    for (const [offsets, index] of this.indexes) {
      if (index.media !== media || (index.singleTrack && index.lane !== url)) continue;
      const i = offsets.get(index.singleTrack ? range : key);
      if (i === undefined) continue;
      return { lane: index.lane, current: index.segments[i], segments: index.segments };
    }
  }

  // Extend a selected track from the room clock, even if the viewer that
  // selected it disconnects. A new GET renews demand without rewinding work.
  follow(room, plan, valid, warm, clock, seconds) {
    if (this.closed || !valid()) return;
    const key = JSON.stringify([room.id, plan.lane]);
    const previous = this.windows.get(key);
    if (!previous && this.windows.size >= 24) return;
    if (previous && previous.segments === plan.segments && previous.valid()) {
      previous.lastSeen = Date.now();
      return;
    }
    const window = { room, ...plan, valid, warm, clock, seconds, next: 0, lastSeen: Date.now() };
    this.windows.set(key, window);
    this.extend(key, window);
  }

  extend(key, window) {
    const { room, segments, valid, warm, clock, seconds, lane } = window;
    if (!valid() || Date.now() - window.lastSeen > 90000) {
      this.windows.delete(key); this.plans.delete(key);
      return;
    }
    if (this.plans.has(key)) return;
    const start = clock(), tasks = [];
    while (window.next < segments.length && tasks.length < 256) {
      const segment = segments[window.next];
      if (segment.time >= start + seconds) break;
      window.next++;
      if (segment.time + segment.duration <= start || segment === window.current) continue;
      tasks.push(segment);
    }
    this.queue(room, lane, tasks, valid, warm);
  }

  tick() {
    for (const [key, window] of this.windows) this.extend(key, window);
    for (const { plan, controller } of this.active.values()) if (!plan.valid()) controller.abort();
    this.wake();
  }
  queue(room, lane, tasks, valid, warm) {
    if (this.closed || !tasks.length || !valid()) return;
    const key = JSON.stringify([room.id, lane]);
    if (this.plans.size >= 24 && !this.plans.has(key)) return;
    this.plans.set(key, { room, tasks, valid, warm });
    this.wake();
  }

  interrupt() {
    for (const { controller } of this.active.values()) controller.abort();
  }
  cancel(room) {
    for (const pending of [this.windows, this.plans]) {
      for (const [key, plan] of pending) if (!room || plan.room === room) pending.delete(key);
    }
    for (const { plan, controller } of this.active.values()) {
      if (!room || plan.room === room) { plan.cancelled = true; controller.abort(); }
    }
  }
  close() { this.closed = true; clearTimeout(this.timer); this.cancel(); this.indexes.clear(); }

  wake() {
    if (this.closed || this.timer || this.active.size >= this.concurrency || this.busy() || !this.plans.size) return;
    this.timer = setTimeout(() => { this.timer = null; this.run(); }, 50);
    this.timer.unref();
  }
  run() {
    while (!this.closed && !this.busy() && this.active.size < this.concurrency && this.plans.size) {
      // Round-robin across rooms and tracks, including separate audio lanes.
      const [key, plan] = this.plans.entries().next().value;
      this.plans.delete(key);
      if (!plan.valid()) continue;
      const task = plan.tasks.shift();
      if (plan.tasks.length) this.plans.set(key, plan);
      const id = JSON.stringify([plan.room.id, plan.room.mediaVersion, task.url, task.range]);
      if (this.active.has(id)) continue;
      const controller = new AbortController();
      this.active.set(id, { controller, plan });
      void this.fetch(key, plan, task, id, controller);
    }
  }
  async fetch(key, plan, task, id, controller) {
    let ok = false;
    try {
      ok = await plan.warm(task, AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]));
    } catch { /* A speculative fetch must never fail playback. */ }
    finally {
      this.active.delete(id);
      const current = this.plans.get(key);
      if (controller.signal.aborted && !plan.cancelled && !this.closed && plan.valid() && (!current || current === plan)) {
        plan.tasks.unshift(task);
        this.plans.set(key, plan);
      } else if (!ok && !controller.signal.aborted) {
        if (current === plan) this.plans.delete(key);
        if (this.windows.get(key)?.warm === plan.warm) this.windows.delete(key);
      }
      this.wake();
    }
  }
}
