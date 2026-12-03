/* Shared UI primitives: modal, confirmation, toasts, small form builders. */
import { h, clear } from './util.js';

const modalRoot = () => document.getElementById('modal-root');
const toastRoot = () => document.getElementById('toast-root');

export function toast(message, kind) {
  const root = toastRoot();
  const node = h('div', { class: `toast ${kind || ''}` }, message);
  root.append(node);
  setTimeout(() => {
    node.style.opacity = '0';
    node.style.transform = 'translateY(4px)';
    node.style.transition = 'opacity 180ms ease, transform 180ms ease';
    setTimeout(() => node.remove(), 220);
  }, kind === 'error' ? 6500 : 3800);
}

export function closeModal() {
  const root = modalRoot();
  clear(root);
  root.hidden = true;
}

/**
 * Open a modal. Returns the modal element; `onClose` fires for every close path.
 */
export function openModal(options) {
  const root = modalRoot();
  const opts = options || {};
  let resolveClose;
  const closed = new Promise((resolve) => {
    resolveClose = resolve;
  });
  const close = () => {
    closeModal();
    if (opts.onClose) opts.onClose();
    resolveClose(true);
  };
  const modal = h(
    'div',
    { class: `modal ${opts.wide ? 'wide' : ''}`, role: 'dialog', 'aria-modal': 'true' },
    h(
      'div',
      { class: 'modal-head' },
      h('h2', opts.title || ''),
      h('button', { class: 'icon-btn', title: 'Close', onclick: close }, '✕')
    ),
    h('div', { class: 'modal-body' }, opts.body || ''),
    opts.footer === null
      ? null
      : h('div', { class: 'modal-foot' }, opts.footer || h('button', { class: 'ghost', onclick: close }, 'Close'))
  );
  clear(root);
  root.append(modal);
  root.hidden = false;
  root.onclick = (event) => {
    if (event.target === root) close();
  };
  modal.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') close();
  });
  const focusable = modal.querySelector('input, select, textarea, button');
  if (focusable) setTimeout(() => focusable.focus(), 30);
  return { modal, close, closed };
}

/** Two-step confirmation used for resets and other destructive configuration. */
export function confirmDialog(message, options) {
  const opts = options || {};
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const dialog = openModal({
      title: opts.title || 'Please confirm',
      body: h('p', { class: 'muted' }, message),
      footer: h(
        'div',
        { style: { display: 'flex', gap: '8px' } },
        h('button', { class: 'ghost', onclick: () => { finish(false); dialog.close(); } }, 'Cancel'),
        h('button', { class: opts.danger === false ? 'primary' : 'danger', onclick: () => { finish(true); dialog.close(); } }, opts.okLabel || 'Confirm')
      ),
      onClose: () => finish(false),
    });
  });
}

export function field(label, input, hint) {
  return h('div', { class: 'field' }, h('label', label), input, hint ? h('div', { class: 'hint' }, hint) : null);
}

export function textInput(value, attrs) {
  return h('input', Object.assign({ type: 'text', value: value === undefined || value === null ? '' : value }, attrs || {}));
}

export function numberInput(value, attrs) {
  return h('input', Object.assign({ type: 'number', value: value === undefined || value === null ? '' : value }, attrs || {}));
}

export function selectInput(value, options, attrs) {
  const node = h('select', attrs || {});
  for (const option of options) {
    node.append(h('option', { value: option.value, selected: String(option.value) === String(value) }, option.label));
  }
  return node;
}

export function checkbox(checked, label) {
  const input = h('input', { type: 'checkbox', checked: Boolean(checked) });
  return { node: h('label', { class: 'check' }, input, label), input };
}

export function emptyState(title, detail, action) {
  return h('div', { class: 'empty' }, h('strong', title), h('div', null, detail), action || null);
}
