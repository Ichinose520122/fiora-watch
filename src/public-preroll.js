import { Transform } from 'node:stream';

// Only contiguous media from the beginning counts. Out-of-order downloads
// and repeated requests for the same segment must not inflate readiness.
const TARGET_SECONDS = 12;
export function publicPreroll(onReady) {
  let pending;
  function cancel() {
    if (!pending) return;
    clearTimeout(pending.timer);
    const old = pending;
    pending = undefined;
    old.flush?.();
  }
  function begin(room) {
    cancel();
    const entry = { media: room.media, revision: room.revision, lanes: new Map(), ready: new Set() };
    function finish() {
      if (entry !== pending) return;
      cancel();
      if (room.media === entry.media && room.revision === entry.revision && !room.paused) onReady(room);
    }
    entry.timer = setTimeout(finish, 8000);
    entry.timer.unref();
    entry.finish = finish;
    pending = entry;
  }
  function buffered(media, lane, segment, type) {
    const entry = pending;
    if (!entry || entry.media !== media || !(segment.time < TARGET_SECONDS) || !segment.duration) return;
    if (!entry.lanes.has(lane) && entry.lanes.size >= 24) return;
    const track = entry.lanes.get(lane) || { until: 0, ranges: new Map() };
    entry.lanes.set(lane, track);
    if (segment.time < track.until || track.ranges.size >= 256) return;
    track.ranges.set(segment.time, segment.time + segment.duration);
    while (track.ranges.has(track.until)) {
      const end = track.ranges.get(track.until);
      track.ranges.delete(track.until);
      track.until = end;
    }
    if (track.until < TARGET_SECONDS) return;
    entry.ready.add(type);
    const tracks = (media.bilibili || media.youtubeDash)?.tracks;
    if (media.kind === 'dash' && tracks?.some(item => !entry.ready.has(item.type))) return;
    entry.finish();
  }
  function prefix(media, response) {
    const entry = pending;
    if (!entry || entry.media !== media || entry.flush ||
        Number(response.headers['content-length']) < 32768 || response.statusCode === 416) return;
    let chunks = [], size = 0;
    const stream = new Transform({
      transform(chunk, encoding, done) {
        if (!chunks) return done(null, chunk);
        chunks.push(chunk);
        size += chunk.length;
        if (size >= 512 * 1024) entry.finish();
        done();
      },
      flush(done) {
        if (chunks && size >= 32768) entry.finish();
        release();
        done();
      },
    });
    function release() {
      if (!chunks) return;
      for (const chunk of chunks) stream.push(chunk);
      chunks = null;
      entry.flush = undefined;
    }
    entry.flush = release;
    stream.once('close', () => { if (entry.flush === release) entry.flush = undefined; });
    return stream;
  }
  return { begin, cancel, prefix, buffered, active: room => !!pending && pending.media === room.media };
}
