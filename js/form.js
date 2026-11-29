// 设置页用的表单小组件，全部直接绑定到 settings 路径。
import { h, icon, toast } from './ui.js';
import { S } from './settings.js';

export function group(title, ...children) {
  return h('div', { class: 'group' },
    title && h('div', { class: 'group-title' }, title),
    h('div', { class: 'group-body' }, children));
}

export const hint = (text) => h('div', { class: 'hint' }, text);

export function row(label, control, { stacked = false } = {}) {
  return h('label', { class: 'row' + (stacked ? ' row-stacked' : '') },
    h('span', { class: 'row-label' }, label), control);
}

// check(value)：保存前的校验，抛出时不保存，输入框恢复成原来的值并提示原因（留空不校验）
export function textField(path, { label, type = 'text', placeholder = '', stacked = false, onChange, check } = {}) {
  const input = h('input', {
    class: 'input', type, placeholder, value: S.get(path) ?? '',
    autocomplete: 'off', autocapitalize: 'off', spellcheck: false,
    onChange: async () => {
      const v = input.value.trim();
      if (check && v) {
        try { check(v); } catch (e) { toast(e.message, 4500); input.value = S.get(path) ?? ''; return; }
      }
      await S.set(path, v);
      onChange?.(v);
    },
  });
  return row(label, input, { stacked });
}

export function numberField(path, { label, min, max, step = 1, placeholder = '' } = {}) {
  const input = h('input', {
    class: 'input input-num', type: 'number', inputMode: 'decimal', min, max, step, placeholder, value: S.get(path) ?? '',
    onChange: async () => {
      let v = Number(input.value);
      if (!Number.isFinite(v)) v = 0;
      if (min != null) v = Math.max(min, v);
      if (max != null) v = Math.min(max, v);
      input.value = v;
      await S.set(path, v);
    },
  });
  return row(label, input);
}

export function selectField(path, { label, options, onChange } = {}) {
  const sel = h('select', { class: 'input', onChange: async () => { await S.set(path, sel.value); onChange?.(sel.value); } },
    options.map(([v, t]) => h('option', { value: v }, t)));
  sel.value = S.get(path) ?? '';
  return row(label, sel);
}

export function toggleField(path, { label, onChange } = {}) {
  const input = h('input', {
    type: 'checkbox', class: 'switch', checked: !!S.get(path),
    onChange: async () => { await S.set(path, input.checked); onChange?.(input.checked); },
  });
  return row(label, input);
}

export function areaField(path, { label, rows = 5, placeholder = '' } = {}) {
  const ta = h('textarea', {
    class: 'input', rows, placeholder, value: S.get(path) ?? '', spellcheck: false,
    onChange: async () => { await S.set(path, ta.value); },
  });
  return row(label, ta, { stacked: true });
}

export function colorField(path, { label } = {}) {
  const input = h('input', { type: 'color', class: 'color', value: S.get(path) || '#888888', onChange: async () => { await S.set(path, input.value); clear.hidden = false; } });
  const clear = h('button', { class: 'link', type: 'button', hidden: !S.get(path), onClick: async (e) => { e.preventDefault(); await S.set(path, ''); clear.hidden = true; } }, '恢复默认');
  return h('div', { class: 'row' }, h('span', { class: 'row-label' }, label), h('span', { class: 'row-inline' }, clear, input));
}

export function button(label, onClick, { danger = false, primary = false } = {}) {
  const b = h('button', {
    class: 'row row-btn' + (danger ? ' danger' : '') + (primary ? ' primary' : ''), type: 'button',
    onClick: async () => {
      if (b.disabled) return;
      b.disabled = true;
      try { await onClick(b); } finally { b.disabled = false; }
    },
  }, label);
  return b;
}

export function navRow(label, onClick, value = '') {
  const val = h('span', { class: 'row-value' }, value);
  const el = h('button', { class: 'row row-nav', type: 'button', onClick }, h('span', { class: 'row-label' }, label), val, icon('chevron', 16));
  el.setValue = (v) => { val.textContent = v; };
  return el;
}
