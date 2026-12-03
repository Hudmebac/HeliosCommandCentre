/* Settings: appearance and theme editor, behaviour, AI, security, data. */
import { h, formatBytes } from '../util.js';
import { App, setState } from '../state.js';
import { api } from '../api.js';
import { toast, field, textInput, numberInput, selectInput, checkbox, openModal, confirmDialog } from '../ui.js';
import { applyTheme, effectiveTokens, THEME_GROUPS, THEME_META, THEME_PRESETS, TOKEN_ORDER } from '../theme.js';

export function render(host, app) {
  const settings = App.state.settings;
  const tokens = effectiveTokens(settings, App.state.themeTokens);

  const themeSelect = selectInput(settings.theme, THEME_META.map((theme) => ({
    value: theme.id,
    label: `${theme.name} · ${theme.group} (${theme.mode})`,
  })));
  const densitySelect = selectInput(settings.density, [
    { value: 'comfortable', label: 'Comfortable' },
    { value: 'compact', label: 'Compact' },
  ]);
  const scale = numberInput(settings.scale || 1, { min: 0.85, max: 1.35, step: 0.05 });
  const fontInput = textInput(settings.fontFamily || 'Segoe UI');
  const monoInput = textInput(settings.monoFamily || 'Cascadia Mono');
  const reduceMotion = checkbox(settings.reduceMotion, 'Reduce motion');
  const highContrast = checkbox(settings.highContrast, 'High contrast borders');
  const telemetryInterval = numberInput(Math.round((settings.telemetryIntervalMs || 15000) / 1000), { min: 5, max: 3600 });
  const discoveryTimeout = numberInput(settings.discoveryTimeoutSec || 6, { min: 2, max: 30 });
  const scanSubnet = textInput(settings.netScan.subnet || '', { placeholder: 'blank = this PC’s /24' });
  const scanPorts = textInput(settings.netScan.ports || '');
  const aiProvider = selectInput(settings.ai.provider, [
    { value: 'ollama', label: 'Ollama (local)' },
    { value: 'openai', label: 'OpenAI-compatible local server' },
  ]);
  const aiBase = textInput(settings.ai.baseUrl || '');
  const aiModel = textInput(settings.ai.model || '');
  const aiTimeout = numberInput(Math.round((settings.ai.timeoutMs || 45000) / 1000), { min: 5, max: 300 });

  const tokenInputs = new Map();
  const tokenGrid = h('div', { class: 'field-grid' });
  for (const [key, label] of TOKEN_ORDER) {
    const input = h('input', { type: 'color', value: tokens[key] || '#000000', style: { padding: '2px', height: '32px' } });
    tokenInputs.set(key, input);
    input.addEventListener('input', () => applyTokens());
    tokenGrid.append(field(label, input));
  }
  const radius = numberInput(tokens.radius ?? 10, { min: 0, max: 24 });
  radius.addEventListener('input', () => applyTokens());

  const themeCards = new Map();
  const themeGallery = h('div', { class: 'theme-gallery' });
  for (const group of THEME_GROUPS) {
    const themes = THEME_META.filter((theme) => theme.group === group);
    if (!themes.length) continue;
    const grid = h('div', { class: 'theme-grid' });
    for (const meta of themes) {
      const preset = THEME_PRESETS[meta.id] || THEME_PRESETS.dark;
      const preview = h('span', { class: 'theme-preview', 'aria-hidden': 'true' });
      preview.style.setProperty('--p-bg', preset.bg);
      preview.style.setProperty('--p-panel', preset.panel);
      preview.style.setProperty('--p-panel-alt', preset.panelAlt);
      preview.style.setProperty('--p-border', preset.border);
      preview.style.setProperty('--p-accent', preset.accent);
      const card = h(
        'button',
        {
          type: 'button',
          class: `theme-card${meta.id === settings.theme ? ' active' : ''}`,
          'aria-pressed': meta.id === settings.theme ? 'true' : 'false',
          title: meta.description,
          onclick: () => chooseTheme(meta.id, true),
        },
        preview,
        h('span', { class: 'theme-card-row' }, h('strong', null, meta.name), h('span', { class: 'theme-mode' }, meta.mode)),
        h('span', { class: 'theme-card-desc' }, meta.description)
      );
      themeCards.set(meta.id, card);
      grid.append(card);
    }
    themeGallery.append(h('div', { class: 'theme-group' }, h('div', { class: 'theme-group-title' }, group), grid));
  }

  function syncTokenInputs(preset) {
    for (const [key, input] of tokenInputs) {
      if (preset[key] !== undefined) input.value = preset[key];
    }
    radius.value = preset.radius ?? 10;
  }

  async function chooseTheme(id, announce) {
    const meta = THEME_META.find((theme) => theme.id === id) || THEME_META[0];
    const preset = THEME_PRESETS[meta.id] || THEME_PRESETS.dark;
    themeSelect.value = meta.id;
    App.state.settings.theme = meta.id;
    App.state.themeTokens = { ...preset };
    syncTokenInputs(preset);
    applyTheme(App.state.settings, preset);
    for (const [themeId, card] of themeCards) {
      const active = themeId === meta.id;
      card.classList.toggle('active', active);
      card.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    try {
      await api.theme.update(preset, meta.id);
      if (announce) toast(`${meta.name} theme applied`, 'ok');
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  let tokenSaveTimer = null;
  function applyTokens() {
    const next = {};
    for (const [key, input] of tokenInputs) next[key] = input.value;
    const nextRadius = Number(radius.value);
    next.radius = Number.isFinite(nextRadius) ? Math.max(0, Math.min(24, nextRadius)) : 10;
    App.state.themeTokens = next;
    applyTheme({ ...App.state.settings, theme: themeSelect.value }, next);
    clearTimeout(tokenSaveTimer);
    tokenSaveTimer = setTimeout(() => {
      api.theme.update(next, themeSelect.value).catch((error) => toast(error.message, 'error'));
    }, 500);
  }

  themeSelect.addEventListener('change', () => chooseTheme(themeSelect.value, true));

  for (const control of [densitySelect, scale, fontInput, monoInput]) {
    control.addEventListener('change', () => {
      Object.assign(App.state.settings, {
        density: densitySelect.value,
        scale: Number(scale.value) || 1,
        fontFamily: fontInput.value,
        monoFamily: monoInput.value,
      });
      applyTheme(App.state.settings, App.state.themeTokens);
    });
  }
  reduceMotion.input.addEventListener('change', () => {
    App.state.settings.reduceMotion = reduceMotion.input.checked;
    applyTheme(App.state.settings, App.state.themeTokens);
  });
  highContrast.input.addEventListener('change', () => {
    App.state.settings.highContrast = highContrast.input.checked;
    applyTheme(App.state.settings, App.state.themeTokens);
  });

  const saveButton = h(
    'button',
    {
      class: 'primary',
      onclick: async () => {
        try {
          const state = await api.settings.update({
            theme: themeSelect.value,
            density: densitySelect.value,
            scale: Number(scale.value) || 1,
            fontFamily: fontInput.value,
            monoFamily: monoInput.value,
            reduceMotion: reduceMotion.input.checked,
            highContrast: highContrast.input.checked,
            telemetryIntervalMs: (Number(telemetryInterval.value) || 15) * 1000,
            discoveryTimeoutSec: Number(discoveryTimeout.value) || 6,
            netScan: { subnet: scanSubnet.value.trim(), ports: scanPorts.value.trim() },
            ai: {
              provider: aiProvider.value,
              baseUrl: aiBase.value.trim(),
              model: aiModel.value.trim(),
              timeoutMs: (Number(aiTimeout.value) || 45) * 1000,
            },
          });
          App.state.settings = state;
          applyTheme(state, App.state.themeTokens);
          toast('Settings saved', 'ok');
        } catch (error) {
          toast(error.message, 'error');
        }
      },
    },
    'Save settings'
  );

  const security = App.state.settings.security;
  const authInfo = App.auth;
  const pinInput = h('input', { type: 'password', placeholder: 'New local PIN (min 4 characters)', autocomplete: 'off' });

  host.replaceChildren(
    h('div', { class: 'page-head' }, h('div', null, h('h1', { class: 'page-title' }, 'Settings'), h('div', { class: 'page-sub' }, 'Everything is stored locally. Nothing is sent to a Helios service.'))),
    h(
      'div',
      { class: 'grid-2' },
      h(
        'div',
        { class: 'panel' },
        h('div', { class: 'panel-head' }, h('h2', null, 'Appearance')),
        h(
          'div',
          { class: 'panel-body stack' },
          h('div', { class: 'field-grid' }, field('Theme', themeSelect), field('Density', densitySelect), field('UI scale', scale), field('Corner radius', radius)),
          h('div', { class: 'field-grid' }, field('Interface font', fontInput), field('Monospace font', monoInput)),
          h('div', { class: 'section-title', style: { 'margin-top': '6px' } }, 'Theme gallery'),
          h('div', { class: 'hint' }, 'Choose a complete look, from clean light and dark modes to colour-forward and futuristic palettes.'),
          themeGallery,
          reduceMotion.node,
          highContrast.node,
          h('div', { class: 'section-title', style: { 'margin-top': '6px' } }, 'Theme editor'),
          tokenGrid,
          h('div', { class: 'hint' }, 'Token edits apply instantly and are saved after half a second. “Reset configuration” restores defaults.')
        )
      ),
      h(
        'div',
        { class: 'panel' },
        h('div', { class: 'panel-head' }, h('h2', null, 'Behaviour')),
        h(
          'div',
          { class: 'panel-body stack' },
          h('div', { class: 'field-grid' }, field('Telemetry interval (s)', telemetryInterval), field('Discovery timeout (s)', discoveryTimeout)),
          field('Discovery subnet', scanSubnet, 'Leave blank to scan this PC’s local /24.'),
          field('Discovery ports', scanPorts),
          h('div', { class: 'section-title', style: { 'margin-top': '6px' } }, 'Local AI'),
          h('div', { class: 'field-grid' }, field('Provider', aiProvider), field('Model', aiModel)),
          field('Endpoint', aiBase, 'Ollama default: http://127.0.0.1:11434'),
          field('Timeout (s)', aiTimeout),
          h(
            'button',
            {
              class: 'ghost',
              onclick: async () => {
                try {
                  const status = await api.ai.status();
                  App.ai = status;
                  toast(status.reachable ? `${status.model} ready · ${status.models.length} models` : `Offline — ${status.detail}`, status.reachable ? 'ok' : 'error');
                } catch (error) {
                  toast(error.message, 'error');
                }
              },
            },
            'Test AI endpoint'
          ),
          saveButton
        )
      )
    ),
    h(
      'div',
      { class: 'grid-2', style: { 'margin-top': '14px' } },
      h(
        'div',
        { class: 'panel' },
        h('div', { class: 'panel-head' }, h('h2', null, 'Security')),
        h(
          'div',
          { class: 'panel-body stack' },
          h('div', { class: 'kv' }, h('span', null, 'Session role'), h('span', null, authInfo.role)),
          h('div', { class: 'kv' }, h('span', null, 'PIN protection'), h('span', null, authInfo.hasPin ? 'enabled' : 'not set')),
          h('div', { class: 'kv' }, h('span', null, 'Credential vault'), h('span', null, App.secrets ? `${App.secrets.backend}${App.secrets.encryptionAvailable ? '' : ' — unavailable'}` : 'unknown')),
          h('div', { class: 'hint' }, 'With a PIN set, Helios starts locked as viewer. Owner actions (credentials, backups, plugins) need the PIN. Destructive device commands always require an explicit confirmation.'),
          pinInput,
          h(
            'div',
            { class: 'widget-actions' },
            h(
              'button',
              {
                class: 'primary',
                onclick: async () => {
                  try {
                    const result = await api.auth.setPin(pinInput.value);
                    App.auth = result.auth;
                    pinInput.value = '';
                    toast(result.auth.hasPin ? 'PIN set — app will start locked' : 'PIN cleared', 'ok');
                    app.reload();
                  } catch (error) {
                    toast(error.message, 'error');
                  }
                },
              },
              'Set / replace PIN'
            ),
            authInfo.hasPin ? h('button', { class: 'ghost', onclick: async () => { App.auth = await api.auth.lock(); app.renderLock(); } }, 'Lock now') : null,
            authInfo.hasPin ? h('button', { class: 'danger', onclick: async () => { const ok = await confirmDialog('Clear the local PIN? Helios will open unlocked as owner.'); if (!ok) return; const result = await api.auth.setPin(''); App.auth = result.auth; toast('PIN cleared'); app.reload(); } }, 'Clear PIN') : null
          ),
          h('div', { class: 'section-title', style: { 'margin-top': '8px' } }, 'Access matrix'),
          h('div', { class: 'hint mono' }, Object.entries(authInfo.permissions || {}).map(([key, allowed]) => `${allowed ? '✓' : '·'} ${key}`).join('\n'))
        )
      ),
      h(
        'div',
        { class: 'panel' },
        h('div', { class: 'panel-head' }, h('h2', null, 'Data & about')),
        h(
          'div',
          { class: 'panel-body stack' },
          h('div', { class: 'kv' }, h('span', null, 'Data folder'), h('span', { class: 'mono' }, (App.appInfo && App.appInfo.dataDir) || '')),
          h('div', { class: 'kv' }, h('span', null, 'State file'), h('span', { class: 'mono' }, 'state.json + backups/')),
          h('div', { class: 'kv' }, h('span', null, 'Runtime'), h('span', { class: 'mono' }, App.appInfo ? `electron ${App.appInfo.versions.electron}` : '')),
          h('div', { class: 'kv' }, h('span', null, 'Version'), h('span', { class: 'mono' }, App.appInfo ? App.appInfo.version : '')),
          App.metrics
            ? h(
                'div',
                null,
                h('div', { class: 'section-title' }, 'Performance (measured)'),
                h('div', { class: 'kv' }, h('span', null, 'Main memory'), h('span', null, `${App.metrics.memoryMb} MB`)),
                h('div', { class: 'kv' }, h('span', null, 'Windows'), h('span', null, String(App.metrics.windows))),
                h('div', { class: 'kv' }, h('span', null, 'Uptime'), h('span', null, `${App.metrics.uptimeSec}s`))
              )
            : null,
          h(
            'div',
            { class: 'widget-actions' },
            h('button', { class: 'ghost', onclick: async () => { const result = await api.recovery.export(); toast(`Exported to ${result.file} (${formatBytes(result.bytes)})`, 'ok'); } }, 'Export backup now'),
            h('button', { class: 'ghost', onclick: () => app.openNav('recovery') }, 'Recovery Centre'),
            h('button', { class: 'ghost', onclick: () => app.openNav('plugins') }, 'Plugin SDK')
          ),
          security.requirePinForDestructive
            ? h('div', { class: 'hint' }, 'A PIN is set: destructive actions are gated on it.')
            : h('div', { class: 'hint' }, 'No PIN set: this local session runs as owner. Set a PIN to gate privileges.')
        )
      )
    )
  );
  void settings;
  void openModal;
  return () => clearTimeout(tokenSaveTimer);
}
