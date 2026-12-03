/* GivEnergy: live solar, battery, grid and EV charger readings, plus
   control of the timed charge/export schedules, solar charging and the EV
   charger. Readings come from the local inverter first; control writes go
   through the GivEnergy cloud, the only transport that can change settings. */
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
  const controlPanel = h('div', { class: 'panel' });
  const SCHEDULES = [
    { id: 'timed-charge', label: 'Timed charge' },
    { id: 'timed-discharge', label: 'Timed discharge' },
    { id: 'timed-export', label: 'Timed export' },
  ];
  const scheduleDrafts = {};
  let draftSolar = null;
  let draftEv = { plugAndGo: null, powerLimit: '', sessionLimit: '' };
  let controlState = null;
  let controlLoading = false;
  let controlError = '';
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

  function scheduleLabel(presetId) {
    const schedule = SCHEDULES.find((entry) => entry.id === presetId);
    return schedule ? schedule.label : presetId;
  }

  function seedControlDrafts() {
    for (const schedule of SCHEDULES) {
      const preset = ((controlState && controlState.presets) || []).find((entry) => entry.presetId === schedule.id);
      scheduleDrafts[schedule.id] = {
        error: preset && preset.error ? preset.error : null,
        enabled: Boolean(preset && preset.enabled),
        slots: ((preset && Array.isArray(preset.slots) ? preset.slots : []) || []).map((slot) => ({
          start_time: slot.start_time || '',
          end_time: slot.end_time || '',
          percent_limit: slot.percent_limit === null || slot.percent_limit === undefined ? 100 : slot.percent_limit,
        })),
      };
    }
    const solar = controlState && controlState.solarCharging;
    draftSolar = solar && !solar.error ? Boolean(solar.enabled) : null;
    const ev = (controlState && controlState.ev) || {};
    draftEv = {
      plugAndGo: typeof ev.plugAndGo === 'boolean' ? ev.plugAndGo : null,
      powerLimit:
        ev.powerLimit && ev.powerLimit.value !== null && ev.powerLimit.value !== undefined
          ? String(ev.powerLimit.value)
          : '',
      sessionLimit:
        ev.sessionLimit && ev.sessionLimit.value !== null && ev.sessionLimit.value !== undefined
          ? String(ev.sessionLimit.value)
          : '',
    };
  }

  async function loadControl() {
    if (controlLoading) return;
    controlLoading = true;
    controlError = '';
    drawControlPanel('Reading the schedules and the charger from the cloud…');
    try {
      controlState = await api.givenergy.controlState();
      seedControlDrafts();
    } catch (error) {
      controlState = null;
      controlError = error.message;
    } finally {
      controlLoading = false;
      if (!disposed) drawControlPanel();
    }
  }

  async function saveSchedule(presetId) {
    const draft = scheduleDrafts[presetId];
    if (!draft) return;
    const confirmed = await confirmDialog(
      `Write the ${scheduleLabel(presetId).toLowerCase()} schedule to the inverter now? The inverter applies it immediately.`
    );
    if (!confirmed) return;
    try {
      const result = await api.givenergy.savePreset(presetId, { enabled: draft.enabled, slots: draft.slots });
      toast(`${scheduleLabel(presetId)} saved (${result.slots.length} slot${result.slots.length === 1 ? '' : 's'})`, 'ok');
      await loadControl();
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  async function setSolar(enabled) {
    try {
      await api.givenergy.setSolarCharging(enabled);
      toast(`Solar charging ${enabled ? 'on' : 'off'}`, 'ok');
      await loadControl();
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  async function evAction(command, data, question) {
    const confirmed = await confirmDialog(question);
    if (!confirmed) return;
    try {
      const result = await api.givenergy.evCommand(command, data);
      toast(result.message || 'Command accepted', 'ok');
      await loadControl();
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  function solarBlock() {
    return h(
      'label',
      { class: 'widget-actions' },
      h('span', { class: 'hint' }, 'Solar charging'),
      h('input', {
        type: 'checkbox',
        checked: draftSolar === true,
        disabled: draftSolar === null,
        onchange: () => {
          void setSolar(!(draftSolar === true));
        },
      }),
      h('span', { class: 'hint' }, draftSolar === null ? 'not read' : draftSolar ? 'on' : 'off')
    );
  }

  function scheduleBlock(schedule) {
    const draft = scheduleDrafts[schedule.id];
    if (!draft) return null;
    const slotRow = (slot, index) =>
      h(
        'div',
        { class: 'widget-actions', style: { 'margin-left': '0' } },
        h('input', {
          type: 'time',
          value: slot.start_time,
          style: { width: '110px' },
          onchange: (event) => {
            slot.start_time = event.target.value;
          },
        }),
        h('span', { class: 'hint' }, 'to'),
        h('input', {
          type: 'time',
          value: slot.end_time,
          style: { width: '110px' },
          onchange: (event) => {
            slot.end_time = event.target.value;
          },
        }),
        h('input', {
          type: 'number',
          min: 4,
          max: 100,
          step: 1,
          value: slot.percent_limit,
          style: { width: '76px' },
          onchange: (event) => {
            slot.percent_limit = Number(event.target.value);
          },
        }),
        h('span', { class: 'hint' }, '% battery'),
        h(
          'button',
          {
            class: 'ghost',
            onclick: () => {
              draft.slots.splice(index, 1);
              drawControlPanel();
            },
          },
          'Remove'
        )
      );

    return h(
      'div',
      { class: 'stack' },
      h(
        'div',
        { class: 'widget-actions' },
        h(
          'label',
          { class: 'hint' },
          h('input', {
            type: 'checkbox',
            checked: draft.enabled,
            onchange: (event) => {
              draft.enabled = event.target.checked;
            },
          }),
          ' enabled'
        ),
        h(
          'button',
          {
            class: 'ghost',
            disabled: draft.slots.length >= 10,
            onclick: () => {
              draft.slots.push({ start_time: '00:30', end_time: '04:30', percent_limit: 100 });
              drawControlPanel();
            },
          },
          'Add slot'
        ),
        h('button', { class: 'primary', onclick: () => saveSchedule(schedule.id) }, 'Save schedule')
      ),
      draft.error ? h('div', { class: 'hint' }, draft.error) : null,
      ...draft.slots.map(slotRow),
      draft.slots.length ? null : h('div', { class: 'hint' }, 'No slots — saving an empty schedule leaves it disabled.')
    );
  }

  function evBlock() {
    const ev = (controlState && controlState.ev) || {};
    if (ev.error) return h('div', { class: 'hint' }, `EV charger: ${ev.error}`);
    return h(
      'section',
      { class: 'stack' },
      h('h3', null, 'EV charger'),
      h(
        'div',
        { class: 'widget-actions' },
        h('span', { class: 'badge ok' }, ev.status || 'connected'),
        h(
          'button',
          { class: 'primary', onclick: () => evAction('start-charge', {}, 'Start charging the car now?') },
          'Start charge'
        ),
        h('button', { class: 'danger', onclick: () => evAction('stop-charge', {}, 'Stop charging the car now?') }, 'Stop charge')
      ),
      h(
        'label',
        { class: 'hint' },
        h('input', {
          type: 'checkbox',
          checked: draftEv.plugAndGo === true,
          disabled: draftEv.plugAndGo === null,
          onchange: (event) => {
            const next = event.target.checked;
            void evAction('set-plug-and-go', { enabled: next }, `Turn Plug & Go ${next ? 'on' : 'off'}?`);
          },
        }),
        ` Plug & Go${draftEv.plugAndGo === null ? ' (not read)' : draftEv.plugAndGo ? ' (on)' : ' (off)'}`
      ),
      h(
        'div',
        { class: 'widget-actions' },
        h('span', { class: 'hint' }, 'Power limit (A)'),
        h('input', {
          type: 'number',
          min: 6,
          max: 32,
          step: 1,
          value: draftEv.powerLimit,
          placeholder: ev.powerLimit ? `${ev.powerLimit.min}–${ev.powerLimit.max}` : '6–32',
          style: { width: '78px' },
          onchange: (event) => {
            draftEv.powerLimit = event.target.value;
          },
        }),
        h(
          'button',
          {
            class: 'ghost',
            disabled: !draftEv.powerLimit,
            onclick: () =>
              evAction(
                'adjust-charge-power-limit',
                { limit: Number(draftEv.powerLimit) },
                'Set the charger power limit now?'
              ),
          },
          'Apply'
        ),
        h('span', { class: 'hint' }, 'Session limit (kWh)'),
        h('input', {
          type: 'number',
          min: 0.1,
          max: 250,
          step: 0.1,
          value: draftEv.sessionLimit,
          placeholder: ev.sessionLimit ? `${ev.sessionLimit.min}–${ev.sessionLimit.max}` : '0.1–250',
          style: { width: '92px' },
          onchange: (event) => {
            draftEv.sessionLimit = event.target.value;
          },
        }),
        h(
          'button',
          {
            class: 'ghost',
            disabled: !draftEv.sessionLimit,
            onclick: () =>
              evAction(
                'set-session-energy-limit',
                { limit: Number(draftEv.sessionLimit) },
                'Set the session energy limit now?'
              ),
          },
          'Apply'
        )
      ),
      ev.powerError || ev.sessionError || ev.plugError
        ? h('div', { class: 'hint' }, ev.powerError || ev.sessionError || ev.plugError)
        : null
    );
  }

  function drawControlPanel(message) {
    clear(controlPanel);
    const configured = Boolean(keyState && keyState.configured);
    const head = h(
      'div',
      { class: 'panel-head' },
      h('h2', null, 'Control'),
      h('span', { class: 'badge warn' }, 'cloud only')
    );
    const body = h(
      'div',
      { class: 'panel-body stack' },
      h(
        'div',
        { class: 'hint' },
        message ||
          'Writes go through api.givenergy.cloud; the readings above stay on the local inverter. Load the current settings before editing them.'
      )
    );
    const load = h('button', { class: 'ghost', onclick: () => loadControl() }, controlState ? 'Reload from the cloud' : 'Load current settings');

    if (!configured) {
      body.append(
        h(
          'div',
          { class: 'hint' },
          'Control needs the GivEnergy token: paste it in the cloud account panel and press Save key. The local inverter stays read-only.'
        ),
        load
      );
      controlPanel.append(head, body);
      return;
    }

    if (!controlState) {
      body.append(load);
      if (controlError) body.append(h('div', { class: 'widget-error' }, controlError));
      controlPanel.append(head, body);
      return;
    }

    body.append(
      h('div', { class: 'hint' }, `Read ${timeAgo(controlState.fetchedAt)}${controlState.cached ? ' (cached)' : ''}`),
      solarBlock(),
      ...SCHEDULES.map((schedule) =>
        h('section', { class: 'stack' }, h('h3', null, schedule.label), scheduleBlock(schedule))
      ),
      evBlock(),
      load
    );
    controlPanel.append(head, body);
  }

  function draw() {
    drawKeyPanel();
    drawLocalPanel();
    drawDataPanel();
    drawControlPanel();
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
          'Live readings for your inverter, battery, grid and EV charger, plus control of the charge and export schedules, solar charging and the EV charger'
        )
      ),
      h('div', { class: 'widget-actions' }, statusHint, refreshButton)
    ),
    localPanel,
    keyPanel,
    dataPanel,
    controlPanel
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
