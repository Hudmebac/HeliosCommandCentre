/* GivEnergy portal: the account's own dashboard and settings pages, embedded
   with the sign-in the account already has. It keeps its own session in this
   console (partition persist:givenergy-portal), so the personal API token's
   48 calls a day are not used here at all. */
import { h } from '../util.js';
import { App } from '../state.js';
import { api } from '../api.js';

const DEFAULT_URL = 'https://givenergy.cloud/dashboard';

/** Only the GivEnergy portal itself, over https: nothing else loads here. */
function normalise(value) {
  const text = String(value || '').trim();
  if (!text) return DEFAULT_URL;
  const withScheme = /^https?:\/\//i.test(text) ? text : `https://${text}`;
  try {
    const url = new URL(withScheme);
    if (url.protocol !== 'https:') return DEFAULT_URL;
    if (url.hostname !== 'givenergy.cloud' && !url.hostname.endsWith('.givenergy.cloud')) return DEFAULT_URL;
    return url.href.slice(0, 300);
  } catch {
    return DEFAULT_URL;
  }
}

export function render(host, app) {
  const saved = normalise(App.state.ui && App.state.ui.givenergyPortalUrl);
  const urlInput = h('input', {
    type: 'url',
    value: saved,
    placeholder: DEFAULT_URL,
    spellcheck: 'false',
    'aria-label': 'GivEnergy portal URL',
  });
  const hint = h(
    'div',
    { class: 'hint' },
    'Sign in once in this panel: the session lives in this console and survives a restart. Nothing here touches the API token.'
  );
  const frame = h('div', {
    style: {
      margin: '14px 0 0',
      overflow: 'hidden',
      height: 'calc(100vh - 236px)',
      'min-height': '420px',
      background: 'var(--panel)',
      'border-radius': '10px',
    },
  });
  let view = null;
  let lastSaved = saved;

  function remember(url) {
    const normalised = normalise(url);
    if (normalised === lastSaved) return;
    lastSaved = normalised;
    api.ui.update({ givenergyPortalUrl: normalised }).catch(() => {});
  }

  function load(value) {
    const url = normalise(value);
    urlInput.value = url;
    if (view) view.remove();
    const guest = document.createElement('webview');
    guest.className = 'embed';
    guest.setAttribute('partition', 'persist:givenergy-portal');
    guest.setAttribute('allowpopups', 'false');
    guest.setAttribute('aria-label', 'GivEnergy portal');
    guest.setAttribute('src', url);
    guest.style.width = '100%';
    guest.style.height = '100%';
    guest.addEventListener('did-finish-load', () => {
      const current = guest.getURL && guest.getURL();
      hint.textContent = `Showing ${current || url}. Signed in here, so the API token's daily calls are untouched.`;
      if (current) remember(current);
    });
    guest.addEventListener('did-fail-load', (event) => {
      /* -3 is an aborted load, which a reload or a new src triggers by design. */
      if (event && event.errorCode === -3) return;
      hint.textContent = `${url} did not load (${(event && event.errorDescription) || 'load failed'}). Try Open in browser.`;
    });
    view = guest;
    frame.replaceChildren(guest);
    remember(url);
  }

  const controls = h(
    'div',
    { style: { display: 'flex', gap: '8px', 'flex-wrap': 'wrap', 'align-items': 'center' } },
    h('div', { style: { flex: '1 1 320px' } }, urlInput),
    h('button', { class: 'primary', onclick: () => load(urlInput.value) }, 'Open'),
    h('button', { class: 'ghost', onclick: () => view && view.reload() }, 'Reload'),
    h('button', { class: 'ghost', onclick: () => api.openExternal(normalise(urlInput.value)) }, 'Open in browser')
  );

  urlInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') load(urlInput.value);
  });

  host.replaceChildren(
    h(
      'div',
      { class: 'page-head' },
      h(
        'div',
        null,
        h('h1', { class: 'page-title' }, 'GivEnergy portal'),
        h('div', { class: 'page-sub' }, 'Your dashboard, system mode settings and battery options, signed in here')
      ),
      h('div', { class: 'widget-actions' }, h('span', { class: 'hint' }, 'No API token needed'))
    ),
    controls,
    hint,
    frame
  );

  load(saved);
  void app;
  return () => {
    if (view) view.remove();
  };
}
