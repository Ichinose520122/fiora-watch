// Runs independently of admission and playback. Only known palettes may be applied.
(() => {
  const key = 'watch.theme';
  const palettes = new Map([
    ['sky', '浅天蓝'], ['mist', '雾蓝'], ['mint', '薄荷绿'],
    ['iris', '鸢尾紫'], ['amber', '琥珀橙'], ['obsidian', '黑曜石'],
  ]);
  const root = document.documentElement;
  const stored = () => {
    try { return localStorage.getItem(key); } catch { return null; }
  };
  const buttons = document.querySelectorAll('.theme-button');
  let picker;
  function apply(value) {
    const id = palettes.has(value) ? value : 'sky';
    root.dataset.palette = id;
    const label = '切换主题，当前为' + palettes.get(id);
    for (const button of buttons) {
      button.setAttribute('aria-label', label);
      button.title = label;
    }
    if (picker) picker.querySelector('input[value="' + id + '"]').checked = true;
  }
  function buildPicker() {
    const dialog = document.createElement('dialog');
    dialog.id = 'theme-picker';
    dialog.setAttribute('aria-labelledby', 'theme-title');
    dialog.innerHTML = `
      <div class="theme-heading">
        <h2 id="theme-title">切换主题</h2>
        <button type="button" aria-label="关闭主题面板">
          <svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true"><path d="m5 5 10 10M15 5 5 15" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>
        </button>
      </div>
      <div class="theme-list" role="radiogroup" aria-labelledby="theme-title"></div>
      <p role="status">选择后立即生效，仅保存在此浏览器。</p>`;
    const list = dialog.querySelector('.theme-list');
    for (const [id, name] of palettes) {
      const label = document.createElement('label');
      label.dataset.palette = id;
      label.innerHTML = `
        <input type="radio" name="palette" value="${id}">
        <span class="theme-preview" aria-hidden="true"><i></i><b></b><i></i></span>
        <span class="theme-name">${name}</span>`;
      list.append(label);
    }
    dialog.onchange = event => {
      const id = event.target.value;
      apply(id);
      try { localStorage.setItem(key, id); }
      catch { dialog.querySelector('p').textContent = '浏览器未允许保存，当前页面仍可使用所选主题。'; }
    };
    dialog.querySelector('button').onclick = () => dialog.close();
    dialog.onclick = event => {
      if (event.target !== dialog) return;
      const box = dialog.getBoundingClientRect();
      if (event.clientX < box.left || event.clientX > box.right ||
          event.clientY < box.top || event.clientY > box.bottom) dialog.close();
    };
    document.body.append(dialog);
    return dialog;
  }
  apply(stored());
  for (const button of buttons) {
    button.innerHTML = `<svg viewBox="0 0 24 24" width="19" height="19" fill="none" aria-hidden="true">
      <path d="M12 3a9 9 0 1 0 0 18c2 0 2.7-1.7 1.8-3.1-.9-1.5-.1-3.1 1.7-3.1h1.8c2.5 0 3.7-1.3 3.7-3.5C21 6.6 16.6 3 12 3Z" stroke="currentColor" stroke-width="1.65"/>
      <g fill="currentColor"><circle cx="7" cy="12" r="1.35"/><circle cx="10" cy="8" r="1.35"/><circle cx="15.5" cy="8.7" r="1.35"/></g>
    </svg><span>主题</span>`;
    button.setAttribute('aria-haspopup', 'dialog');
    button.onclick = () => {
      picker ??= buildPicker();
      const current = picker.querySelector('input[value="' + root.dataset.palette + '"]');
      current.checked = true;
      picker.showModal();
      current.focus({ preventScroll: true });
    };
    button.hidden = false;
  }
  window.addEventListener('storage', event => {
    if (event.key === key || event.key === null) apply(stored());
  });
  window.addEventListener('pageshow', event => { if (event.persisted) apply(stored()); });
})();
