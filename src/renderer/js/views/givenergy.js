/* GivEnergy cloud: live solar, battery, grid and EV charger readings.
   Read-only by design — this view never sends a control command. */
import { h, clear, timeAgo } from '../util.js';
import { App } from '../state.js';
import { api } from '../api.js';
import { toast, field, confirmDialog } from '../ui.js';

const AUTO_REFRESH_MS = 60000;

function kv(label, value, unit) {
  const empty = value === null || value === undefined || value === '';
  return h(
    'div',
    { class: 'kv' },
    h('span', null, label),
    h('span', { class: empty ? 'hint' : 'mono' }, empty ? '—' : `${value}${unit ? ` ${unit}` : ''}`)
  );
}

function statCard(title, value, unit, hint, badge) {
  return h(
    'article',
    { class: 'widget' },
    h(
      'div',
      { class: 'widget-head' },
      h('span', { class: 'widget-title' }, title),
      badge ? h('span', { class: `badge ${badge.tone}` }, badge.label) : null
    ),
    h(
      'div',
      { class: 'widget-body stack' },
      h(
        'div',
        { style: { 'font-size': '26px', 'font-weight': '600', 'line-height': '1.1' } },
        value === null || value === undefined ? '—' : String(value),
        unit ? h('span', { class: 'hint', style: { 'font-size': '13px', 'margin-left': '4px' } }, unit) : null
      ),
      hint ? h('div', { class: 'hint' }, hint) : null
    )
  );
}

export function render(host, app) {
  let latest = App.givenergy || null;
  let keyState = App.givenergyKey || null;
  let loading = false;
  let disposed = false;

  const statusHint = h('span', { class: 'hint' }, '');
  const keyPanel = h('div', { class: 'panel' });
  const localPanel = h('div', { class: 'panel' });
  const dataPanel = h('div', { class: 'panel' });
  const refreshButton = h('button', { class: 'primary', onclick: () => refresh(true) }, 'Refresh now');
  const keyInput = h('input', {
    type: 'password',
    placeholder: 'Paste your GivEnergy API key',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const hostInput = h('input', {
    type: 'text',
    value: (App.state.ui && App.state.ui.givenergyLocalHost) || '',
    placeholder: 'auto — scan this network, or e.g. 192.168.0.253',
    spellcheck: 'false',
  });
  keyInput.addEventListener('input', () => drawKeyPanel());

  async function refresh(announce) {
    if (loading) return;
    loading = true;
    refreshButton.disabled = true;
    if (announce) statusHint.textContent = 'Reading the GivEnergy cloud…';
    try {
      latest = await api.givenergy.status();
      App.givenergy = latest;
      keyState = await api.givenergy.keyStatus();
      App.givenergyKey = keyState;
      statusHint.textContent = '';
      if (announce) {
        if (latest.ok) toast('GivEnergy readings updated', 'ok');
        else toast(latest.error, 'error');
      }
    } catch (error) {
      latest = { ok: false, configured: Boolean(keyState && keyState.configured), error: error.message };
      statusHint.textContent = error.message;
      if (announce) toast(error.message, 'error');
    } finally {
      loading = false;
      refreshButton.disabled = false;
      if (!disposed) draw();
    }
  }

  async function saveKey() {
    try {
      const result = await api.givenergy.saveKey(keyInput.value);
      keyInput.value = '';
      toast(
        result.verified
          ? 'Token stored and confirmed by GivEnergy'
          : `Token stored, but not confirmed yet: ${result.verification}`,
        result.verified ? 'ok' : 'error'
      );
      await refresh(false);
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  async function verifyNow() {
    try {
      const result = await api.givenergy.verifyKey();
      toast(result.verified ? 'GivEnergy confirmed the stored token' : result.error, result.verified ? 'ok' : 'error');
      await refresh(false);
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  async function clearKey() {
    const confirmed = await confirmDialog('Remove the stored GivEnergy API key from this PC?');
    if (!confirmed) return;
    try {
      await api.givenergy.clearKey();
      latest = null;
      App.givenergy = null;
      toast('GivEnergy API key removed', 'ok');
      await refresh(false);
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  function drawKeyPanel() {
    const configured = Boolean(keyState && keyState.configured);
    const encrypted = Boolean(keyState && keyState.encryptionAvailable);
    /* "no key" means nothing is in the vault yet — text typed into the box is
       not stored until Save key succeeds. */
    const typed = Boolean(keyInput.value.trim());
    /* The verdict is persisted in the app state, so a rejected token still
       reads as unconfirmed after a restart. */
    const stored = keyState && keyState.verification;
    const badge = configured
      ? stored && stored.verified === false
        ? { cls: 'warn', text: 'stored · unconfirmed' }
        : { cls: 'ok', text: 'key stored' }
      : { cls: 'warn', text: typed ? 'typed, not saved' : 'no key stored' };
    clear(keyPanel);
    keyPanel.append(
      h(
        'div',
        { class: 'panel-head' },
        h('h2', null, 'GivEnergy cloud account'),
        h('span', { class: `badge ${badge.cls}` }, badge.text)
      ),
      h(
        'div',
        { class: 'panel-body stack' },
        h(
          'div',
          { class: 'hint' },
          configured
            ? 'Readings come from api.givenergy.cloud only when the local inverter cannot answer. The token is decrypted in the main process only, so this window never holds it.'
            : typed
              ? 'The token in the box is not stored yet — press Save key. Local readings work without it.'
              : 'Local readings need no token. A token is only used when the inverter cannot be reached on the LAN (and for EV charger data). Create one at givenergy.cloud under Account → API keys.'
        ),
        field(configured ? 'Replace key' : 'API key', keyInput),
        h(
          'div',
          { class: 'widget-actions' },
          h('button', { class: 'primary', onclick: saveKey }, configured ? 'Replace key' : 'Save key'),
          configured ? h('button', { class: 'ghost', onclick: verifyNow }, 'Verify with cloud') : null,
          configured ? h('button', { class: 'danger', onclick: clearKey }, 'Forget key') : null
        ),
        h(
          'div',
          { class: 'hint' },
          keyState
            ? `Vault: ${keyState.backend}${encrypted ? '' : ' — encryption unavailable, so no key can be stored'}`
            : 'Vault state unknown'
        ),
        stored && stored.verified === false
          ? h('div', { class: 'hint' }, `Not confirmed by GivEnergy: ${stored.detail}${stored.at ? ` (checked ${timeAgo(stored.at)})` : ''}`)
          : null,
        stored && stored.verified
          ? h('div', { class: 'hint' }, `GivEnergy confirmed this token${stored.at ? ` ${timeAgo(stored.at)}` : ''}.`)
          : null
      )
    );
  }

  function drawDataPanel() {
    clear(dataPanel);
    const head = h(
      'div',
      { class: 'panel-head' },
      h('h2', null, 'Live readings'),
      h(
        'span',
        { class: 'hint' },
        latest && latest.ok
          ? `${latest.source === 'local modbus' ? 'local modbus' : 'api.givenergy.cloud'} · updated ${timeAgo(latest.fetchedAt)}`
          : 'read-only'
      )
    );

    if (!latest) {
      dataPanel.append(head, h('div', { class: 'panel-body hint' }, 'Reading…'));
      return;
    }

    if (!latest.ok) {
      dataPanel.append(
        head,
        h(
          'div',
          { class: 'panel-body stack' },
          h('div', { class: 'widget-error' }, latest.error),
          latest.localError ? h('div', { class: 'hint' }, `Local: ${latest.localError}`) : null,
          h(
            'div',
            { class: 'hint' },
            'These numbers are not cached: with neither the local inverter nor the cloud answering there is nothing to show. Nothing is guessed.'
          )
        )
      );
      return;
    }

    const reading = latest;
    const today = reading.today || {};
    const battery = reading.battery || {};
    const grid = reading.grid || {};
    const ev = reading.ev;

    const cards = h(
      'div',
      { class: 'grid-3' },
      statCard('Solar', reading.solar.kw, 'kW', 'Generation right now'),
      statCard('Home', reading.home.kw, 'kW', 'Consumption right now'),
      statCard(
        'Battery',
        battery.percent,
        '%',
        battery.kw === null
          ? 'Charge level'
          : `${battery.flow} ${Math.abs(battery.kw)} kW · ${battery.energyKWh === null ? '—' : battery.energyKWh} of ${battery.capacityKWh === null ? '—' : battery.capacityKWh} kWh`,
        { label: battery.flow || 'unknown', tone: battery.flow === 'idle' ? 'warn' : 'ok' }
      ),
      statCard(
        'Grid',
        grid.kw,
        'kW',
        grid.flow === 'idle' ? 'Neither importing nor exporting' : `${grid.flow} right now`,
        { label: grid.flow || 'unknown', tone: grid.flow === 'importing' ? 'warn' : 'ok' }
      ),
      ev
        ? statCard('EV charger', ev.kw, 'kW', `${ev.status}${ev.sessionKwh === null ? '' : ` · ${ev.sessionKwh} kWh this session`}`)
        : statCard(
            'EV charger',
            null,
            'kW',
            reading.source === 'local modbus' ? 'Cloud only — the local register block does not carry it' : 'No EV charger on this account'
          )
    );

    const totals = h(
      'div',
      { class: 'grid-2', style: { 'margin-top': '14px' } },
      h(
        'div',
        { class: 'panel' },
        h('div', { class: 'panel-head' }, h('h2', null, 'Today')),
        h(
          'div',
          { class: 'panel-body stack' },
          kv('Solar', today.solar, 'kWh'),
          kv('Consumption', today.consumption, 'kWh'),
          kv('Grid import', today.gridImport, 'kWh'),
          kv('Grid export', today.gridExport, 'kWh')
        )
      ),
      h(
        'div',
        { class: 'panel' },
        h('div', { class: 'panel-head' }, h('h2', null, 'System')),
        h(
          'div',
          { class: 'panel-body stack' },
          kv('Inverter', reading.inverter.serial, ''),
          kv('Battery charge', today.batteryCharge, 'kWh'),
          kv('Battery discharge', today.batteryDischarge, 'kWh'),
          kv('AC charge', today.acCharge === undefined ? today.evCharge : today.acCharge, 'kWh'),
          kv('Reported by API', reading.apiTime, '')
        )
      )
    );

    const alerts = (reading.alerts || []).map((alert) =>
      h(
        'div',
        { class: 'kv' },
        h('span', { class: `badge ${alert.severity === 'critical' ? 'bad' : 'warn'}` }, alert.severity),
        h('span', null, alert.message)
      )
    );

    dataPanel.append(
      head,
      h(
        'div',
        { class: 'panel-body stack' },
        cards,
        alerts.length ? h('div', { class: 'stack' }, alerts) : null,
        totals,
        h(
          'div',
          { class: 'hint' },
          'Read-only: Helios reads this account and never sends a control command to GivEnergy. Auto-refresh runs every 60 s while this view is open.'
        )
      )
    );
  }

  async function saveHost() {
    try {
      const ui = await api.ui.update({ givenergyLocalHost: hostInput.value.trim() });
      App.state.ui = ui;
      toast(ui.givenergyLocalHost ? `Local inverter set to ${ui.givenergyLocalHost}` : 'Cleared — Helios will scan this network', 'ok');
      await refresh(false);
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  function drawLocalPanel() {
    const host = (App.state.ui && App.state.ui.givenergyLocalHost) || '';
    const usingLocal = Boolean(latest && latest.ok && latest.source === 'local modbus');
    clear(localPanel);
    localPanel.append(
      h(
        'div',
        { class: 'panel-head' },
        h('h2', null, 'Local inverter'),
        h('span', { class: `badge ${usingLocal ? 'ok' : 'warn'}` }, usingLocal ? 'connected' : 'not in use')
      ),
      h(
        'div',
        { class: 'panel-body stack' },
        h(
          'div',
          { class: 'hint' },
          'Reads the inverter directly over Modbus TCP on port 8899 — no cloud request, so the token rate limit cannot bite. Leave it blank to scan this network once and remember what it finds.'
        ),
        field('Inverter address', hostInput),
        h(
          'div',
          { class: 'widget-actions' },
          h('button', { class: 'primary', onclick: saveHost }, 'Save address'),
          h('button', { class: 'ghost', onclick: () => refresh(true) }, 'Read now')
        ),
        h(
          'div',
          { class: 'hint' },
          usingLocal
            ? `Reading ${latest.host || host}${latest.inverter && latest.inverter.serial ? ` · ${latest.inverter.serial}` : ''} over Modbus.`
            : host
              ? `Will try ${host} first, then the cloud.`
              : 'No address set yet: Helios scans this network, then falls back to the cloud.'
        )
      )
    );
  }

  function draw() {
    drawKeyPanel();
    drawLocalPanel();
    drawDataPanel();
  }

  host.replaceChildren(
    h(
      'div',
      { class: 'page-head' },
      h(
        'div',
        null,
        h('h1', { class: 'page-title' }, 'GivEnergy'),
        h(
          'div',
          { class: 'page-sub' },
          'Cloud readings for your inverter, battery, grid and EV charger — the same accounts and thresholds as HeliosControl'
        )
      ),
      h('div', { class: 'widget-actions' }, statusHint, refreshButton)
    ),
    localPanel,
    keyPanel,
    dataPanel
  );

  draw();
  refresh(false);
  /* A 254-address sweep takes seconds, so show what it is doing meanwhile. */
  const stopProgress = api.events.givenergyProgress((payload) => {
    if (disposed || !payload) return;
    statusHint.textContent = payload.message || '';
    if (payload.phase === 'found' || payload.phase === 'read') draw();
  });
  const timer = setInterval(() => {
    if (!document.hidden) refresh(false);
  }, AUTO_REFRESH_MS);

  void app;
  return () => {
    disposed = true;
    clearInterval(timer);
    if (typeof stopProgress === 'function') stopProgress();
  };
}
