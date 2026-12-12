import { admit } from './admission.js';

function load(path, style = false) {
  return new Promise((resolve, reject) => {
    const el = document.createElement(style ? 'link' : 'script');
    const url = new URL(path, import.meta.url).href;
    if (style) { el.rel = 'stylesheet'; el.href = url; }
    else { el.async = false; el.src = url; }
    el.onload = resolve;
    el.onerror = reject;
    document.head.insertBefore(el, document.getElementById('button-theme'));
  });
}

async function enter() {
  const { room, inviteSource } = await admit(window);
  // Ordered scripts download in parallel. The native controls are still
  // available when an optional Atom dependency is unavailable.
  const preload = document.createElement('link');
  preload.rel = 'modulepreload';
  preload.href = new URL('./app.js', import.meta.url).href;
  document.head.append(preload);
  await Promise.all([
    load('./style.css', true),
    Promise.allSettled([load('./vendor/atom/lottie_svg.min.js'), load('./vendor/atom/APlayer.watch.js')]),
  ]);
  const app = await import('./app.js');
  await app.startRoom(room, inviteSource);
  document.body.classList.remove('entering');
  document.getElementById('entry').remove();
}

enter().catch(error => {
  const closed = error.status === 404;
  const expired = [400, 401, 403].includes(error.status);
  document.getElementById('entry-title').textContent = closed ? '公共放映室暂未开放' : expired ? '暂时无法加入放映室' : '影院连接中断';
  document.getElementById('entry-detail').textContent = closed
    ? '私人放映室仍可使用。打开 Fiora 聊天中的观影邀请，就能和朋友一起看。'
    : expired ? error.message : '请检查网络后重新连接，或从 Fiora 打开新的观影邀请。';
  document.getElementById('entry-retry').onclick = () => location.reload();
  document.getElementById('entry-actions').hidden = false;
  document.getElementById('entry').classList.add('unavailable');
});
