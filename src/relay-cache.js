import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Transform } from 'node:stream';
import { CACHE_DEFAULTS } from './cache-settings.js';

export const RELAY_CACHE_MAX_ENTRY_BYTES = 64 * 1024 * 1024;
export const RELAY_CACHE_MAX_ENTRIES = 4096;
const PROVIDERS = Object.keys(CACHE_DEFAULTS);
const OWN_FILE = /^relay-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:tmp|cache)$/;

function validRange(response, size) {
  if (response.statusCode !== 206) return true;
  const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(String(response.headers?.['content-range']));
  if (!match) return false;
  const start = Number(match[1]); const end = Number(match[2]); const total = Number(match[3]);
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && end >= start && end - start + 1 === size &&
    (match[3] === '*' || (Number.isSafeInteger(total) && total > end));
}

// This is an expendable, process-local index. Restarting discards only this
// module's generated files; URLs, authorization tokens and keys are never named
// on disk. The caller supplies an already-authorized, range-aware cache key.
export class RelayCache {
  constructor({ directory, settings, now = Date.now }) {
    this.directory = directory; this.settings = settings; this.now = now;
    this.entries = new Map(); this.reservations = new Map(); this.closed = false;
    this.flights = new Map();
    this.totals = new Map(PROVIDERS.map(provider => [provider, { bytes: 0, reservedBytes: 0, pending: 0, lru: new Map() }]));
    this.serial = Promise.resolve();
    this.ready = this.initialize();
    this.timer = setInterval(() => { this.prune().catch(() => {}); }, 60_000);
    this.timer.unref();
  }
  async initialize() {
    try {
      await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
      for (const item of await fs.readdir(this.directory, { withFileTypes: true })) {
        if (item.isFile() && OWN_FILE.test(item.name)) await fs.unlink(path.join(this.directory, item.name));
      }
      this.available = true;
    } catch { this.available = false; }
  }
  policy(provider) {
    const value = this.settings()?.[provider] || {};
    return { enabled: value.enabled === true, maxBytes: Math.max(0, Number(value.maxBytes) || 0), ttlMs: Math.max(0, Number(value.ttlMs) || 0) };
  }
  locked(action) {
    const result = this.serial.then(action);
    this.serial = result.catch(() => {}); return result;
  }
  usage(provider) {
    const { bytes, reservedBytes, lru } = this.totals.get(provider);
    return { bytes, entries: lru.size, reservedBytes };
  }
  stats() { return Object.fromEntries(PROVIDERS.map(provider => [provider, this.usage(provider)])); }
  forget(id, entry) {
    if (this.entries.get(id) !== entry) return;
    const total = this.totals.get(entry.provider);
    this.entries.delete(id); total.lru.delete(id); total.bytes -= entry.size;
  }
  async remove(id, entry) {
    // Pin open readers: unlinking an open file on Unix retains its disk usage
    // until the last reader closes, so it must continue counting toward quota.
    if (this.entries.get(id) !== entry || entry.readers) return;
    // Keep accounting until unlink succeeds; a full/unavailable disk must not
    // permit subsequent admissions to exceed the configured physical quota.
    entry.removing = true;
    try { await fs.unlink(entry.file); } catch (error) {
      if (error.code !== 'ENOENT') { entry.removing = false; return; }
    }
    this.forget(id, entry);
  }
  async pruneLocked() {
    for (const provider of PROVIDERS) {
      const policy = this.policy(provider);
      const total = this.totals.get(provider);
      for (const [id, entry] of [...total.lru]) {
        if (!policy.enabled || !policy.ttlMs || this.now() - entry.created >= policy.ttlMs) await this.remove(id, entry);
      }
      for (const reservation of [...this.reservations.values()]) {
        if (reservation.provider === provider && (!policy.enabled || !policy.ttlMs || total.bytes + total.reservedBytes > policy.maxBytes)) await reservation.stop();
      }
      for (const [id, entry] of total.lru) {
        if (total.bytes + total.reservedBytes <= policy.maxBytes) break;
        await this.remove(id, entry);
      }
    }
  }
  async prune() { await this.ready; return this.locked(() => this.pruneLocked()); }
  fresh(id, policy) {
    const entry = this.entries.get(id);
    return entry && !entry.removing && policy.enabled && entry.size <= policy.maxBytes &&
      this.now() - entry.created < policy.ttlMs ? entry : null;
  }
  async read(id, entry, signal) {
    // Pin before the first await. Hits never queue behind unrelated disk I/O.
    entry.readers++;
    const { lru } = this.totals.get(entry.provider);
    lru.delete(id); lru.set(id, entry);
    let handle;
    try {
      handle = await fs.open(entry.file, 'r');
      signal?.throwIfAborted();
      const response = handle.createReadStream({ signal });
      response.once('close', () => { entry.readers--; });
      response.headers = { ...entry.headers }; response.statusCode = entry.statusCode;
      return { response, url: entry.url, cached: true };
    } catch (error) {
      entry.readers--;
      await handle?.close().catch(() => {});
      if (error.code === 'ENOENT') this.forget(id, entry);
      signal?.throwIfAborted();
      return null;
    }
  }
  has(provider, key) {
    return !!this.fresh(JSON.stringify([provider, key]), this.policy(provider));
  }
  async warm(provider, key, load, options = {}) {
    await this.ready;
    const id = JSON.stringify([provider, key]);
    const policy = this.policy(provider);
    if (!this.available || this.closed || !policy.enabled) return false;
    if (this.fresh(id, policy)) return true;
    const total = this.totals.get(provider);
    if (!total || (!this.flights.has(id) && (total.bytes + total.reservedBytes >= policy.maxBytes ||
        total.lru.size + total.pending >= RELAY_CACHE_MAX_ENTRIES))) return false;
    const result = await this.open(provider, key, load, { ...options, background: true });
    if (!result) return false;
    if (!result.recording || result.cached) { result.response.destroy(); return !!result.cached; }
    for await (const chunk of result.response) options.signal?.throwIfAborted();
    return this.entries.has(id);
  }
  wait(flight, signal, ms) {
    return new Promise(resolve => {
      const finish = value => {
        clearTimeout(timer); flight.delete(finish);
        signal?.removeEventListener('abort', abort);
        resolve(value);
      };
      const abort = () => finish(false);
      const timer = setTimeout(abort, ms);
      flight.add(finish);
      signal?.addEventListener('abort', abort, { once: true });
    });
  }
  async open(provider, key, loadUpstream, options = {}) {
    const { signal, background, waitMs = 3000 } = options;
    await this.ready;
    const id = JSON.stringify([provider, key]);
    const bypass = () => background ? null : loadUpstream();
    const deadline = performance.now() + waitMs;
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      const policy = this.policy(provider);
      if (this.closed || !this.available || !this.totals.has(provider) || !policy.enabled || !policy.ttlMs || !policy.maxBytes) return bypass();
      const entry = this.fresh(id, policy);
      if (entry) {
        const hit = await this.read(id, entry, signal);
        if (hit) return hit;
      }
      const existing = this.flights.get(id);
      if (existing) {
        // If the first writer disconnects, still coalesce one replacement
        // writer without restarting the original wait budget.
        const remaining = deadline - performance.now();
        const retry = attempt < 2 && remaining > 0 && await this.wait(existing, signal, remaining);
        signal?.throwIfAborted();
        if (retry) continue;
        return bypass();
      }
      // Register before the upstream request. Only the leader streams into a
      // temporary file. Followers open independent readers after atomic rename.
      const flight = new Set();
      this.flights.set(id, flight);
      const finish = retry => {
        if (this.flights.get(id) !== flight) return;
        this.flights.delete(id);
        for (const notify of flight) notify(retry);
      };
      try {
        const result = await this.record(provider, id, loadUpstream, options, finish);
        if (!result.recording) finish(false);
        return result;
      } catch (error) { finish(true); throw error; }
    }
  }
  async record(provider, id, loadUpstream, { signal, cacheable = () => true, background = false }, finish) {
    const upstream = await loadUpstream();
    const source = upstream.response;
    const sizeHeader = source.headers?.['content-length'];
    const size = /^\d+$/.test(String(sizeHeader)) ? Number(sizeHeader) : NaN;
    const policy = this.policy(provider);
    if (this.closed || !this.available || !PROVIDERS.includes(provider) || !policy.enabled || !policy.ttlMs ||
        ![200, 206].includes(source.statusCode) || !Number.isSafeInteger(size) || size <= 0 ||
        size > RELAY_CACHE_MAX_ENTRY_BYTES || size > policy.maxBytes || !validRange(source, size) || !cacheable(upstream)) return upstream;
    if (signal?.aborted) { source.destroy(); signal.throwIfAborted(); }
    // The upstream can fail while disk admission/opening is awaiting I/O.
    // Retain its failure until the forwarding stream has installed listeners.
    let preparationError;
    const preparationFailure = error => { preparationError = error; };
    source.on('error', preparationFailure);
    const total = this.totals.get(provider);
    const writer = { provider, size, active: true, pending: Promise.resolve() };
    const release = () => {
      if (this.reservations.get(id) !== writer) return;
      this.reservations.delete(id); total.pending--; total.reservedBytes -= size;
    };
    const stem = `relay-${randomUUID()}`;
    writer.file = path.join(this.directory, `${stem}.tmp`);
    writer.stop = () => {
      writer.active = false;
      if (!writer.cleanup) writer.cleanup = (async () => {
        await writer.pending.catch(() => {});
        await writer.handle?.close().catch(() => {});
        try { await fs.unlink(writer.file); } catch (error) {
          // An undeletable temporary file keeps its reservation until restart.
          // ENOTDIR also means the temporary file cannot exist: a parent
          // component is a regular file, so there are no disk bytes to reserve.
          if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') return;
        }
        release();
      })();
      return writer.cleanup;
    };
    const admitted = await this.locked(async () => {
      const current = this.policy(provider);
      const stale = this.entries.get(id);
      if (stale && !this.fresh(id, current)) await this.remove(id, stale);
      if (this.closed || this.reservations.has(id) || this.entries.has(id) || !current.enabled || !current.ttlMs || size > current.maxBytes) return false;
      const full = () => total.bytes + total.reservedBytes + size > current.maxBytes || total.lru.size + total.pending >= RELAY_CACHE_MAX_ENTRIES;
      if (full()) {
        // Speculative traffic never evicts data already stored for viewers.
        if (background) return false;
        for (const [oldId, entry] of total.lru) {
          await this.remove(oldId, entry);
          if (!full()) break;
        }
        if (full()) return false;
      }
      this.reservations.set(id, writer); total.pending++; total.reservedBytes += size;
      try { writer.handle = await fs.open(writer.file, 'wx', 0o600); }
      catch { await writer.stop(); return false; }
      return true;
    });
    if (!admitted) {
      source.removeListener('error', preparationFailure);
      if (preparationError) throw preparationError;
      return upstream;
    }
    // A concurrent prune/close can cancel the reservation before streaming starts.
    if (!writer.active || this.closed || signal?.aborted || preparationError || (source.destroyed && !source.readableEnded)) {
      await writer.stop(); source.removeListener('error', preparationFailure);
      if (signal?.aborted) { source.destroy(); signal.throwIfAborted(); }
      if (preparationError) throw preparationError;
      if (source.destroyed && !source.readableEnded) throw new Error('Upstream response aborted');
      return upstream;
    }
    let received = 0; let complete = false; let finalByte;
    const response = new Transform({
      transform: (chunk, encoding, callback) => {
        received += chunk.length;
        writer.pending = (async () => {
          if (writer.active && received <= size) {
            try {
              let offset = 0;
              while (offset < chunk.length) {
                const { bytesWritten } = await writer.handle.write(chunk, offset, chunk.length - offset);
                if (!bytesWritten) throw new Error('Cache write made no progress');
                offset += bytesWritten;
              }
            } catch { writer.active = false; }
          } else writer.active = false;
        })();
        writer.pending.then(async () => {
          if (!writer.active) await writer.stop();
          if (finalByte) { response.push(finalByte); finalByte = undefined; }
          // Hold one byte until EOF and commit. Otherwise the HTTP client can
          // receive Content-Length bytes, close normally, and abort the writer
          // before the asynchronous flush has committed a complete cache file.
          if (writer.active && received === size) {
            finalByte = Buffer.from(chunk.subarray(chunk.length - 1));
            callback(null, chunk.subarray(0, chunk.length - 1)); return;
          }
          callback(null, chunk);
        }, callback);
      },
      flush: callback => {
        (async () => {
          if (writer.active && received === size && !signal?.aborted) {
            await writer.handle.close();
            await this.locked(async () => {
              const current = this.policy(provider);
              if (!writer.active || this.closed || !current.enabled || !current.ttlMs || this.reservations.get(id) !== writer) return;
              const file = path.join(this.directory, `${stem}.cache`);
              await fs.rename(writer.file, file);
              const entry = { provider, size, file, url: upstream.url, statusCode: source.statusCode, headers: { ...source.headers }, created: this.now(), readers: 0 };
              this.entries.set(id, entry); total.lru.set(id, entry); total.bytes += size;
              release(); complete = true; finish(true);
            });
          }
        })().catch(() => {}).finally(async () => {
          if (!complete) await writer.stop();
          if (!response.destroyed && finalByte) { response.push(finalByte); finalByte = undefined; }
          callback();
        });
      },
      destroy: (error, callback) => {
        source.unpipe(response); source.destroy();
        signal?.removeEventListener('abort', abort);
        source.removeListener('error', sourceError); source.removeListener('aborted', sourceAborted); source.removeListener('close', sourceClosed);
        (complete ? Promise.resolve() : writer.stop()).then(() => callback(error), () => callback(error));
      },
    });
    response.once('close', () => finish(!complete));
    response.headers = { ...source.headers }; response.statusCode = source.statusCode;
    const sourceError = error => response.destroy(error);
    const sourceAborted = () => response.destroy(new Error('Upstream response aborted'));
    const sourceClosed = () => { if (!source.readableEnded) sourceAborted(); };
    const abort = () => response.destroy(signal.reason instanceof Error ? signal.reason : new Error('Request aborted'));
    source.on('error', sourceError); source.on('aborted', sourceAborted); source.on('close', sourceClosed);
    source.removeListener('error', preparationFailure);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    else source.pipe(response);
    return { ...upstream, response, recording: true };
  }
  async close() {
    this.closed = true; clearInterval(this.timer);
    for (const flight of this.flights.values()) for (const notify of flight) notify(false);
    this.flights.clear();
    await this.ready;
    await this.locked(async () => { for (const writer of [...this.reservations.values()]) await writer.stop(); });
  }
}
