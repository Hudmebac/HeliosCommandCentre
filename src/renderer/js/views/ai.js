/* Helios AI: local model chat, briefing and diagnosis. Read-only by design. */
import { h, clear } from '../util.js';
import { App } from '../state.js';
import { api } from '../api.js';
import { toast } from '../ui.js';

export function render(host, app) {
  const statusBar = h('div', { class: 'row', style: { 'align-items': 'center', gap: '10px' } });
  const chat = h('div', { class: 'chat' });
  const input = h('textarea', { placeholder: 'Ask about your devices, a log, a failure or an automation idea…', style: { 'min-height': '74px' } });
  const send = h('button', { class: 'primary' }, 'Send');
  const busy = h('span', { class: 'hint' }, '');

  function renderStatus() {
    const status = App.ai || {};
    statusBar.replaceChildren(
      h('span', { class: `badge ${status.reachable ? 'online' : 'offline'}` }, status.reachable ? 'local model online' : 'offline'),
      h('span', { class: 'hint' }, status.reachable ? `${status.model} · ${status.models.length} model(s) · ${status.latencyMs} ms` : status.detail || 'Start Ollama, or point Settings → AI at a local endpoint.'),
      h('span', { class: 'hint' }, 'Nothing leaves this PC unless you configure an endpoint that is not local.')
    );
  }

  function renderChat() {
    chat.replaceChildren();
    if (!App.chat.length) {
      chat.append(
        h('div', { class: 'msg system' }, 'The assistant can explain state, draft widgets, analyse failures and suggest automations. It cannot execute a command.'),
        h('div', { class: 'msg assistant' }, 'Ask me: “Which devices are offline?”, “Draft a widget for the solar inverter”, or “What should I check first?”')
      );
      return;
    }
    for (const message of App.chat) chat.append(h('div', { class: `msg ${message.role}` }, message.content));
    chat.scrollTop = chat.scrollHeight;
  }

  async function ask(text) {
    const question = String(text || input.value || '').trim();
    if (!question) return;
    input.value = '';
    App.chat.push({ role: 'user', content: question });
    renderChat();
    busy.textContent = 'Thinking locally…';
    send.disabled = true;
    try {
      const result = await api.ai.chat(App.chat, app.contextSummary());
      App.chat.push({ role: 'assistant', content: result.ok ? result.content : `⚠ ${result.error}` });
      if (result.ok) busy.textContent = `${result.ms} ms${result.tokensPerSecond ? ` · ${result.tokensPerSecond} tok/s` : ''}`;
      else busy.textContent = '';
    } catch (error) {
      App.chat.push({ role: 'assistant', content: `⚠ ${error.message}` });
      busy.textContent = '';
    } finally {
      send.disabled = false;
      renderChat();
    }
  }

  send.addEventListener('click', () => ask());
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) ask();
  });

  host.replaceChildren(
    h(
      'div',
      { class: 'page-head' },
      h('div', null, h('h1', { class: 'page-title' }, 'Helios AI'), h('div', { class: 'page-sub' }, 'Local-first assistant for discovery, explanation, widgets and troubleshooting'))
    ),
    h(
      'div',
      { class: 'panel', style: { 'margin-bottom': '14px' } },
      h('div', { class: 'panel-head' }, h('h2', null, 'Model'), h('button', { class: 'ghost small', onclick: async () => { App.ai = await api.ai.status(); renderStatus(); } }, 'Re-check')),
      h('div', { class: 'panel-body stack' }, statusBar,
        h('div', { style: { display: 'flex', gap: '8px', 'flex-wrap': 'wrap' } },
          h('button', { class: 'ghost', onclick: async () => { const b = await api.ai.briefing(); App.chat.push({ role: 'assistant', content: b.text }); renderChat(); } }, 'Today’s briefing'),
          h('button', { class: 'ghost', onclick: () => ask('Which devices are offline, and what is the most likely shared cause? Use only the live state provided.') }, 'Explain offline devices'),
          h('button', { class: 'ghost', onclick: async () => { busy.textContent = 'Analysing…'; const d = await api.ai.diagnose(); App.chat.push({ role: 'assistant', content: d.ok ? d.content : `${d.briefing}\n\n⚠ ${d.error}` }); busy.textContent = ''; renderChat(); } }, 'Diagnose with model'),
          h('button', { class: 'ghost', onclick: () => { App.chat = []; renderChat(); } }, 'Clear transcript')
        )
      )
    ),
    h(
      'div',
      { class: 'panel' },
      h('div', { class: 'panel-head' }, h('h2', null, 'Assistant'), h('span', { class: 'hint' }, 'Ctrl+Enter to send')),
      h('div', { class: 'panel-body stack' }, chat, input, h('div', { style: { display: 'flex', gap: '10px', 'align-items': 'center' } }, send, busy))
    )
  );
  renderStatus();
  renderChat();
  return () => {};
}

export function cleanup() {
  /* nothing to dispose */
}
