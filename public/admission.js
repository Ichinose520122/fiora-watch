// Authorize first. A closed cinema should not download or initialize a player.
async function join(fetch, path, body) {
  const response = await fetch(path, {
    method: 'POST', signal: AbortSignal.timeout(15000),
    headers: { 'Content-Type': 'application/json', 'X-Watch-Request': '1', 'X-Watch-Room': '' },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error), { status: response.status });
  return result.room;
}

export async function admit({ location, history, fetch }) {
  const fragment = new URLSearchParams(location.hash.slice(1));
  const ticket = fragment.get('ticket');
  if (ticket) {
    history.replaceState(null, '', '/');
    const room = await join(fetch, '/api/session', { ticket });
    history.replaceState(null, '', '/room/' + room);
    return { room, inviteSource: fragment.get('source') };
  }
  if (['/', '/index.html', '/room/public'].includes(location.pathname)) {
    return { room: await join(fetch, '/api/public/join', {}) };
  }
  const room = /^\/room\/([a-f0-9]{24}(?:[a-f0-9]{24})?)$/.exec(location.pathname)?.[1];
  if (!room) throw Object.assign(new Error('邀请地址无效，请重新打开聊天中的邀请。'), { status: 400 });
  return { room };
}
