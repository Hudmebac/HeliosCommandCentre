/* GivEnergy: live solar, battery, grid and EV charger readings, plus
   control of the timed charge/export schedules, solar charging and the EV
   charger. Readings come from the local inverter first; control writes go
   through the GivEnergy cloud, the only transport that can change settings. */
import { h, clear, timeAgo } from '../util.js';
import { App } from '../state.js';
import { api } from '../api.js';
import { toast, field, confirmDialog } from '../ui.js';

const AUTO_REFRESH_MS = 60000;
/** Octopus region letters, as the supplier publishes them. */
const SUPPLIER_REGIONS = [
  ['A', 'Eastern England'],
  ['B', 'East Midlands'],
  ['C', 'London'],
  ['D', 'Merseyside and North Wales'],
  ['E', 'West Midlands'],
  ['F', 'North Eastern England'],
  ['G', 'North Western England'],
  ['H', 'Southern England'],
  ['J', 'South Eastern England'],
  ['K', 'South Western England'],
  ['L', 'Northern Scotland'],
  ['M', 'Southern Scotland'],
  ['N', 'South Wales'],
  ['P', 'Yorkshire'],
];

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
  /* A view opens at its top: the local panel is the first thing shown. */
  const scroller = document.querySelector('main.main');
  if (scroller) scroller.scrollTop = 0;
  let latest = App.givenergy || null;
  let keyState = App.givenergyKey || null;
  let loading = false;
  let localControlValues = null;
  let localControlBusy = false;
  let localControlError = '';
  let localChargeDraft = { start: '', end: '', enabled: false, targetSoc: '' };
  let publishInfo = null;
  const blankSlot = () => ({ name: '', from: '', to: '', pencePerKwh: '', kwh: '' });
  const blankSupplier = () => ({
    id: 'octopus',
    name: 'Octopus Energy',
    region: 'H',
    importCode: '',
    exportCode: '',
    importName: '',
    exportName: '',
  });
  /* The supplier and the chosen tariffs are sourced: a saved value is kept,
     and a missing one falls back to Octopus in Southern England. */
  const savedSupplier = (raw) => {
    const saved = raw && typeof raw === 'object' ? raw : {};
    const base = blankSupplier();
    return {
      id: String(saved.id || base.id),
      name: String(saved.name || base.name),
      region: String(saved.region || base.region).toUpperCase(),
      importCode: String(saved.importCode || ''),
      exportCode: String(saved.exportCode || ''),
      importName: String(saved.importName || ''),
      exportName: String(saved.exportName || ''),
    };
  };
  const tariffDefaults = () => ({
    supplier: blankSupplier(),
    standingPencePerDay: '',
    from: '',
    to: '',
    import: [blankSlot()],
    export: [blankSlot()],
  });

  /** The saved tariff, with the older single-rate shape turned into slots. */
  function savedTariff(raw) {
    const saved = raw && typeof raw === 'object' ? raw : {};
    const fallback = tariffDefaults();
    const slots = (list) =>
      Array.isArray(list) && list.length ? list.map((slot) => Object.assign(blankSlot(), slot)) : null;
    if (Array.isArray(saved.import) || Array.isArray(saved.export)) {
      return {
        supplier: savedSupplier(saved.supplier),
        standingPencePerDay: saved.standingPencePerDay === undefined ? '' : saved.standingPencePerDay,
        from: saved.from || '',
        to: saved.to || '',
        import: slots(saved.import) || fallback.import,
        export: slots(saved.export) || fallback.export,
      };
    }
    const cheap = saved.cheapPencePerKwh === undefined ? '' : saved.cheapPencePerKwh;
    const standard = saved.standardPencePerKwh === undefined ? '' : saved.standardPencePerKwh;
    const start = saved.cheapStart || '';
    const end = saved.cheapEnd || '';
    const imports = [];
    if (cheap !== '' && start && end && start !== end) {
      imports.push({ from: start, to: end, pencePerKwh: cheap, kwh: saved.cheapKwh || '' });
      imports.push({ from: end, to: start, pencePerKwh: standard, kwh: '' });
    } else {
      imports.push({ from: '', to: '', pencePerKwh: standard, kwh: saved.importKwh || '' });
    }
    return {
      supplier: savedSupplier(saved.supplier),
      standingPencePerDay: saved.standingPencePerDay === undefined ? '' : saved.standingPencePerDay,
      from: saved.from || '',
      to: saved.to || '',
      import: imports,
      export: [
        {
          from: '',
          to: '',
          pencePerKwh: saved.exportPencePerKwh === undefined ? '' : saved.exportPencePerKwh,
          kwh: saved.exportKwh || '',
        },
      ],
    };
  }

  let tariff = savedTariff(App.state.ui && App.state.ui.givenergyTariff);
  /* The period opens on today: the inverter already holds today's usage. */
  const dayStamp = (date) => date.toISOString().slice(0, 10);
  if (!tariff.from) tariff.from = dayStamp(new Date());
  if (!tariff.to) tariff.to = dayStamp(new Date());
  let tariffResult = null;
  let supplierChoices = null;
  let supplierBusy = false;
  let supplierError = '';
  let suppliers = null;
  let suppliersTried = false;
  let supplierListFor = '';
  /* Set when the day was priced from the LAN total instead of the flows. */
  let estimateUsed = false;
  let evPowerDraft = '';
  let evSessionDraft = '';

  const isAllDay = (slot) =>
    (!slot.from && !slot.to) || (Boolean(slot.from) && slot.from === slot.to);

  function addSlot(kind) {
    if (tariff[kind].length >= 8) return;
    tariff[kind].push(blankSlot());
    draw();
  }

  function removeSlot(kind, index) {
    tariff[kind].splice(index, 1);
    if (!tariff[kind].length) tariff[kind].push(blankSlot());
    draw();
  }

  let localBatteryDraft = { reserve: '', cutoff: '' };
  let disposed = false;
  let opened = false;

  const statusHint = h('span', { class: 'hint' }, '');
  const keyPanel = h('div', { class: 'panel' });
  const localPanel = h('div', { class: 'panel' });
  const dataPanel = h('div', { class: 'panel' });
  const controlPanel = h('div', { class: 'panel' });
  const evPanel = h('div', { class: 'panel' });
  const tariffHost = h('div', { class: 'stack' });
  const tabBar = h('div', { class: 'tabs' });
  const tabWraps = {};
  const TABS = ['energy', 'local', 'control', 'ev', 'tariff', 'cloud'];
  const TAB_LABELS = {
    energy: 'Energy',
    local: 'Local',
    control: 'Schedule',
    ev: 'EV charger',
    tariff: 'Tariff',
    cloud: 'Cloud account',
  };
  const savedTab = App.state.ui && App.state.ui.givenergyTab;
  /* The readings had their own Live tab before this one: keep the choice. */
  let activeTab = TABS.includes(savedTab) ? savedTab : 'energy';
  const SCHEDULES = [
    { id: 'timed-charge', label: 'Timed charge' },
    { id: 'timed-discharge', label: 'Timed discharge' },
    { id: 'timed-export', label: 'Timed export' },
  ];
  const scheduleDrafts = {};
  const batteryDrafts = {};
  /* Each control section loads on demand: all three at once costs eleven
     cloud requests against the same rate limit. */
  const controlSections = { schedules: null, battery: null, ev: null };
  const controlErrors = { schedules: '', battery: '', ev: '' };
  const controlBusy = { schedules: false, battery: false, ev: false };
  let draftSolar = null;
  let draftEv = { plugAndGo: null, powerLimit: '', sessionLimit: '' };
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

    const energy = (value) =>
      value === null || value === undefined || value === '' ? '—' : `${value} kWh`;
    const tiles = (...entries) =>
      h(
        'div',
        { class: 'stats' },
        ...entries.map(([label, value, note]) =>
          h(
            'div',
            { class: 'stat' },
            h('span', { class: 'stat-label' }, label),
            h('span', { class: 'stat-value' }, value),
            h('span', { class: 'stat-note' }, note)
          )
        )
      );
    const totals = h(
      'div',
      { class: 'grid-2', style: { 'margin-top': '14px' } },
      h(
        'div',
        { class: 'panel' },
        h(
          'div',
          { class: 'panel-head' },
          h('h2', null, 'Today'),
          h('span', { class: 'hint' }, 'since midnight')
        ),
        h(
          'div',
          { class: 'panel-body' },
          tiles(
            ['Solar', energy(today.solar), 'generated'],
            ['Consumption', energy(today.consumption), 'used'],
            ['Grid import', energy(today.gridImport), 'bought'],
            ['Grid export', energy(today.gridExport), 'sold']
          )
        )
      ),
      h(
        'div',
        { class: 'panel' },
        h(
          'div',
          { class: 'panel-head' },
          h('h2', null, 'System'),
          h('span', { class: 'hint' }, reading.apiTime ? `reported ${reading.apiTime}` : 'read-only')
        ),
        h(
          'div',
          { class: 'panel-body' },
          tiles(
            ['Inverter', reading.inverter.serial || '—', reading.source === 'local modbus' ? 'modbus' : 'cloud'],
            ['Battery charge', energy(today.batteryCharge), 'today'],
            ['Battery discharge', energy(today.batteryDischarge), 'today'],
            ['AC charge', energy(today.acCharge === undefined ? today.evCharge : today.acCharge), 'today']
          )
        )
      )
    );

    const alerts = (reading.alerts || []).map((alert) =>
      h(
        'div',
        {
          class: 'widget-actions',
          style: {
            'align-items': 'center',
            gap: '10px',
            padding: '10px 12px',
            border: '1px solid var(--border)',
            'border-left': `3px solid ${alert.severity === 'critical' ? '#ef4444' : '#f59e0b'}`,
            'border-radius': 'calc(var(--radius) - 2px)',
            background: 'color-mix(in srgb, var(--panel-alt) 45%, transparent)',
          },
        },
        h('span', { class: `badge ${alert.severity === 'critical' ? 'offline' : 'warn'}` }, alert.severity),
        h('span', { class: 'hint', style: { 'font-size': '12px' } }, alert.message)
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

  function localRecord() {
    return (App.state.ui && App.state.ui.givenergyLocalControl) || null;
  }

  function seedLocalDrafts(values) {
    const control = values && values.control;
    if (!control) return;
    localChargeDraft = {
      start: (control.chargeSlot1 && control.chargeSlot1.start) || '',
      end: (control.chargeSlot1 && control.chargeSlot1.end) || '',
      enabled: Boolean(control.enableCharge),
      targetSoc:
        control.chargeTargetSoc === null || control.chargeTargetSoc === undefined
          ? ''
          : String(control.chargeTargetSoc),
    };
    localBatteryDraft = {
      reserve:
        control.batteryReserve === null || control.batteryReserve === undefined ? '' : String(control.batteryReserve),
      cutoff:
        control.batteryCutoff === null || control.batteryCutoff === undefined ? '' : String(control.batteryCutoff),
    };
  }

  async function readLocalControl(announce) {
    if (localControlBusy) return;
    localControlBusy = true;
    localControlError = '';
    drawLocalPanel();
    try {
      localControlValues = await api.givenergy.localState();
      publishInfo = await api.givenergy.publishCost().catch(() => publishInfo);
      seedLocalDrafts(localControlValues);
      /* The read is free and judges nothing: slot 1 may have been changed in
         the portal since 23:00 → 06:00, and "Verify" is what compares. */
      const slot = localControlValues.control.chargeSlot1;
      if (announce) {
        toast(`Registers read: slot 1 reads ${slot.start || '?'} → ${slot.end || '?'}`, 'ok');
      }
    } catch (error) {
      localControlValues = null;
      localControlError = error.message;
      if (announce) toast(error.message, 'error');
    } finally {
      localControlBusy = false;
      if (!disposed) drawLocalPanel();
    }
  }

  async function confirmLocalControl() {
    const control = localControlValues && localControlValues.control;
    const slot = control && control.chargeSlot1;
    if (!slot) {
      toast('Read the registers first', 'error');
      return;
    }
    const confirmed = await confirmDialog(
      `Confirm that the portal’s own Timed Charge reads slot 1 ${slot.start || '?'} → ${slot.end || '?'}, the same values shown here? This records the verification without spending a call.`
    );
    if (!confirmed) return;
    try {
      const verified = await api.givenergy.localConfirm();
      localControlValues = verified;
      toast(`Verified by hand: slot 1 reads ${slot.start} → ${slot.end}`, 'ok');
      await refresh(false);
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      if (!disposed) drawLocalPanel();
    }
  }

  async function toggleLocalControl(enabled) {
    const record = localRecord();
    if (enabled) {
      const confirmed = await confirmDialog(
        `Enable local writes? Check these against the portal first — slot 1 ${localChargeDraft.start || '?'} → ${localChargeDraft.end || '?'}, reserve ${localBatteryDraft.reserve || '?'}%, cutoff ${localBatteryDraft.cutoff || '?'}%.${record && record.verified ? '' : ' Read the registers and confirm them first; none of this needs an API call.'}`
      );
      if (!confirmed) return;
    }
    try {
      await api.givenergy.localEnable(enabled);
      toast(enabled ? 'Local control enabled' : 'Local control disabled', 'ok');
      await refresh(false);
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  async function saveLocalCharge() {
    const confirmed = await confirmDialog(
      `Write slot 1 to the inverter over the LAN: ${localChargeDraft.start || '?'} → ${localChargeDraft.end || '?'}, ${localChargeDraft.enabled ? 'enabled' : 'disabled'}, target ${localChargeDraft.targetSoc || '?'}%?`
    );
    if (!confirmed) return;
    try {
      const result = await api.givenergy.localSaveCharge({
        start: localChargeDraft.start,
        end: localChargeDraft.end,
        enabled: localChargeDraft.enabled === true,
        targetSoc: localChargeDraft.targetSoc,
      });
      toast(`Slot 1 written and read back (${result.written} registers)`, 'ok');
      await readLocalControl(false);
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  async function saveLocalBattery() {
    const confirmed = await confirmDialog(
      `Write the battery options over the LAN: reserve ${localBatteryDraft.reserve || '?'}%, cutoff ${localBatteryDraft.cutoff || '?'}%?`
    );
    if (!confirmed) return;
    try {
      const result = await api.givenergy.localSaveBattery({
        reserve: localBatteryDraft.reserve,
        cutoff: localBatteryDraft.cutoff,
      });
      toast(`Battery options written and read back (${result.written.length})`, 'ok');
      await readLocalControl(false);
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  async function publishToPortal() {
    let info = { calls: 4, blocked: false, resetsAt: '' };
    try {
      info = await api.givenergy.publishCost();
    } catch {
      /* Keep the confirmation honest even if the count cannot be read. */
    }
    if (info.blocked) {
      toast(
        `The token’s allowance is spent until ${info.resetsAt || 'midnight UK time'}, so nothing was sent. Write slot 1 over the LAN instead.`,
        'error'
      );
      return;
    }
    const confirmed = await confirmDialog(
      `Publish to the GivEnergy portal: slot 1 ${localChargeDraft.start || '?'} → ${localChargeDraft.end || '?'} (${localChargeDraft.enabled ? 'enabled' : 'disabled'}, target ${localChargeDraft.targetSoc || '?'}%), reserve ${localBatteryDraft.reserve || '?'}%, cutoff ${localBatteryDraft.cutoff || '?'}%? This writes through the cloud and spends ${info.calls} of the token’s 48 calls a day.`
    );
    if (!confirmed) return;
    try {
      const result = await api.givenergy.publishSettings({
        start: localChargeDraft.start,
        end: localChargeDraft.end,
        enabled: localChargeDraft.enabled === true,
        targetSoc: localChargeDraft.targetSoc,
        reserve: localBatteryDraft.reserve,
        cutoff: localBatteryDraft.cutoff,
      });
      toast(`Published to the portal: ${result.written.join(', ')}`, 'ok');
      publishInfo = null;
      await refresh(false);
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  /** Publishing is the cloud path: it is deliberately apart from the local
      editor, because it spends the token's calls and the LAN write does not. */
  function publishBlock() {
    if (!localControlValues) return null;
    const info = publishInfo || { calls: 4, blocked: false, resetsAt: '' };
    const openPortal = () => {
      const button = document.querySelector('[data-nav="givportal"]');
      if (button) button.click();
    };
    return h(
      'section',
      { class: 'stack', style: { 'border-top': '1px solid rgba(148,163,184,0.18)', 'padding-top': '12px' } },
      h('h3', null, 'Publish to the GivEnergy portal (API token)'),
      h(
        'div',
        { class: 'hint' },
        info.blocked
          ? `The token’s 48-call allowance is spent until ${info.resetsAt || 'midnight UK time'}: nothing can be published until then. Write slot 1 over the LAN instead, or change it in the GivEnergy portal panel.`
          : `Separate from the LAN write above: this sends slot 1, the reserve and the cutoff through api.givenergy.cloud, as the portal’s own pages do — one account lookup for all three writes, ${info.calls} of the token’s 48 calls a day.`
      ),
      h(
        'div',
        { class: 'widget-actions' },
        h(
          'button',
          { class: info.blocked ? 'ghost' : 'primary', onclick: () => publishToPortal() },
          info.blocked ? 'Publish when the allowance resets' : 'Publish to the portal'
        ),
        h('button', { class: 'ghost', onclick: openPortal }, 'Open the GivEnergy portal panel')
      )
    );
  }

  function localControlBlock() {
    const record = localRecord();
    const enabled = Boolean(record && record.verified && record.enabled);
    const verified = Boolean(record && record.verified);
    const badge = enabled ? { cls: 'ok', text: 'enabled' } : verified ? { cls: 'warn', text: 'confirmed, not enabled' } : { cls: 'warn', text: 'not confirmed' };
    const values = localControlValues;
    const control = values && values.control;
    const rows = [];
    if (control) {
      const slot1 = control.chargeSlot1;
      const line = (label, value, extra) => h('div', { class: 'kv' }, h('span', null, label), h('span', { class: 'mono' }, value), extra || null);
      /* Every register is named with the register it came from and whether
         its own enable flag is on, so a stored-but-disabled slot cannot
         look like an active one. */
      const state = (on) => h('span', { class: `badge ${on ? 'ok' : 'warn'}` }, on ? 'enabled' : 'disabled');
      rows.push(line('Timed charge slot 1 · HR 94/95', `${slot1.start || '?'} → ${slot1.end || '?'}`, state(control.enableCharge)));
      rows.push(line('Timed charge slot 2 · HR 31/32', `${control.chargeSlot2.start || '?'} → ${control.chargeSlot2.end || '?'}`, h('span', { class: 'hint' }, 'read-only')));
      rows.push(line('Timed export slot 1 · HR 56/57', `${control.dischargeSlot1.start || '?'} → ${control.dischargeSlot1.end || '?'}`, state(control.enableDischarge)));
      rows.push(line('Timed export slot 2 · HR 44/45', `${control.dischargeSlot2.start || '?'} → ${control.dischargeSlot2.end || '?'}`, h('span', { class: 'hint' }, 'read-only')));
      rows.push(line('Battery reserve / cutoff · HR 110/114', `${control.batteryReserve === null ? '?' : control.batteryReserve}% / ${control.batteryCutoff === null ? '?' : control.batteryCutoff}%`));
      rows.push(line('Charge target / capacity · HR 116/55', `${control.chargeTargetSoc === null ? '?' : control.chargeTargetSoc}% / ${control.batteryCapacityAh === null ? '?' : control.batteryCapacityAh} Ah`));
      rows.push(line('Charge / discharge rate · HR 111/112', `${control.chargeRate === null ? '?' : control.chargeRate} / ${control.dischargeRate === null ? '?' : control.dischargeRate}`));
    }
    const editors = enabled
      ? [
          h('h3', null, 'Timed charge (slot 1)'),
          h(
            'div',
            { class: 'widget-actions' },
            h('input', { type: 'time', value: localChargeDraft.start, style: { width: '110px' }, onchange: (event) => { localChargeDraft.start = event.target.value; } }),
            h('span', { class: 'hint' }, 'to'),
            h('input', { type: 'time', value: localChargeDraft.end, style: { width: '110px' }, onchange: (event) => { localChargeDraft.end = event.target.value; } }),
            h('label', { class: 'hint' }, h('input', { type: 'checkbox', checked: localChargeDraft.enabled === true, onchange: (event) => { localChargeDraft.enabled = event.target.checked; } }), ' enabled'),
            h('input', { type: 'number', min: 4, max: 100, step: 1, value: localChargeDraft.targetSoc, placeholder: 'target %', style: { width: '92px' }, onchange: (event) => { localChargeDraft.targetSoc = event.target.value; } }),
            h('button', { class: 'primary', onclick: () => saveLocalCharge() }, 'Write slot 1 over the LAN (no token)')
          ),
          h('h3', null, 'Battery options'),
          h(
            'div',
            { class: 'widget-actions' },
            h('span', { class: 'hint' }, 'Reserve %'),
            h('input', { type: 'number', min: 4, max: 100, step: 1, value: localBatteryDraft.reserve, style: { width: '86px' }, onchange: (event) => { localBatteryDraft.reserve = event.target.value; } }),
            h('span', { class: 'hint' }, 'Cutoff %'),
            h('input', { type: 'number', min: 4, max: 100, step: 1, value: localBatteryDraft.cutoff, style: { width: '86px' }, onchange: (event) => { localBatteryDraft.cutoff = event.target.value; } }),
            h('button', { class: 'primary', onclick: () => saveLocalBattery() }, 'Save reserve and cutoff')
          ),
        ]
      : [];
    const publish = [];
    return h(
      'section',
      { class: 'stack', style: { 'border-top': '1px solid rgba(148,163,184,0.18)', 'padding-top': '12px' } },
      h(
        'div',
        { class: 'widget-actions' },
        h('h3', null, 'Local control'),
        h('span', { class: `badge ${badge.cls}` }, badge.text)
      ),
      h(
        'div',
        { class: 'hint' },
                  'Writes go to the dongle holding registers over the LAN, so they cost none of the token’s 48 calls a day. Nothing is written until you read the registers, check slot 1 against the portal, and confirm it here — the confirmation itself uses no API call.'
      ),
      h(
        'div',
        { class: 'widget-actions' },
        h('button', { class: 'ghost', onclick: () => readLocalControl(true) }, localControlBusy ? 'Reading…' : 'Read registers'),
        h('button', { class: 'ghost', onclick: () => confirmLocalControl() }, 'I checked it in the portal'),
        h('button', { class: enabled ? 'danger' : 'primary', onclick: () => toggleLocalControl(!enabled) }, enabled ? 'Disable local control' : 'Enable local control')
      ),
      localControlError ? h('div', { class: 'widget-error' }, localControlError) : null,
      ...rows,
      ...editors,
      ...publish
    );
  }

  function useTodayReadings() {
    const today = (latest && latest.today) || {};
    const day = new Date().toISOString().slice(0, 10);
    tariff.from = day;
    tariff.to = day;
    const importSlot = tariff.import.find((slot) => isAllDay(slot));
    const exportSlot = tariff.export.find((slot) => isAllDay(slot));
    const known = today.gridImport !== undefined || today.gridExport !== undefined;
    if (!known) {
      toast('The inverter has no today readings yet; refresh it, or use the half-hourly flows.', 'error');
    } else if (!importSlot) {
      toast('Today’s readings need an all-day import slot (00:00 → 00:00); the half-hourly flows split a period across slots.', 'error');
    } else {
      if (today.gridImport !== undefined && today.gridImport !== null) importSlot.kwh = String(today.gridImport);
      if (today.gridExport !== undefined && today.gridExport !== null && exportSlot) {
        exportSlot.kwh = String(today.gridExport);
      }
      toast('Today’s readings are in the all-day slot; press Calculate cost.', 'ok');
    }
    draw();
  }

  /** The supplier's tariff list, read from its open API: no key, no call. */
  async function findSupplierTariffs() {
    if (supplierBusy) return;
    supplierBusy = true;
    supplierError = '';
    try {
      supplierChoices = await api.givenergy.supplierTariffs({
        supplier: tariff.supplier.id,
        region: tariff.supplier.region,
      });
      toast(`The supplier published ${supplierChoices.tariffs.length} tariffs.`, 'ok');
    } catch (error) {
      supplierChoices = null;
      supplierError = error.message;
      toast(error.message, 'error');
    } finally {
      supplierBusy = false;
      if (!disposed) draw();
    }
  }

  /** The supplier publishes the windows and prices: the rates fill the slots
      and stay the user's to edit, and Save tariff stores them. */
  async function readSupplierRates() {
    if (supplierBusy) return;
    if (!tariff.supplier.importCode) {
      toast('Pick the import tariff first.', 'error');
      return;
    }
    supplierBusy = true;
    supplierError = '';
    const filled = (slots) =>
      slots.map((slot) => ({
        name: '',
        from: slot.from,
        to: slot.to,
        pencePerKwh: slot.pencePerKwh,
        kwh: '',
      }));
    try {
      const incoming = await api.givenergy.supplierRates({
        supplier: tariff.supplier.id,
        region: tariff.supplier.region,
        code: tariff.supplier.importCode,
      });
      tariff.import = filled(incoming.slots);
      if (incoming.standingPencePerDay !== undefined && incoming.standingPencePerDay !== null) {
        tariff.standingPencePerDay = String(incoming.standingPencePerDay);
      }
      if (tariff.supplier.exportCode) {
        const outgoing = await api.givenergy.supplierRates({
          supplier: tariff.supplier.id,
          region: tariff.supplier.region,
          code: tariff.supplier.exportCode,
        });
        tariff.export = filled(outgoing.slots);
      }
      tariffResult = null;
      toast(
        `${incoming.code} filled ${tariff.import.length} import slot${tariff.import.length === 1 ? '' : 's'}. Edit the rates, then Save tariff.`,
        'ok'
      );
    } catch (error) {
      supplierError = error.message;
      toast(error.message, 'error');
    } finally {
      supplierBusy = false;
      if (!disposed) draw();
    }
  }

  /** The quick period selectors: weeks run from Sunday, as the label says. */
  function choosePeriod(id) {
    const day = 24 * 60 * 60 * 1000;
    const iso = (date) => date.toISOString().slice(0, 10);
    if (id === 'custom') {
      tariff.from = '';
      tariff.to = '';
      draw();
      return;
    }
    const now = new Date();
    let from = now;
    let to = now;
    if (id === 'yesterday') {
      from = new Date(now.getTime() - day);
      to = from;
    } else if (id === 'week' || id === 'last-week') {
      const sunday = now.getTime() - now.getUTCDay() * day;
      from = new Date(sunday - (id === 'last-week' ? 7 * day : 0));
      to = id === 'last-week' ? new Date(from.getTime() + 6 * day) : now;
    }
    tariff.from = iso(from);
    tariff.to = iso(to);
    draw();
  }

  function periodHint() {
    const day = 24 * 60 * 60 * 1000;
    const from = tariff.from ? new Date(`${tariff.from}T00:00:00Z`) : null;
    const to = tariff.to ? new Date(`${tariff.to}T00:00:00Z`) : null;
    const valid = from && to && Number.isFinite(from.getTime()) && Number.isFinite(to.getTime());
    if (!valid) return 'pick a range';
    if (to < from) return 'the period ends before it starts';
    const days = Math.round((to - from) / day) + 1;
    return `${days} day${days === 1 ? '' : 's'}`;
  }

  /** The cloud allowance, when it is spent: today's usage comes free from
      the LAN inverter instead. */
  function allowanceSpent() {
    const saved = App.state.ui && App.state.ui.givenergyAllowance;
    const until = saved ? Number(saved.until) : 0;
    return Number.isFinite(until) && until > Date.now() ? { until } : null;
  }

  const allowanceClock = (detail) =>
    new Date(detail.until).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

  /** Today's local readings fill an all-day slot for free: the LAN inverter
      holds the same totals the half-hourly read would price. */
  function fillFromLocal() {
    if (!latest || !latest.ok || latest.source !== 'local modbus') return false;
    const day = new Date().toISOString().slice(0, 10);
    if (tariff.from !== day || tariff.to !== day) return false;
    const today = latest.today || {};
    const importSlot = tariff.import.find((slot) => isAllDay(slot));
    if (!importSlot || today.gridImport === undefined || today.gridImport === null) return false;
    importSlot.kwh = String(today.gridImport);
    const exportSlot = tariff.export.find((slot) => isAllDay(slot));
    if (exportSlot && today.gridExport !== undefined && today.gridExport !== null) {
      exportSlot.kwh = String(today.gridExport);
    }
    return true;
  }

  const minutesOf = (clock) => {
    const found = String(clock || '').match(/^(\d{1,2}):(\d{2})$/);
    if (!found) return null;
    return Number(found[1]) * 60 + Number(found[2]);
  };

  /** The LAN inverter holds today's totals, not the split: price the day by
      sharing the total over the slots in proportion to their hours. This is
      an estimate, and it says so; the half-hourly read makes it exact. */
  function estimateFromLocal() {
    if (!latest || !latest.ok) return false;
    const day = new Date().toISOString().slice(0, 10);
    if (tariff.from !== day || tariff.to !== day) return false;
    const today = latest.today || {};
    const spread = (slots, total) => {
      const spans = slots.map((slot) => {
        const from = slot.from ? minutesOf(slot.from) : 0;
        const to = slot.to ? minutesOf(slot.to) : 0;
        if (from === null || to === null) return null;
        return from === to ? 1440 : (to - from + 1440) % 1440;
      });
      if (spans.some((span) => !span)) return false;
      const whole = spans.reduce((sum, span) => sum + span, 0);
      if (!whole) return false;
      slots.forEach((slot, index) => {
        slot.kwh = String(((Number(total) * spans[index]) / whole).toFixed(2));
      });
      return true;
    };
    const imported = today.gridImport;
    if (imported === undefined || imported === null) return false;
    if (!spread(tariff.import, imported)) return false;
    const exported = today.gridExport;
    if (exported !== undefined && exported !== null) spread(tariff.export, exported);
    return true;
  }

  async function estimateDay() {
    if (!estimateFromLocal()) {
      toast('The inverter has no today totals to estimate from.', 'error');
      return;
    }
    estimateUsed = true;
    await calculateTariff();
  }

  async function calculateTariff() {
    const unread = () => tariff.import.some(
      (slot) => slot.kwh === undefined || slot.kwh === null || String(slot.kwh).trim() === ''
    );
    if (unread()) {
      /* Local first: the LAN totals cost no call, and the cloud allowance is
         often spent by the evening. */
      if (fillFromLocal()) {
        toast('Today’s usage came from the local inverter: no call spent.', 'ok');
      } else if (!latest || !latest.ok) {
        await refresh(false);
        if (fillFromLocal()) {
          toast('Today’s usage came from the local inverter: no call spent.', 'ok');
        }
      }
      if (unread()) {
        const spent = allowanceSpent();
        if (spent) {
          /* A spent allowance cannot succeed, so the read is not attempted:
             today is estimated from the LAN totals instead. */
          if (!estimateFromLocal()) {
            toast(
              `The cloud allowance is spent until ${allowanceClock(spent)}, and the inverter has no today totals yet. Try again after ${allowanceClock(spent)}.`,
              'error'
            );
            return;
          }
          estimateUsed = true;
          toast(
            'Estimated from the LAN totals, split by each slot’s hours. The half-hourly read makes it exact after the allowance resets.',
            'ok'
          );
        } else {
          await useFlows();
          return;
        }
      }
    }
    try {
      tariffResult = await api.givenergy.tariff(tariff);
      toast(
        `Cost for ${tariffResult.days} day${tariffResult.days === 1 ? '' : 's'}: £${tariffResult.totalPounds.toFixed(2)}`,
        'ok'
      );
    } catch (error) {
      tariffResult = null;
      toast(error.message, 'error');
    } finally {
      if (!disposed) draw();
    }
  }

  /** Real half-hourly flows fill the usage of each slot; a refused read
      leaves the slots exactly as they were. */
  async function useFlows() {
    const spent = allowanceSpent();
    if (spent) {
      toast(
        `The cloud allowance is spent until ${allowanceClock(spent)}: the half-hourly read is not attempted. Today’s readings from the local inverter are free.`,
        'error'
      );
      return;
    }
    try {
      estimateUsed = false;
      const usage = await api.givenergy.flows({
        from: tariff.from,
        to: tariff.to,
        import: tariff.import,
        export: tariff.export,
      });
      usage.importKwh.forEach((kwh, index) => {
        if (tariff.import[index]) tariff.import[index].kwh = String(kwh);
      });
      if (Array.isArray(usage.exportKwh)) {
        usage.exportKwh.forEach((kwh, index) => {
          if (tariff.export[index]) tariff.export[index].kwh = String(kwh);
        });
      }
      const uncovered =
        usage.uncoveredKwh > 0 ? ` ${usage.uncoveredKwh} kWh fell outside every import slot.` : '';
      toast(
        `${usage.points} half-hourly points: ${usage.importedKwh} kWh in, ${usage.exportedKwh} kWh out.${uncovered}`,
        uncovered ? 'error' : 'ok'
      );
      await calculateTariff();
    } catch (error) {
      const local =
        /allowance|429|rate-limited/i.test(error.message) && latest && latest.ok
          ? ' Today’s readings come from the local inverter above, free.'
          : '';
      toast(`${error.message} The slots you entered are unchanged.${local}`, 'error');
    }
  }

  async function saveTariff() {
    try {
      const ui = await api.ui.update({ givenergyTariff: tariff });
      App.state.ui = ui;
      toast('Tariff saved', 'ok');
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  /** Import and export tariffs are slots: a time, a rate and the usage in it.
      The usage comes from the slots, the half-hourly flows or the today
      readings; nothing here sends a request until the flows button is used. */
  function tariffPanel() {
    const today = (latest && latest.today) || {};
    /* The supplier list is local: it names the feeds Helios can read. */
    if (!suppliersTried) {
      suppliersTried = true;
      api.givenergy
        .suppliers()
        .then((found) => {
          suppliers = found.suppliers || [];
        })
        .catch(() => {
          suppliers = [];
        })
        .finally(() => {
          if (!disposed) draw();
        });
    }
    /* The saved supplier's tariffs are read once the panel opens, so the
       choices are there without pressing anything. */
    if (!supplierChoices && supplierListFor !== tariff.supplier.id) {
      supplierListFor = tariff.supplier.id;
      setTimeout(() => findSupplierTariffs(), 0);
    }
    const presets = [
      ['today', 'Today'],
      ['yesterday', 'Yesterday'],
      ['week', 'This week'],
      ['last-week', 'Last week'],
      ['custom', 'Custom'],
    ];
    const row = (label, value) =>
      h('div', { class: 'kv' }, h('span', null, label), h('span', { class: 'mono' }, value));
    const stat = (label, value, note) =>
      h(
        'div',
        { class: 'stat' },
        h('span', { class: 'stat-label' }, label),
        h('span', { class: 'stat-value' }, value),
        h('span', { class: 'stat-note' }, note)
      );
    const field = (label, control) =>
      h(
        'label',
        { class: 'field', style: { display: 'grid', gap: '4px', minWidth: '0' } },
        h('span', null, label),
        control
      );
    const input = (slot, kind, index, key, attrs) =>
      h(
        'input',
        Object.assign(
          {
            value: slot[key] === undefined || slot[key] === null ? '' : String(slot[key]),
            onchange: (event) => {
              if (kind === null) tariff[key] = event.target.value;
              else tariff[kind][index][key] = event.target.value;
            },
            style: { width: '100%', minWidth: '0' },
          },
          attrs || {}
        )
      );
    const SLOT_COLUMNS =
      'minmax(0, 1.35fr) minmax(0, 0.85fr) minmax(0, 0.85fr) minmax(0, 0.9fr) minmax(0, 0.9fr) 34px';
    const kwhText = (slot) =>
      slot.kwh === undefined || slot.kwh === null || String(slot.kwh).trim() === ''
        ? '—'
        : `${slot.kwh} kWh`;
    const slotRow = (kind, index, slot) =>
      h(
        'div',
        {
          class: 'widget-actions',
          style: { display: 'grid', 'grid-template-columns': SLOT_COLUMNS, gap: '8px', 'align-items': 'end' },
        },
        input(slot, kind, index, 'name', {
          type: 'text',
          placeholder: kind === 'import' ? 'Off-peak' : 'Export',
          title: 'Name this slot (optional)',
        }),
        input(slot, kind, index, 'from', { type: 'time', title: 'Time from' }),
        input(slot, kind, index, 'to', { type: 'time', title: 'Time to' }),
        input(slot, kind, index, 'pencePerKwh', { type: 'number', min: 0, step: 0.01, title: 'Price per kWh' }),
        h('span', { class: 'mono', style: { 'align-self': 'center' }, title: 'Usage read from the inverter' }, kwhText(slot)),
        h('button', { class: 'ghost', title: 'Remove this slot', onclick: () => removeSlot(kind, index) }, '✕')
      );
    /* A fresh node per direction: the same node cannot sit in two places. */
    const columnHead = () =>
      h(
        'div',
        { class: 'mono hint', style: { display: 'grid', 'grid-template-columns': SLOT_COLUMNS, gap: '8px' } },
        h('span', null, 'NAME'),
        h('span', null, 'TIME FROM'),
        h('span', null, 'TIME TO'),
        h('span', null, 'P/KWH'),
        h('span', null, 'KWH'),
        h('span', null, '')
      );
    const slots = (kind, label) => [
      h(
        'div',
        { class: 'widget-actions', style: { 'justify-content': 'space-between', 'align-items': 'center' } },
        h('h3', null, label),
        h('span', { class: 'badge' }, `${tariff[kind].length} slot${tariff[kind].length === 1 ? '' : 's'}`)
      ),
      h(
        'div',
        { class: 'hint' },
        'Each slot has a name, the times it covers and its price per kWh. The kWh is read from the inverter — the half-hourly flows, or today’s readings in an all-day slot — never typed. Empty times mean all day.'
      ),
      columnHead(),
      ...tariff[kind].map((slot, index) => slotRow(kind, index, slot)),
      h(
        'div',
        { class: 'widget-actions' },
        h('button', { class: 'ghost', onclick: () => addSlot(kind) }, `Add ${kind} slot`)
      ),
    ];
    /* Cheap slots lean green and expensive ones lean amber-red: the bar,
       the swatch in the table and the tooltip share the colour. */
    const colourOf = (lines) => {
      const rates = lines.map((line) => line.rate);
      const low = Math.min(...rates);
      const high = Math.max(...rates);
      return (line) => {
        const ratio = high > low ? (line.rate - low) / (high - low) : 0;
        return `hsl(${Math.round(158 - ratio * 146)} 52% 56%)`;
      };
    };
    /** Usage at each rate as a bar and a table: the report the user reads. */
    const report = (title, lines, empty, money) => {
      const colour = colourOf(lines);
      return h(
        'div',
        { class: 'panel' },
        h(
          'div',
          { class: 'panel-head' },
          h('h2', null, title),
          h('span', { class: 'hint' }, `${lines.length} rate${lines.length === 1 ? '' : 's'}`)
        ),
        h(
          'div',
          { class: 'panel-body stack' },
          lines.length
            ? [
                h(
                  'div',
                  { class: 'tariff-bar' },
                  ...lines.map((line) =>
                    h('span', {
                      title: `${line.label} · ${line.rate}p/kWh · ${line.kwh} kWh · £${(line.pence / 100).toFixed(2)}`,
                      style: {
                        width: `${Math.max(line.share, line.kwh > 0 ? 2 : 0)}%`,
                        background: colour(line),
                      },
                    })
                  )
                ),
                h(
                  'table',
                  { class: 'table' },
                  h(
                    'thead',
                    null,
                    h(
                      'tr',
                      null,
                      h('th', null, 'Slot'),
                      h('th', null, 'Times'),
                      h('th', null, 'Rate'),
                      h('th', null, 'kWh'),
                      h('th', null, money),
                      h('th', null, 'Share')
                    )
                  ),
                  h(
                    'tbody',
                    null,
                    ...lines.map((line) =>
                      h(
                        'tr',
                        null,
                        h(
                          'td',
                          null,
                          h('span', { class: 'swatch', style: { background: colour(line) } }),
                          line.name || h('span', { class: 'hint' }, 'unnamed')
                        ),
                        h('td', { class: 'mono' }, line.window),
                        h('td', { class: 'mono' }, `${line.rate}p`),
                        h('td', { class: 'mono' }, `${line.kwh}`),
                        h('td', { class: 'mono' }, `£${(line.pence / 100).toFixed(2)}`),
                        h('td', { class: 'mono' }, `${line.share}%`)
                      )
                    )
                  )
                ),
              ]
            : h('div', { class: 'hint' }, empty)
        )
      );
    };
    /* The supplier, the chosen tariffs and the rates: an open feed fills the
       rates, a supplier without one (EDF) records its tariff name and takes
       the rates the user enters. Both are saved with the tariff. */
    const supplierCard = () => {
      const supplier = tariff.supplier;
      const known = (suppliers || [{ id: 'octopus', name: 'Octopus Energy', open: true }]).find(
        (entry) => entry.id === supplier.id
      );
      const open = known ? known.open === true : supplier.id === 'octopus';
      const products = (direction) =>
        supplierChoices ? supplierChoices.tariffs.filter((product) => product.direction === direction) : [];
      const supplierSelect = h(
        'select',
        {
          style: { width: '100%' },
          onchange: (event) => {
            const picked = (
              suppliers || [{ id: 'octopus', name: 'Octopus Energy', open: true }]
            ).find((entry) => entry.id === event.target.value);
            tariff.supplier.id = picked ? picked.id : 'octopus';
            tariff.supplier.name = picked ? picked.name : 'Octopus Energy';
            supplierChoices = null;
            supplierError = '';
            draw();
          },
        },
        ...(suppliers || [{ id: 'octopus', name: 'Octopus Energy', open: true }]).map((entry) =>
          h('option', { value: entry.id, selected: supplier.id === entry.id }, entry.name)
        )
      );
      const tariffSelect = (direction, key) => {
        const saved = supplier[key] || '';
        const waiting = products(direction);
        const options =
          saved && !waiting.some((product) => product.code === saved)
            ? [{ code: saved, name: `${saved} (not published now)` }].concat(waiting)
            : waiting;
        return h(
          'select',
          {
            style: { width: '100%' },
            onchange: (event) => {
              tariff.supplier[key] = event.target.value;
              draw();
            },
          },
          h('option', { value: '' }, direction === 'import' ? 'Pick an import tariff' : 'No export tariff'),
          ...options.map((product) =>
            h(
              'option',
              { value: product.code, selected: saved === product.code },
              product.name === product.code ? product.name : `${product.name} · ${product.code}`
            )
          )
        );
      };
      const tariffName = (key, label) =>
        field(
          label,
          h('input', {
            type: 'text',
            value: supplier[key] || '',
            placeholder: key === 'importName' ? 'e.g. EDF GoElectric' : 'e.g. Smart Export Guarantee',
            style: { width: '100%' },
            onchange: (event) => {
              tariff.supplier[key] = event.target.value;
            },
          })
        );
      const regionSelect = h(
        'select',
        {
          style: { width: '100%' },
          onchange: (event) => {
            tariff.supplier.region = event.target.value;
            draw();
            findSupplierTariffs();
          },
        },
        ...SUPPLIER_REGIONS.map(([letter, name]) =>
          h('option', { value: letter, selected: supplier.region === letter }, `${letter} · ${name}`)
        )
      );
      const directions = open
        ? [
            field('Region', regionSelect),
            field('Import tariff', tariffSelect('import', 'importCode')),
            field('Export tariff', tariffSelect('export', 'exportCode')),
          ]
        : [tariffName('importName', 'Import tariff name'), tariffName('exportName', 'Export tariff name')];
      return h(
        'div',
        { class: 'panel' },
        h(
          'div',
          { class: 'panel-head' },
          h('h2', null, 'Supplier and tariff'),
          h(
            'span',
            { class: 'hint' },
            supplierBusy ? 'reading…' : 'sourced from the supplier'
          )
        ),
        h(
          'div',
          { class: 'panel-body stack' },
          h(
            'div',
            {
              class: 'widget-actions',
              style: {
                display: 'grid',
                'grid-template-columns': 'minmax(0, 1fr) auto',
                gap: '10px',
                'align-items': 'end',
              },
            },
            field('Supplier', supplierSelect),
            open
              ? h(
                  'button',
                  { class: 'ghost', onclick: () => findSupplierTariffs() },
                  supplierChoices ? 'Find the tariffs again' : 'Find the tariffs'
                )
              : h('span', { class: 'hint' }, 'type the tariff and its rates')
          ),
          h(
            'div',
            {
              class: 'widget-actions',
              style: {
                display: 'grid',
                'grid-template-columns': open
                  ? 'minmax(0, 1fr) repeat(2, minmax(0, 1.2fr))'
                  : 'repeat(2, minmax(0, 1fr))',
                gap: '10px',
                'align-items': 'end',
              },
            },
            ...directions
          ),
          h(
            'div',
            { class: 'widget-actions' },
            open
              ? h('button', { class: 'primary', onclick: () => readSupplierRates() }, 'Read the rates')
              : h('span', { class: 'hint' }, 'EDF publishes no open rate feed: the rates you set are saved with the tariff.'),
            h(
              'span',
              { class: 'hint' },
              supplierChoices
                ? `${supplierChoices.tariffs.length} tariffs · ${
                    supplierChoices.tariffs.filter((product) => product.direction === 'import').length
                  } import · ${
                    supplierChoices.tariffs.filter((product) => product.direction === 'export').length
                  } export`
                : open
                  ? 'the supplier’s open API needs no key'
                  : ''
            )
          ),
          supplierError ? h('div', { class: 'widget-error' }, supplierError) : null
        )
      );
    };
    const result = tariffResult;
    const todayKnown = today.gridImport !== undefined || today.gridExport !== undefined;
    return h(
      'section',
      { class: 'panel' },
      h(
        'div',
        { class: 'panel-head' },
        h('h2', null, 'Tariff and cost'),
        h(
          'span',
          { class: 'badge ok' },
          `${tariff.import.length} import · ${tariff.export.length} export`
        )
      ),
      h(
        'div',
        { class: 'panel-body stack' },
        h(
          'div',
          { class: 'hint' },
          'Enter the import and export tariffs as named time slots with a rate; the usage per slot is read from the half-hourly flows, or from today’s readings in an all-day slot. Nothing above the cloud line spends a call.'
        ),
        supplierCard(),
        ...slots('import', 'Import'),
        ...slots('export', 'Export'),
        h(
          'div',
          { class: 'panel' },
          h(
            'div',
            { class: 'panel-head' },
            h('h2', null, 'Standing charge'),
            h('span', { class: 'hint' }, 'p/day')
          ),
          h(
            'div',
            { class: 'panel-body stack' },
            h(
              'div',
              { style: { display: 'grid', 'grid-template-columns': 'minmax(0, 220px)', gap: '8px' } },
              field(
                'Pence per day',
                input(tariff, null, 0, 'standingPencePerDay', { type: 'number', min: 0, step: 0.01 })
              )
            ),
            h(
              'div',
              { class: 'hint' },
              'Charged once for every day of the period, whatever the slots cover.'
            )
          )
        ),
        h(
          'div',
          { class: 'panel' },
          h(
            'div',
            { class: 'panel-head' },
            h('h2', null, 'Period'),
            h('span', { class: 'hint' }, periodHint())
          ),
          h(
            'div',
            { class: 'panel-body stack' },
            h(
              'div',
              { class: 'widget-actions' },
              ...presets.map(([id, label]) => h('button', { class: 'ghost', onclick: () => choosePeriod(id) }, label)),
              h('span', { class: 'hint' }, 'weeks start on Sunday')
            ),
            allowanceSpent()
              ? h(
                  'div',
                  { class: 'hint' },
                  `The cloud allowance is spent until ${allowanceClock(
                    allowanceSpent()
                  )}: today’s usage is estimated from the local totals, and the half-hourly read after the reset makes it exact.`
                )
              : null,
            h(
              'div',
              {
                class: 'widget-actions',
                style: {
                  display: 'grid',
                  'grid-template-columns': 'repeat(2, minmax(0, 1fr))',
                  gap: '10px',
                  'align-items': 'end',
                },
              },
              field('From', input(tariff, null, 0, 'from', { type: 'date' })),
              field('To', input(tariff, null, 0, 'to', { type: 'date' }))
            ),
            h(
              'div',
              { class: 'widget-actions' },
              h(
                'button',
                { class: 'ghost', onclick: () => useTodayReadings() },
                `Use today’s readings${todayKnown ? ` (${today.gridImport || 0} in, ${today.gridExport || 0} out kWh)` : ''}`
              ),
              allowanceSpent()
                ? h('button', { class: 'ghost', onclick: () => estimateDay() }, 'Estimate today from the LAN')
                : null,
              h('button', { class: 'ghost', onclick: () => useFlows() }, 'Use half-hourly flows'),
              h('span', { class: 'hint' }, 'flows cost 1 call'),
              h('button', { class: 'primary', onclick: () => calculateTariff() }, 'Calculate cost'),
              h('button', { class: 'ghost', onclick: () => saveTariff() }, 'Save tariff')
            )
          )
        ),
        result
          ? h(
              'div',
              { class: 'stack' },
              h(
                'div',
                { class: 'stats' },
                stat(
                  'Total',
                  `£${result.totalPounds.toFixed(2)}`,
                  `${result.days} day${result.days === 1 ? '' : 's'}${estimateUsed ? ' · estimate' : ''}`
                ),
                stat('Import', `£${(result.importPence / 100).toFixed(2)}`, `${result.importedKwh} kWh`),
                stat('Export credit', `−£${(result.exportPence / 100).toFixed(2)}`, `${result.exportedKwh} kWh`),
                stat('Standing', `£${(result.standingPence / 100).toFixed(2)}`, `${result.days} day${result.days === 1 ? '' : 's'}`),
                stat('Effective', `${result.effectivePencePerKwh}p`, 'per kWh imported')
              ),
              estimateUsed
                ? h(
                    'div',
                    { class: 'hint' },
                    'Estimated: the day’s total from the inverter, shared over the slots in proportion to their hours. The half-hourly read gives the real split once the allowance resets.'
                  )
                : null,
              report('Import at each rate', result.importLines, 'Nothing was read for these slots yet.', 'Cost'),
              report('Export at each rate', result.exportLines, 'No export slot: nothing is credited.', 'Value'),
              h(
                'div',
                { class: 'panel' },
                h(
                  'div',
                  { class: 'panel-head' },
                  h('h2', null, 'Cost'),
                  h('span', { class: 'hint' }, 'nothing here spends a call')
                ),
                h(
                  'div',
                  { class: 'panel-body stack' },
                  row(
                    'Standing charge',
                    `${result.days} × ${result.standingPencePerDay}p = £${(result.standingPence / 100).toFixed(2)}`
                  ),
                  row('Import', `£${(result.importPence / 100).toFixed(2)} for ${result.importedKwh} kWh`),
                  row('Export credit', `−£${(result.exportPence / 100).toFixed(2)} for ${result.exportedKwh} kWh`),
                  row('Total', `£${result.totalPounds.toFixed(2)}`),
                  h(
                    'div',
                    { class: 'hint' },
                    `${result.effectivePencePerKwh}p per kWh imported, standing charge included.`
                  )
                )
              )
            )
          : h('div', { class: 'hint' }, 'Give each slot its rate, then Calculate cost: the usage is read from the inverter.')
      )
    );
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
          'Reads and control over Modbus TCP on port 8899 — no cloud request, so the token rate limit cannot bite. Leave it blank to scan this network once and remember what it finds.'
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
        ),
        localControlBlock(),
        publishBlock()
      )
    );
  }

  function scheduleLabel(presetId) {
    const schedule = SCHEDULES.find((entry) => entry.id === presetId);
    return schedule ? schedule.label : presetId;
  }

  function seedSchedules(loaded) {
    for (const schedule of SCHEDULES) {
      const preset = ((loaded && loaded.presets) || []).find((entry) => entry.presetId === schedule.id);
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
    const solar = loaded && loaded.solarCharging;
    draftSolar = solar && !solar.error ? Boolean(solar.enabled) : null;
  }

  function seedBattery(loaded) {
    for (const option of (loaded && loaded.options) || []) batteryDrafts[option.field] = '';
  }

  function seedEv(loaded) {
    const ev = (loaded && loaded.ev) || {};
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

  async function loadSection(section) {
    if (controlBusy[section]) return;
    controlBusy[section] = true;
    controlErrors[section] = '';
    drawControlPanel('Reading from api.givenergy.cloud…');
    try {
      const loaded = await api.givenergy.controlState(section);
      controlSections[section] = loaded;
      if (section === 'schedules') seedSchedules(loaded);
      if (section === 'battery') seedBattery(loaded);
      if (section === 'ev') seedEv(loaded);
    } catch (error) {
      controlSections[section] = null;
      controlErrors[section] = error.message;
    } finally {
      controlBusy[section] = false;
      if (!disposed) drawControlPanel();
    }
  }

  async function saveBattery() {
    const options = {};
    for (const [field, value] of Object.entries(batteryDrafts)) {
      if (value !== '' && value !== null && value !== undefined) options[field] = Number(value);
    }
    /* The operating range is a pair: pull the other end from the loaded value,
       so reserve above cutoff is caught before any write. */
    const loaded = (controlSections.battery && controlSections.battery.options) || [];
    for (const [end, other] of [['reserve', 'cutoff'], ['cutoff', 'reserve']]) {
      if (options[end] !== undefined && options[other] === undefined) {
        const read = loaded.find((option) => option.field === other);
        if (read && read.value !== null && read.value !== undefined) options[other] = read.value;
      }
    }
    const count = Object.keys(options).length;
    if (!count) {
      toast('Edit a battery option first', 'error');
      return;
    }
    const confirmed = await confirmDialog(
      `Write ${count} battery option${count === 1 ? '' : 's'} to the inverter? The inverter applies ${count === 1 ? 'it' : 'them'} immediately.`
    );
    if (!confirmed) return;
    try {
      const result = await api.givenergy.saveBatteryOptions(options);
      for (const field of Object.keys(batteryDrafts)) batteryDrafts[field] = '';
      toast(`Battery options written (${result.written.length})`, 'ok');
      await loadSection('battery');
    } catch (error) {
      toast(error.message, 'error');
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
      await loadSection('schedules');
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  async function setSolar(enabled) {
    const confirmed = await confirmDialog(
      `Turn solar charging ${enabled ? 'ON' : 'OFF'} on the inverter now? It writes setting 106 immediately.`
    );
    if (!confirmed) {
      drawControlPanel();
      return;
    }
    try {
      await api.givenergy.setSolarCharging(enabled);
      toast(`Solar charging ${enabled ? 'on' : 'off'}`, 'ok');
      await loadSection('schedules');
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
      await loadSection('ev');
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

  function sectionShell(title, section, loadLabel, cost, content) {
    const loaded = controlSections[section];
    const allowance = (App.state.ui && App.state.ui.givenergyAllowance) || null;
    const spent = Boolean(allowance && allowance.blocked) && !loaded;
    const openPortal = h(
      'button',
      {
        class: 'ghost',
        onclick: () => {
          const button = document.querySelector('[data-nav="givportal"]');
          if (button) button.click();
        },
      },
      'Open the GivEnergy portal panel'
    );
    const load = h(
      'button',
      { class: 'ghost', onclick: () => loadSection(section) },
      loaded ? 'Reload from the cloud' : loadLabel
    );
    const stack = h('div', { class: 'stack' });
    if (spent) {
      /* No Load button at all: a spent allowance cannot load anything, and an
         attempted call is still a call. */
      stack.append(
        h(
          'div',
          { class: 'hint' },
          `The token’s 48-call allowance is spent until ${allowance.resetsAt || 'midnight UK time'}, so this was not loaded. The local inverter above reads the same values for free, and the GivEnergy portal panel changes them with your portal sign-in.`
        ),
        h('div', { class: 'widget-actions' }, openPortal)
      );
    } else if (!loaded) {
      /* append(null) would render the text "null", so filter first. */
      stack.append(
        ...[
          h(
            'div',
            { class: 'hint' },
            `Load it to read the current values: ${cost} of the token’s 48 calls a day, then it is kept for two minutes.`
          ),
          controlErrors[section] ? h('div', { class: 'widget-error' }, controlErrors[section]) : null,
          load,
        ].filter(Boolean)
      );
    } else {
      stack.append(
        h('div', { class: 'hint' }, `Read ${timeAgo(loaded.fetchedAt)}${loaded.cached ? ' (cached)' : ''}`),
        ...content(loaded),
        load
      );
    }
    return h(
      'section',
      { class: 'stack', style: { 'border-top': '1px solid rgba(148,163,184,0.18)', 'padding-top': '12px' } },
      h('h3', null, title),
      stack
    );
  }

  function batteryRow(option) {
    const draft = batteryDrafts[option.field];
    return h(
      'div',
      { class: 'widget-actions' },
      h('span', { class: 'hint', style: { 'min-width': '196px' } }, option.label),
      h('span', { class: 'mono' }, option.value === null || option.value === undefined ? '—' : String(option.value)),
      h('input', {
        type: 'number',
        min: option.min,
        max: option.max,
        step: 1,
        value: draft === undefined ? '' : draft,
        placeholder: `${option.min}–${option.max}`,
        style: { width: '96px' },
        onchange: (event) => {
          batteryDrafts[option.field] = event.target.value;
        },
      }),
      option.error ? h('span', { class: 'hint' }, option.error) : null
    );
  }

  function schedulesSection() {
    return sectionShell('Timed charge, discharge and export', 'schedules', 'Load schedules', 5, () => [
      solarBlock(),
      ...SCHEDULES.map((schedule) =>
        h('section', { class: 'stack' }, h('h3', null, schedule.label), scheduleBlock(schedule))
      ),
    ]);
  }

  function batterySection() {
    return sectionShell('Battery options', 'battery', 'Load battery options', 5, (loaded) => [
      h(
        'div',
        { class: 'hint' },
        'Operating range (reserve and cutoff) and charge and discharge power, as the portal shows them. Leave a box empty to leave that setting alone.'
      ),
      ...((loaded && loaded.options) || []).map((option) => batteryRow(option)),
      h('button', { class: 'primary', onclick: () => saveBattery() }, 'Save battery options')
    ]);
  }

  async function evRun(command, data, label) {
    const confirmed = await confirmDialog(
      `${label}? This goes through api.givenergy.cloud and spends the token’s calls; the GivEnergy portal panel changes the same charger with no token limit.`
    );
    if (!confirmed) return;
    try {
      const result = await api.givenergy.evCommand(command, data);
      toast(result.message || `${label} accepted`, 'ok');
      await loadSection('ev');
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  /** The charger has no local register block, so this is the cloud path;
      the GivEnergy portal panel works on the same charger without a token. */
  function evDetails(loaded) {
    const ev = (loaded && loaded.ev) || {};
    const line = (label, value, extra) =>
      h('div', { class: 'kv' }, h('span', null, label), h('span', { class: 'mono' }, value), extra || null);
    const field = (label, input, button) =>
      h(
        'div',
        { class: 'field', style: { display: 'grid', gap: '6px', minWidth: '0' } },
        h('span', null, label),
        h('div', { class: 'widget-actions', style: { gap: '6px' } }, input, button)
      );
    const grid = (columns, ...fields) =>
      h(
        'div',
        {
          class: 'widget-actions',
          style: {
            display: 'grid',
            'grid-template-columns': 'repeat(' + columns + ', minmax(0, 1fr))',
            gap: '12px',
            'align-items': 'end',
          },
        },
        ...fields
      );
    const rows = [];
    const status = ev.status || ev.error || '?';
    rows.push(
      h(
        'div',
        { class: 'kv' },
        h('span', null, 'Status'),
        h('span', { class: 'badge ' + (/ready|charging|connected|idle|cable/i.test(String(status)) ? 'ok' : 'warn') }, status)
      )
    );
    if (ev.uuid) {
      rows.push(line('Charger', ev.uuid));
      if (ev.powerLimit) {
        rows.push(
          line(
            'Charge power limit',
            `${ev.powerLimit.value === null ? '?' : ev.powerLimit.value} ${ev.powerLimit.unit || 'A'} (${ev.powerLimit.min === null ? '?' : ev.powerLimit.min}–${ev.powerLimit.max === null ? '?' : ev.powerLimit.max})`
          )
        );
      }
      if (ev.sessionLimit) {
        rows.push(
          line(
            'Session energy limit',
            `${ev.sessionLimit.value === null ? '?' : ev.sessionLimit.value} ${ev.sessionLimit.unit || 'kWh'} (${ev.sessionLimit.min === null ? '?' : ev.sessionLimit.min}–${ev.sessionLimit.max === null ? '?' : ev.sessionLimit.max})`
          )
        );
      }
      if (ev.plugAndGo !== null && ev.plugAndGo !== undefined) {
        rows.push(line('Plug and go', ev.plugAndGo ? 'on' : 'off'));
      }
    }
    const actions = ev.uuid
      ? [
          h(
            'div',
            { class: 'widget-actions' },
            h('button', { class: 'primary', onclick: () => evRun('start-charge', {}, 'Start charging') }, 'Start charging'),
            h('button', { class: 'ghost', onclick: () => evRun('stop-charge', {}, 'Stop charging') }, 'Stop charging'),
            h(
              'button',
              {
                class: 'ghost',
                onclick: () =>
                  evRun('set-plug-and-go', { enabled: ev.plugAndGo !== true }, ev.plugAndGo ? 'Turn plug and go off' : 'Turn plug and go on'),
              },
              ev.plugAndGo ? 'Plug and go off' : 'Plug and go on'
            )
          ),
          grid(
            2,
            field(
              'Charge power limit, A (6–32)',
              h('input', {
                type: 'number',
                min: 6,
                max: 32,
                step: 1,
                value: evPowerDraft,
                style: { width: '84px' },
                onchange: (event) => {
                  evPowerDraft = event.target.value;
                },
              }),
              h(
                'button',
                {
                  class: 'ghost',
                  onclick: () => evRun('adjust-charge-power-limit', { limit: evPowerDraft }, `Set the charge power limit to ${evPowerDraft || '?'} A`),
                },
                'Set power limit'
              )
            ),
            field(
              'Session energy limit, kWh (0.1–250)',
              h('input', {
                type: 'number',
                min: 0.1,
                max: 250,
                step: 0.1,
                value: evSessionDraft,
                style: { width: '92px' },
                onchange: (event) => {
                  evSessionDraft = event.target.value;
                },
              }),
              h(
                'button',
                {
                  class: 'ghost',
                  onclick: () => evRun('set-session-energy-limit', { limit: evSessionDraft }, `Set the session energy limit to ${evSessionDraft || '?'} kWh`),
                },
                'Set session limit'
              )
            )
          ),
        ]
      : [
          h(
            'div',
            { class: 'hint' },
            'Load the charger to see its status and commands; the GivEnergy portal panel works on the same charger without a token.'
          ),
        ];
    return [...rows, ...actions];
  }

  function evControls() {
    const loaded = controlSections.ev;
    const allowance = (App.state.ui && App.state.ui.givenergyAllowance) || null;
    const spent = Boolean(allowance && allowance.blocked) && !loaded;
    const openPortal = h(
      'button',
      {
        class: 'ghost',
        onclick: () => {
          const button = document.querySelector('[data-nav="givportal"]');
          if (button) button.click();
        },
      },
      'Open the GivEnergy portal panel'
    );
    const load = h(
      'button',
      { class: 'ghost', onclick: () => loadSection('ev') },
      loaded ? 'Reload from the cloud' : 'Load the charger'
    );
    if (spent) {
      return [
        h(
          'div',
          { class: 'hint' },
          `The token’s 48-call allowance is spent until ${allowance.resetsAt || 'midnight UK time'}, so the charger was not loaded. The GivEnergy portal panel changes it with your portal sign-in.`
        ),
        h('div', { class: 'widget-actions' }, openPortal),
      ];
    }
    if (!loaded) {
      return [
        h(
          'div',
          { class: 'hint' },
          'Load it to read the charger: 5 of the token’s 48 calls a day, kept for two minutes.'
        ),
        controlErrors.ev ? h('div', { class: 'hint' }, controlErrors.ev) : null,
        h('div', { class: 'widget-actions' }, load, openPortal),
      ].filter(Boolean);
    }
    return [
      h('div', { class: 'hint' }, `Read ${timeAgo(loaded.fetchedAt)}${loaded.cached ? ' (cached)' : ''}`),
      ...evDetails(loaded),
      h('div', { class: 'widget-actions' }, load),
    ];
  }

  function drawEvPanel() {
    clear(evPanel);
    const loaded = controlSections.ev;
    evPanel.append(
      h(
        'div',
        { class: 'panel-head' },
        h('h2', null, 'EV charger'),
        h('span', { class: 'badge ' + (loaded ? 'ok' : 'warn') }, loaded ? 'loaded' : 'not loaded')
      ),
      h(
        'div',
        { class: 'panel-body stack' },
        ...evControls(),
        h(
          'div',
          { class: 'hint' },
          'The charger has no local register block in this app, so it stays on the token: every command is confirmed first, and each write spends the token’s calls. The GivEnergy portal panel changes the same charger with your portal sign-in.'
        )
      )
    );
  }

  function drawControlPanel(message) {
    clear(controlPanel);
    const configured = Boolean(keyState && keyState.configured);
    const body = h(
      'div',
      { class: 'panel-body stack' },
      h(
        'div',
        { class: 'hint' },
        message ||
          'The timed charge and discharge slots, the timed export and the battery options. The Local control panel reads the same registers and writes slot 1, the reserve and the cutoff for free, and the GivEnergy portal panel changes them with your portal sign-in; only loading or saving them here goes through api.givenergy.cloud and its 48 calls a day.'
      )
    );
    if (!configured) {
      body.append(
        h(
          'div',
          { class: 'hint' },
          'Control needs the GivEnergy token: paste it in the cloud account panel and press Save key. The local inverter stays read-only.'
        )
      );
    } else {
      body.append(schedulesSection(), batterySection());
    }
    controlPanel.append(
      h(
        'div',
        { class: 'panel-head' },
        h('h2', null, 'Timed charge, discharge and battery'),
        h('span', { class: 'badge warn' }, configured ? 'cloud token' : 'needs token')
      ),
      body
    );
  }

  function applyTab() {
    clear(tabBar);
    const counts = {
      tariff: `${tariff.import.length}·${tariff.export.length}`,
      cloud: keyState && keyState.configured ? 'key' : '',
      ev: controlSections.ev ? 'loaded' : '',
    };
    for (const tab of TABS) {
      const count = counts[tab];
      tabBar.append(
        h(
          'button',
          { class: tab === activeTab ? 'active' : '', onclick: () => switchTab(tab) },
          TAB_LABELS[tab],
          count ? h('span', { class: 'count' }, count) : null
        )
      );
    }
    for (const tab of TABS) {
      if (tabWraps[tab]) tabWraps[tab].style.display = tab === activeTab ? '' : 'none';
    }
  }

  function switchTab(tab) {
    if (!TABS.includes(tab) || tab === activeTab) return;
    activeTab = tab;
    applyTab();
    api.ui.update({ givenergyTab: tab }).catch(() => {});
  }

  function draw() {
    drawKeyPanel();
    drawLocalPanel();
    drawDataPanel();
    drawControlPanel();
    drawEvPanel();
    clear(tariffHost);
    tariffHost.append(tariffPanel());
    applyTab();
    /* The view opens at the top, where the tabs are: once, after the first
       paint, so a later refresh does not move the page under anyone. */
    if (!opened) {
      opened = true;
      requestAnimationFrame(() => {
        const view = document.getElementById('view');
        if (view) view.scrollTop = 0;
      });
    }
  }

  tabWraps.energy = h('div', { class: 'stack' }, dataPanel);
  tabWraps.local = h('div', { class: 'stack' }, localPanel);
  tabWraps.control = h('div', { class: 'stack' }, controlPanel);
  tabWraps.ev = h('div', { class: 'stack' }, evPanel);
  tabWraps.tariff = h('div', { class: 'stack' }, tariffHost);
  tabWraps.cloud = h(
    'div',
    { class: 'stack' },
    h(
      'div',
      { class: 'stack', style: { 'padding-bottom': '0' } },
      h('h2', null, 'Cloud account'),
      h(
        'div',
        { class: 'hint' },
        'Nothing here is needed for the LAN: the token is only used when the inverter cannot be reached over the LAN, for the EV charger, and for the cloud writes.'
      )
    ),
    keyPanel
  );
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
          'Energy reads the inverter over the LAN; Local writes it; the timed slots, the EV charger, the tariff and the cloud account follow — nothing that needs a token sits above the cloud line'
        )
      ),
      h('div', { class: 'widget-actions' }, statusHint, refreshButton)
    ),
    tabBar,
    tabWraps.energy,
    tabWraps.local,
    tabWraps.control,
    tabWraps.ev,
    tabWraps.tariff,
    tabWraps.cloud
  );
  applyTab();
  draw();
  /* One connection at a time: the dongle answers a single request, so the
     free register rows are read after the live reading, not beside it. */
  refresh(false).then(() => {
    if (!disposed) readLocalControl(false);
  });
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
