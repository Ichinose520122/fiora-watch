import { randomId } from './auth.js';

export const PUBLIC = 'public';
const defaults = { enabled: false, name: '公共放映室', announcement: '', guests: true,
  guestChat: true, memberControl: false, slowSeconds: 3, driftSeconds: 8, capacity: 50 };

export function cinemaSettings(input = {}) {
  const settings = { ...defaults, ...input };
  for (const key of Object.keys(settings)) {
    if (!Object.hasOwn(defaults, key) || typeof settings[key] !== typeof defaults[key]) throw new Error('公共影院设置无效');
  }
  settings.name = settings.name.trim();
  settings.announcement = settings.announcement.trim();
  if (!settings.name || settings.name.length > 40 || settings.announcement.length > 200) throw new Error('名称限 1–40 字，公告限 200 字');
  for (const [key, min, max] of [['slowSeconds', 0, 60], ['driftSeconds', 2, 30], ['capacity', 1, 80]]) {
    if (!Number.isInteger(settings[key]) || settings[key] < min || settings[key] > max) throw new Error('请检查发言间隔、允许时差和人数上限');
  }
  return settings;
}

export function createCinema(store, streams) {
  let settings = cinemaSettings(store.data.settings?.cinema);
  const messages = [];
  const receipts = new Map();
  const viewers = new Map();
  const controllers = new Set();
  const muted = new Set();
  const excluded = new Map();
  const notify = (name, data) => {
    const frame = 'event: ' + name + '\ndata: ' + JSON.stringify(data) + '\n\n';
    for (const s of streams) {
      if (s.room.id !== PUBLIC || s.grant.expires <= Date.now()) continue;
      if (s.res.writableLength > 512 * 1024) s.res.destroy();
      else s.res.write(frame);
    }
  };
  const canControl = user => user.admin || (!user.guest && (settings.memberControl || controllers.has(user.id)));
  const canChat = user => !muted.has(user.id) && (!user.guest || settings.guestChat);
  function roster() {
    return [...viewers.values()].map(({ user }) => ({
      id: user.id, name: user.name, admin: user.admin, guest: !!user.guest,
      host: !!canControl(user), muted: muted.has(user.id),
    }));
  }
  function disconnect(session) {
    const id = session.user.id;
    const entry = viewers.get(id);
    if (entry && --entry.count === 0) {
      viewers.delete(id);
      controllers.delete(id);
      notify('audience', roster());
    }
  }
  function connect(stream) {
    const user = stream.session.user;
    const entry = viewers.get(user.id);
    if (!entry) viewers.set(user.id, { count: 1, user });
    else entry.count++;
    stream.res.write('event: history\ndata: ' + JSON.stringify(messages) + '\n\n');
    if (!entry) notify('audience', roster());
    else stream.res.write('event: audience\ndata: ' + JSON.stringify(roster()) + '\n\n');
    stream.res.once('close', () => disconnect(stream.session));
  }
  function send(session, { content, requestId }) {
    const { user } = session;
    if (!canChat(user)) throw new Error('当前无法发言');
    if (typeof content !== 'string' || !content.trim() || content.length > 2048 ||
        typeof requestId !== 'string' || !/^[a-f0-9-]{36}$/.test(requestId)) throw new Error('消息格式无效');
    const key = user.id + ':' + requestId;
    const previous = receipts.get(key);
    if (previous) return previous;
    const now = Date.now();
    if (user.guest && now - (session.lastChat || 0) < settings.slowSeconds * 1000) throw new Error('请稍后再发言');
    session.lastChat = now;
    const message = { id: randomId(), content: content.trim(), createdAt: new Date(now).toISOString(),
      user: { id: user.id, name: user.name, admin: user.admin, guest: !!user.guest } };
    messages.push(message);
    if (messages.length > 200) messages.shift();
    receipts.set(key, { id: message.id });
    if (receipts.size > 1000) receipts.delete(receipts.keys().next().value);
    notify('comment', message);
    return { id: message.id };
  }
  function moderate({ id, action }) {
    const target = viewers.get(id)?.user;
    if (!target || target.admin) throw new Error('请选择在线的非管理员观众');
    if (action === 'kick') {
      for (const [key, until] of excluded) if (until <= Date.now()) excluded.delete(key);
      excluded.set(id, Date.now() + 3 * 3600000);
    }
    else if (action === 'mute') muted.add(id);
    else if (action === 'unmute') muted.delete(id);
    else if (action === 'host' && !target.guest) controllers.add(id);
    else if (action === 'revoke') controllers.delete(id);
    else throw new Error('不支持此操作');
    notify('audience', roster());
  }
  return {
    get settings() { return settings; },
    configure(input) {
      settings = cinemaSettings({ ...settings, ...input });
      store.data.settings = { ...store.data.settings, cinema: settings };
      store.save();
      if (!settings.enabled) {
        messages.length = 0; receipts.clear(); muted.clear(); excluded.clear(); controllers.clear();
      }
      notify('audience', roster());
    },
    permitted: user => settings.enabled && (!user.guest || settings.guests) && !(excluded.get(user.id) > Date.now()),
    forget(id) { excluded.delete(id); muted.delete(id); controllers.delete(id); },
    canControl, canChat, moderate, send, connect, messages,
    full: user => !user.admin && !viewers.has(user.id) && viewers.size >= settings.capacity,
    info: user => ({ name: settings.name, announcement: settings.announcement, memberControl: settings.memberControl,
      driftSeconds: settings.driftSeconds, canChat: canChat(user) }),
  };
}
