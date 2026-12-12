import { Transform } from 'node:stream';

// Hold a single prefix from the first viewer's relay request. Reuse the existing
// authenticated stream and cache, including adaptive formats and byte ranges.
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
    const entry = { media: room.media, revision: room.revision };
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
  return { begin, cancel, prefix, active: room => !!pending && pending.media === room.media };
}
