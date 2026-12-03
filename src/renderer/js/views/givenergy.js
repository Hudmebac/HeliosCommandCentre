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
  const blankSlot = () => ({ from: '', to: '', pencePerKwh: '', kwh: '' });
  const tariffDefaults = () => ({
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
  let tariffResult = null;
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

  async function calculateTariff() {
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
    try {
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
      toast(`${error.message} The slots you entered are unchanged.`, 'error');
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
    const row = (label, value) =>
      h('div', { class: 'kv' }, h('span', null, label), h('span', { class: 'mono' }, value));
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
    const slotRow = (kind, index, slot) =>
      h(
        'div',
        {
          class: 'widget-actions',
          style: {
            display: 'grid',
            'grid-template-columns': 'repeat(4, minmax(0, 1fr)) 34px',
            gap: '8px',
            'align-items': 'end',
          },
        },
        field('From', input(slot, kind, index, 'from', { type: 'time' })),
        field('To', input(slot, kind, index, 'to', { type: 'time' })),
        field('p/kWh', input(slot, kind, index, 'pencePerKwh', { type: 'number', min: 0, step: 0.01 })),
        field('kWh', input(slot, kind, index, 'kwh', { type: 'number', min: 0, step: 0.01 })),
        h(
          'button',
          { class: 'ghost', title: 'Remove this slot', onclick: () => removeSlot(kind, index) },
          '✕'
        )
      );
    const slots = (kind, label) => [
      h('div', { class: 'kv' }, h('span', null, label), h('span', { class: 'mono' }, `${tariff[kind].length} slot${tariff[kind].length === 1 ? '' : 's'}`)),
      ...tariff[kind].map((slot, index) => slotRow(kind, index, slot)),
      h(
        'div',
        { class: 'widget-actions' },
        h('button', { class: 'ghost', onclick: () => addSlot(kind) }, `Add ${kind} slot`),
        h(
          'span',
          { class: 'hint' },
          'Leave the times empty for all day; slots must not overlap, and one all-day slot cannot sit beside others.'
        )
      ),
    ];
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
          'Enter the import and export tariffs as time slots with a rate; the usage per slot comes from what you type, from the half-hourly flows, or from the today readings in an all-day slot. Nothing above the cloud line spends a call.'
        ),
        h('div', { class: 'mono hint' }, 'IMPORT TARIFF'),
        ...slots('import', 'Import'),
        h('div', { class: 'mono hint' }, 'EXPORT TARIFF'),
        ...slots('export', 'Export'),
        h('div', { class: 'mono hint' }, 'PERIOD'),
        h(
          'div',
          {
            class: 'widget-actions',
            style: {
              display: 'grid',
              'grid-template-columns': 'repeat(3, minmax(0, 1fr))',
              gap: '10px',
              'align-items': 'end',
            },
          },
          field(
            'Standing charge p/day',
            input(tariff, null, 0, 'standingPencePerDay', { type: 'number', min: 0, step: 0.01 })
          ),
          field('Period from', input(tariff, null, 0, 'from', { type: 'date' })),
          field('Period to', input(tariff, null, 0, 'to', { type: 'date' }))
        ),
        h(
          'div',
          { class: 'widget-actions' },
          h(
            'button',
            { class: 'ghost', onclick: () => useTodayReadings() },
            `Use today’s readings${todayKnown ? ` (${today.gridImport || 0} in, ${today.gridExport || 0} out kWh)` : ''}`
          ),
          h('button', { class: 'ghost', onclick: () => useFlows() }, 'Use half-hourly flows'),
          h('span', { class: 'hint' }, 'flows cost 1 call'),
          h('button', { class: 'primary', onclick: () => calculateTariff() }, 'Calculate cost'),
          h('button', { class: 'ghost', onclick: () => saveTariff() }, 'Save tariff')
        ),
        result
          ? h(
              'div',
              { class: 'stack' },
              row('Period', `${result.days} day${result.days === 1 ? '' : 's'}`),
              ...result.importLines.map((line) =>
                row(
                  `Import ${line.label}`,
                  `${line.kwh} kWh × ${line.rate}p = £${(line.pence / 100).toFixed(2)}`
                )
              ),
              ...result.exportLines.map((line) =>
                row(
                  `Export ${line.label}`,
                  `${line.kwh} kWh × ${line.rate}p = −£${(line.pence / 100).toFixed(2)}`
                )
              ),
              row('Standing charge', `£${(result.standingPence / 100).toFixed(2)}`),
              row('Total', `£${result.totalPounds.toFixed(2)}`),
              row('Effective rate', `${result.effectivePencePerKwh}p/kWh imported`)
            )
          : h('div', { class: 'hint' }, 'Fill the slots and the period, then Calculate cost.')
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
  function evSection() {
    return sectionShell('EV charger', 'ev', 'Load the charger', 5, (loaded) => {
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
          { class: 'widget-actions', style: { display: 'grid', 'grid-template-columns': `repeat(${columns}, minmax(0, 1fr))`, gap: '12px', 'align-items': 'end' } },
          ...fields
        );
      const rows = [];
      const status = ev.status || ev.error || '?';
      rows.push(
        h(
          'div',
          { class: 'kv' },
          h('span', null, 'Status'),
          h('span', { class: `badge ${/ready|charging|connected|idle|cable/i.test(String(status)) ? 'ok' : 'warn'}` }, status)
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
      const openPortal = () => {
        const button = document.querySelector('[data-nav="givportal"]');
        if (button) button.click();
      };
      const actions = ev.uuid
        ? [
            h(
              'div',
              { class: 'widget-actions' },
              h('button', { class: 'primary', onclick: () => evRun('start-charge', {}, 'Start charging') }, 'Start charging'),
              h('button', { class: 'ghost', onclick: () => evRun('stop-charge', {}, 'Stop charging') }, 'Stop charging'),
              h(
                'button',
                { class: 'ghost', onclick: () => evRun('set-plug-and-go', { enabled: ev.plugAndGo !== true }, ev.plugAndGo ? 'Turn plug and go off' : 'Turn plug and go on') },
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
                  onchange: (event) => { evPowerDraft = event.target.value; },
                }),
                h(
                  'button',
                  { class: 'ghost', onclick: () => evRun('adjust-charge-power-limit', { limit: evPowerDraft }, `Set the charge power limit to ${evPowerDraft || '?'} A`) },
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
                  onchange: (event) => { evSessionDraft = event.target.value; },
                }),
                h(
                  'button',
                  { class: 'ghost', onclick: () => evRun('set-session-energy-limit', { limit: evSessionDraft }, `Set the session energy limit to ${evSessionDraft || '?'} kWh`) },
                  'Set session limit'
                )
              )
            ),
            h(
              'div',
              { class: 'hint' },
              'Every command here goes through api.givenergy.cloud and spends the token’s calls. The GivEnergy portal panel changes the same charger with no token limit.'
            ),
            h('div', { class: 'widget-actions' }, h('button', { class: 'ghost', onclick: openPortal }, 'Open the GivEnergy portal panel'))
          ]
        : [
            h(
              'div',
              { class: 'hint' },
              'Load the charger to see its status and commands; the GivEnergy portal panel works on the same charger without a token.'
            ),
          ];
      return [...rows, ...actions];
    });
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
          'System mode: timed charge, timed discharge, timed export and the battery options. The Local inverter panel above reads them and writes slot 1, the reserve and the cutoff for free, and the GivEnergy portal panel changes them with your portal sign-in; only loading or saving them here goes through api.givenergy.cloud and its 48 calls a day.'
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
      body.append(schedulesSection(), batterySection(), evSection());
    }
    controlPanel.append(
      h(
        'div',
        { class: 'panel-head' },
        h('h2', null, 'System mode and control'),
        h('span', { class: 'badge warn' }, configured ? 'cloud token' : 'needs token')
      ),
      body
    );
  }

  function draw() {
    drawKeyPanel();
    drawLocalPanel();
    drawDataPanel();
    drawControlPanel();
    /* The view opens at the top, where the local panel is: once, after the
       first paint, so a later refresh does not move the page under anyone. */
    if (!opened) {
      opened = true;
      requestAnimationFrame(() => {
        const view = document.getElementById('view');
        if (view) view.scrollTop = 0;
      });
    }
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
          'Reads the inverter over the LAN and writes slot 1, the reserve and the cutoff for free — the cloud and token parts are below, and nothing above them needs a token'
        )
      ),
      h('div', { class: 'widget-actions' }, statusHint, refreshButton)
    ),
    localPanel,
    tariffPanel(),
    dataPanel,
    h(
      'div',
      {
        class: 'stack',
        style: {
          'border-top': '2px solid rgba(148,163,184,0.25)',
          'padding-top': '12px',
          'margin-top': '4px',
        },
      },
      h('h2', null, 'Cloud (token)'),
      h(
        'div',
        { class: 'hint' },
        'Everything below sends requests to api.givenergy.cloud and spends the token’s 48 calls a day. Everything above it — the register rows, the schedule and battery values and the LAN writes — works on the inverter and spends none.'
      )
    ),
    keyPanel,
    controlPanel
  );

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
