import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';

const script = fs.readFileSync(new URL('../public/theme.js', import.meta.url), 'utf8');
const css = fs.readFileSync(new URL('../public/controls.css', import.meta.url), 'utf8');
const ids = ['sky', 'mist', 'mint', 'iris', 'amber', 'obsidian'];

function fixture(saved, blocked = false) {
  const handlers = {};
  const root = { dataset: {} };
  const button = { setAttribute() {} };
  const choices = [], status = {};
  const dialog = {
    setAttribute() {},
    querySelector(selector) {
      if (selector === '.theme-list') return { append: element => choices.push(element.dataset.palette) };
      if (selector === 'p') return status;
      return { focus() {} };
    },
    showModal() {},
  };
  vm.runInNewContext(script, {
    document: {
      documentElement: root, body: { append() {} },
      querySelectorAll: () => [button],
      createElement: tag => tag === 'dialog' ? dialog : { dataset: {} },
    },
    window: { addEventListener(name, handler) { handlers[name] = handler; } },
    localStorage: {
      getItem(key) { if (blocked) throw Error('blocked'); assert.equal(key, 'watch.theme'); return saved; },
      setItem(key, value) { if (blocked) throw Error('blocked'); assert.equal(key, 'watch.theme'); saved = value; },
    },
  });
  return {
    current: () => root.dataset.palette, saved: () => saved,
    select: value => dialog.onchange({ target: { value } }),
    open: () => button.onclick(), choices, status,
    sync(value) { saved = value; handlers.storage({ key: 'watch.theme' }); },
  };
}

test('all six themes have a preview, a matching palette and a persistent selection', () => {
  const f = fixture('unknown');
  assert.equal(f.current(), 'sky');
  f.open();
  assert.deepEqual(f.choices, ids);
  for (const id of ids) {
    assert.ok(css.includes('[data-palette="' + id + '"] {'));
    f.select(id);
    assert.equal(f.current(), id);
    assert.equal(fixture(f.saved()).current(), id);
  }
  f.sync('mint');
  assert.equal(f.current(), 'mint');
  f.sync(null);
  assert.equal(f.current(), 'sky');
});

test('storage denial still allows the viewer to choose a theme for the page', () => {
  const f = fixture(null, true);
  f.open();
  f.select('amber');
  assert.equal(f.current(), 'amber');
  assert.match(f.status.textContent, /未允许保存/);
});
