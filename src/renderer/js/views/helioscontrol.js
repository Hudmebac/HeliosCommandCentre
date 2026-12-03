/* Helios Control: the standalone GivEnergy web app, shown inside this console.
   It gets its own persistent session (the guest keeps its own cookies and API
   key), so this page behaves exactly as it does in a browser tab. */
import { h } from '../util.js';
import { App, activeDashboard } from '../state.js';
import { api } from '../api.js';
import { toast } from '../ui.js';

const DEFAULT_URL = 'http://localhost:3000';
const START_HINT = 'Start it on this PC: cd /d F:\\HeliosControl then npm run dev, and leave that window open.';

function normalise(value) {
  const text = String(value || '').trim();
  if (!text) return DEFAULT_URL;
  return /^https?:\/\//i.test(text) ? text : `http://${text}`;
}

export function render(host, app) {
  const saved = (App.state.ui && App.state.ui.heliosControlUrl) || DEFAULT_URL;
  const urlInput = h('input', { type: 'url', value: saved, placeholder: DEFAULT_URL, spellcheck: 'false', 'aria-label': 'Helios Control URL' });
  const hint = h('div', { class: 'hint' }, '');
  const frame = h('div', {
    style: { margin: '14px 0 0', overflow: 'hidden', height: 'calc(100vh - 236px)', 'min-height': '420px', background: 'var(--panel)', 'border-radius': '10px' },
  });
  let view = null;

  function load(value) {
    const url = normalise(value);
    urlInput.value = url;
    if (view) view.remove();
    const guest = document.createElement('webview');
    guest.className = 'embed';
    guest.setAttribute('partition', 'persist:helios-control');
    guest.setAttribute('allowpopups', 'false');
    guest.setAttribute('aria-label', 'Helios Control');
    guest.setAttribute('src', url);
    guest.style.width = '100%';
    guest.style.height = '100%';
    guest.addEventListener('did-finish-load', () => {
      hint.textContent = `Showing ${url}. It runs in its own session, separate from this console.`;
    });
    guest.addEventListener('did-fail-load', (event) => {
      /* -3 is an aborted load, which a reload or a new src triggers by design. */
      if (event && event.errorCode === -3) return;
      hint.textContent = `${url} did not answer (${(event && event.errorDescription) || 'load failed'}). ${START_HINT}`;
    });
    view = guest;
    frame.replaceChildren(guest);
    api.ui.update({ heliosControlUrl: url }).catch(() => {});
  }

  async function pinToDashboard() {
    const dashboard = activeDashboard();
    if (!dashboard) {
      toast('No dashboard is active', 'error');
      return;
    }
    const url = normalise(urlInput.value);
    try {
      await api.widgets.add(dashboard.id, {
        kind: 'helioscontrol',
        title: 'Helios Control',
        config: { url, label: 'Helios Control' },
        w: 8,
        h: 6,
      });
      toast(`Added to “${dashboard.name}” — open Dashboards to place it`, 'ok');
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  const controls = h(
    'div',
    { style: { display: 'flex', gap: '8px', 'flex-wrap': 'wrap', 'align-items': 'center' } },
    h('div', { style: { flex: '1 1 280px' } }, urlInput),
    h('button', { class: 'primary', onclick: () => load(urlInput.value) }, 'Open'),
    h('button', { class: 'ghost', onclick: () => view && view.reload() }, 'Reload'),
    h('button', { class: 'ghost', onclick: () => api.openExternal(normalise(urlInput.value)) }, 'Open in browser'),
    h('button', { class: 'ghost', onclick: pinToDashboard }, 'Pin to dashboard')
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
        h('h1', { class: 'page-title' }, 'Helios Control'),
        h(
          'div',
          { class: 'page-sub' },
          'Your own GivEnergy dashboard web app (F:\\HeliosControl), shown in a frame here — not this console’s controls; use GivEnergy for those'
        )
      ),
      h('div', { class: 'widget-actions' }, h('span', { class: 'hint' }, 'Pin it to a dashboard to keep it on screen'))
    ),
    h(
      'div',
      {
        class: 'stack',
        style: { padding: '10px 14px', border: '1px solid rgba(148,163,184,0.18)', 'border-radius': '10px', margin: '12px 0 0' },
      },
      h(
        'div',
        { class: 'hint' },
        'What it is: a GivEnergy dashboard built with Next.js in Firebase Studio — cards for solar, home, battery, grid and the EV charger, plus high-usage alerts. It reads the GivEnergy API with the key stored in its own browser storage.'
      ),
      h(
        'div',
        { class: 'hint' },
        'Why it is here: it is embedded so you can run it beside this console. Nothing in this console depends on it, it keeps its own session, and closing it changes nothing.'
      ),
      h(
        'div',
        { class: 'hint' },
        'How to start it on this PC: cd /d F:\\HeliosControl then npm run dev, and leave that window open — without it, the frame has nothing to show.'
      )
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
