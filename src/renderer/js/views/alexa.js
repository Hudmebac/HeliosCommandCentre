/* Alexa: Echo hardware on the LAN, and the skill that really controls each device. */
import { h, relativeStatus, timeAgo } from '../util.js';
import { App, activeDashboard, setState, telemetryFor } from '../state.js';
import { api } from '../api.js';
import { toast, openModal, textInput, selectInput, emptyState, field, confirmDialog } from '../ui.js';
import { openDeviceEditor, openReverseEngineer } from './devices.js';

const LOCAL_LABELS = {
  'local-rest': { label: 'Local API', cls: 'ok' },
  'local-protocol': { label: 'Local protocol', cls: 'ok' },
  'local-upnp': { label: 'Local UPnP', cls: 'ok' },
  'cloud-only': { label: 'Cloud only', cls: 'offline' },
  unknown: { label: 'Unknown', cls: '' },
};

export function render(host, app) {
  const devices = App.state.devices;
  const skills = (App.catalog && App.catalog.alexaSkills) || [];
  const echoes = devices.filter((device) => device.type === 'alexa');
  const mapped = devices.filter((device) => device.capabilities && device.capabilities.alexaSkill);
  const account = createAccountPanel(app);

  const skillHost = h('div', {
    style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(320px, 1fr))', gap: '12px', 'margin-top': '12px' },
  });
  const search = textInput('', { placeholder: 'Search: Hue, Tapo, Sonos, thermostat…' });
  search.addEventListener('input', () => drawSkills(skillHost, skills, search.value, app));

  host.replaceChildren(
    h(
      'div',
      { class: 'page-head' },
      h(
        'div',
        null,
        h('h1', { class: 'page-title' }, 'Alexa'),
        h(
          'div',
          { class: 'page-sub' },
          `${echoes.length} Echo device${echoes.length === 1 ? '' : 's'} seen · ${mapped.length} device${mapped.length === 1 ? '' : 's'} mapped to a skill · ${skills.length} skills documented`
        )
      ),
      h(
        'div',
        { style: { display: 'flex', gap: '8px' } },
        h('button', { class: 'ghost', onclick: () => openDeviceEditor(null, () => app.reload(), { type: 'alexa', name: 'Echo', pluginId: 'alexa' }) }, 'Add Echo manually')
      )
    ),
    account,
    h(
      'div',
      { class: 'panel', style: { 'margin-top': '12px' } },
      h(
        'div',
        { class: 'panel-body stack' },
        h('strong', null, 'Alexa account bridge, and its limits'),
        h(
          'div',
          { class: 'hint' },
          'The account bridge uses the community Alexa client API, not an Amazon-supported device-control API. It can sign in, sync smart-home devices, and send power, brightness, colour and white actions. The password is used only for sign-in; only the encrypted session is kept. Amazon may require its own sign-in page for a captcha or OTP; that page opens inside Helios.'
        ),
        h('div', { class: 'hint' }, 'The skill catalogue below stays useful without an account: it records the owning skill and whether a local protocol is available.')
      )
    ),
    echoes.length
      ? h(
          'div',
          { class: 'panel', style: { 'margin-top': '12px' } },
          h('div', { class: 'panel-head' }, h('h2', null, 'Echo hardware'), h('span', { class: 'hint' }, 'Detected by discovery · monitored only')),
          h(
            'div',
            { class: 'panel-body', style: { padding: '0' } },
            h(
              'table',
              { class: 'table' },
              h('thead', null, h('tr', null, h('th', null, 'Device'), h('th', null, 'Address'), h('th', null, 'Status'), h('th', null, 'Model'), h('th', null, 'Actions'))),
              h('tbody', null, ...echoes.map((device) => echoRow(device, app)))
            )
          )
        )
      : h('div', { class: 'panel', style: { 'margin-top': '12px' } }, h('div', { class: 'panel-body' }, emptyState('No Echo devices yet', 'Run a discovery scan. Echo units answer UPnP on port 49152 and sometimes expose 4070; Helios labels them as Alexa hardware rather than guessing a TV.'))),
    h(
      'div',
      { class: 'panel', style: { 'margin-top': '12px' } },
      h('div', { class: 'panel-head' }, h('h2', null, `Skill catalogue · ${skills.length}`), h('span', { class: 'hint' }, 'Local-first alternatives stated for every entry')),
      h('div', { class: 'panel-body stack' }, search),
      h('div', { class: 'panel-body' }, skillHost)
    ),
    mapped.length
      ? h(
          'div',
          { class: 'panel', style: { 'margin-top': '12px' } },
          h('div', { class: 'panel-head' }, h('h2', null, `Mapped devices · ${mapped.length}`), h('span', { class: 'hint' }, 'A local note, not a control path')),
          h(
            'div',
            { class: 'panel-body', style: { padding: '0' } },
            h(
              'table',
              { class: 'table' },
              h('thead', null, h('tr', null, h('th', null, 'Device'), h('th', null, 'Alexa skill'), h('th', null, 'Alternative'), h('th', null, 'Mapped'), h('th', null, ''))),
              h('tbody', null, ...mapped.map((device) => mappedRow(device, skills, app)))
            )
          )
        )
      : ''
  );

  if (!devices.length) {
    host.insertBefore(
      h(
        'div',
        { class: 'panel', style: { 'margin-top': '12px' } },
        h(
          'div',
          { class: 'panel-body stack' },
          h('strong', null, 'No devices to map yet'),
          h('div', { class: 'hint' }, 'A skill mapping records which skill owns a device you already added. The pickers below stay empty until one exists.'),
          h(
            'div',
            { style: { display: 'flex', gap: '8px', 'flex-wrap': 'wrap' } },
            h(
              'button',
              {
                class: 'primary',
                onclick: () => {
                  App.discovery.autoScan = true;
                  app.openNav('discovery');
                },
              },
              'Scan the network'
            ),
            h('button', { onclick: () => openDeviceEditor(null, () => app.reload()) }, 'Add a device manually')
          )
        )
      ),
      host.children[1] || null
    );
  }

  drawSkills(skillHost, skills, '', app);
}

function echoRow(device, app) {
  const entry = telemetryFor(device.id);
  const status = relativeStatus(entry);
  const localOpen = Boolean(entry && entry.state && entry.state.localApiPortOpen);
  return h(
    'tr',
    null,
    h('td', null, h('div', { style: { display: 'flex', gap: '8px', 'align-items': 'center' } }, h('span', { class: `dot ${status.cls}` }), h('strong', null, device.name)), h('div', { class: 'hint' }, device.room || '')),
    h('td', { class: 'mono' }, device.host || device.baseUrl || '—'),
    h('td', null, h('span', { class: `badge ${status.cls}` }, status.label), entry && entry.latencyMs !== null && entry.latencyMs !== undefined ? h('div', { class: 'hint' }, `${entry.latencyMs} ms`) : null),
    h('td', null, h('div', null, device.model || (entry && entry.state && entry.state.model) || 'unknown'), localOpen ? h('div', { class: 'hint' }, 'port 4070 open') : null),
    h(
      'td',
      null,
      h(
        'div',
        { class: 'widget-actions' },
        h('button', { class: 'mini-btn', onclick: () => probeEcho(device, app) }, 'Probe'),
        h('button', { class: 'mini-btn', onclick: () => openAlexaGuide(device, app) }, 'Skill guide')
      )
    )
  );
}

function mappedRow(device, skills, app) {
  const record = device.capabilities.alexaSkill;
  const skill = skills.find((entry) => entry.id === record.id);
  const local = skill ? skill.localAlternative : null;
  const meta = LOCAL_LABELS[(local && local.kind) || 'unknown'];
  return h(
    'tr',
    null,
    h('td', null, h('strong', null, device.name), h('div', { class: 'hint' }, device.type)),
    h('td', null, h('div', null, record.skill), h('div', { class: 'hint' }, record.vendor || '')),
    h('td', null, local ? h('span', { class: `badge ${meta.cls}` }, meta.label) : h('span', { class: 'hint' }, '—'), local ? h('div', { class: 'hint' }, local.detail) : null),
    h('td', { class: 'muted' }, record.assignedAt ? timeAgo(record.assignedAt) : '—'),
    h(
      'td',
      null,
      h(
        'div',
        { class: 'widget-actions' },
        h('button', { class: 'mini-btn', onclick: () => openAlexaGuide(device, app) }, 'Guide'),
        h(
          'button',
          {
            class: 'mini-btn',
            onclick: async () => {
              try {
                const state = await api.alexa.assign(device.id, null);
                setState(state, 'alexa-unmap');
                toast(`Removed the Alexa mapping for ${device.name}`);
                app.reload();
              } catch (error) {
                toast(error.message, 'error');
              }
            },
          },
          'Unmap'
        )
      )
    )
  );
}

function drawSkills(container, skills, query, app) {
  const term = String(query || '').trim().toLowerCase();
  const matches = skills.filter((skill) => {
    if (!term) return true;
    return [skill.name, skill.vendor, skill.skill, skill.summary, ...(skill.keywords || [])]
      .join(' ')
      .toLowerCase()
      .includes(term);
  });
  container.replaceChildren(
    ...(matches.length
      ? matches.map((skill) => skillCard(skill, app))
      : [h('div', { class: 'hint' }, 'No skill matches that search.')])
  );
}

function skillCard(skill, app) {
  const local = skill.localAlternative;
  const meta = LOCAL_LABELS[local.kind] || LOCAL_LABELS.unknown;
  const devices = App.state.devices || [];
  const picker = selectInput(
    '',
    [{ value: '', label: devices.length ? 'Choose a device…' : 'No devices to choose yet' }].concat(
    App.state.devices.map((device) => ({ value: device.id, label: `${device.name} · ${device.type}` }))
  ));
  return h(
    'div',
    { class: 'panel' },
    h(
      'div',
      { class: 'panel-body stack' },
      h('div', { class: 'widget-actions' }, h('span', { class: 'badge' }, skill.vendor), h('span', { class: `badge ${meta.cls}` }, meta.label)),
      h('strong', null, skill.skill),
      h('div', { class: 'hint' }, skill.summary),
      h('details', null, h('summary', null, `Setup steps (${skill.setup.length})`), h('ol', { class: 'limitations' }, ...skill.setup.map((step) => h('li', null, step)))),
      h('div', { class: 'hint' }, local.detail),
      h(
        'div',
        { style: { display: 'flex', gap: '6px', 'align-items': 'center', 'flex-wrap': 'wrap' } },
        devices.length ? null : h('div', { class: 'hint' }, 'Add a device first: a mapping records which skill owns it.'),
        picker,
        h(
          'button',
          {
            class: 'mini-btn',
            disabled: !devices.length,
            onclick: async () => {
              if (!picker.value) {
                toast('Choose a device first', 'error');
                return;
              }
              try {
                const state = await api.alexa.assign(picker.value, skill.id);
                setState(state, 'alexa-map');
                toast(`${skill.skill} mapped. Steps are now on that device.`, 'ok');
                app.reload();
              } catch (error) {
                toast(error.message, 'error');
              }
            },
          },
          'Record mapping'
        ),
        h('button', { class: 'mini-btn', onclick: () => openReverseEngineer(app, { name: skill.name, manufacturer: skill.vendor }) }, 'Reverse-engineer a device')
      )
    )
  );
}

async function probeEcho(device, app) {
  try {
    const result = await api.devices.probe(device.id);
    toast(
      result && result.ok
        ? `${device.name}: ${result.info && result.info.modelName ? result.info.modelName : 'responded'}${result.info && result.info.localPortsOpen && result.info.localPortsOpen.length ? ` · ports ${result.info.localPortsOpen.join(', ')}` : ''}`
        : `${device.name}: ${(result && result.error) || 'no answer'}`,
      result && result.ok ? 'ok' : 'error'
    );
  } catch (error) {
    toast(error.message, 'error');
  }
  app.reload();
}

export async function openAlexaGuide(device, app) {
  let guide;
  try {
    guide = await api.alexa.guide(device.id);
  } catch (error) {
    toast(error.message, 'error');
    return;
  }
  const body = h(
    'div',
    { class: 'stack' },
    h('div', { class: 'hint' }, guide.honesty),
    guide.skill
      ? h(
          'div',
          { class: 'stack' },
          h('div', { class: 'section-title' }, guide.assignedSkillId ? `Mapped: ${guide.skill.skill}` : `Suggested: ${guide.skill.skill}`),
          h('div', { class: 'hint' }, `${guide.skill.vendor} · ${guide.skill.summary}`),
          h('ol', { class: 'limitations' }, ...guide.steps.map((step) => h('li', null, step))),
          h('div', { class: 'hint' }, `${guide.localAlternative.available ? 'Local alternative' : 'No local alternative'}: ${guide.localAlternative.detail}`),
          h(
            'button',
            {
              class: 'primary',
              onclick: async () => {
                try {
                  const state = await api.alexa.assign(device.id, guide.skill.id);
                  setState(state, 'alexa-map');
                  dialog.close();
                  toast(`${guide.skill.skill} mapped to ${device.name}`, 'ok');
                  app.reload();
                } catch (error) {
                  toast(error.message, 'error');
                }
              },
            },
            guide.assignedSkillId ? 'Keep mapping' : `Map “${guide.skill.skill}”`
          )
        )
      : h('div', { class: 'hint' }, 'No skill matched this device. Add a manufacturer or model in the device editor, or pick one from the Alexa page.'),
    guide.suggestions && guide.suggestions.length > 1
      ? h(
          'div',
          { class: 'stack' },
          h('div', { class: 'section-title' }, 'Other possibilities'),
          ...guide.suggestions.slice(1).map((suggestion) =>
            h(
              'button',
              {
                class: 'mini-btn',
                onclick: async () => {
                  try {
                    const state = await api.alexa.assign(device.id, suggestion.id);
                    setState(state, 'alexa-map');
                    dialog.close();
                    toast(`${suggestion.skill} mapped`, 'ok');
                    app.reload();
                  } catch (error) {
                    toast(error.message, 'error');
                  }
                },
              },
              `${suggestion.skill} · ${suggestion.vendor}`
            )
          )
        )
      : null
  );
  const dialog = openModal({ title: `${device.name} · Alexa skill`, body });
  void dialog;
}

const ACCOUNT_LABELS = {
  connected: { label: 'Connected', cls: 'online' },
  signin: { label: 'Browser sign-in needed', cls: 'warn' },
  connecting: { label: 'Connecting', cls: 'warn' },
  error: { label: 'Sign-in error', cls: 'offline' },
  disconnected: { label: 'Not connected', cls: 'unknown' },
};

function createAccountPanel(app) {
  const body = h('div', { class: 'panel-body stack' }, h('div', { class: 'hint' }, 'Checking Amazon account…'));
  const load = async () => {
    try {
      drawAccount(body, await api.alexa.account.status(), app, load);
    } catch (error) {
      body.replaceChildren(h('div', { class: 'widget-error' }, error.message));
    }
  };
  load();
  return h(
    'div',
    { class: 'panel', style: { 'margin-top': '12px' } },
    h('div', { class: 'panel-head' }, h('h2', null, 'Amazon account'), h('span', { class: 'hint' }, 'Optional · encrypted session')),
    body
  );
}

function drawAccount(body, status, app, reload) {
  const meta = ACCOUNT_LABELS[status.state] || ACCOUNT_LABELS.disconnected;
  const refresh = async () => {
    const next = await api.alexa.account.status();
    drawAccount(body, next, app, reload);
  };
  const actions = h('div', { class: 'widget-actions' });

  if (status.state === 'connected') {
    actions.append(
      h('button', { class: 'primary', onclick: async (event) => {
        const button = event.currentTarget;
        button.disabled = true;
        button.textContent = 'Syncing…';
        try {
          const next = await api.alexa.account.sync();
          drawAccount(body, next, app, reload);
          toast(`${next.deviceCount} Alexa smart-home device${next.deviceCount === 1 ? '' : 's'} synced`, 'ok');
        } catch (error) {
          toast(error.message, 'error');
          button.disabled = false;
          button.textContent = 'Sync devices';
        }
      } }, 'Sync devices'),
      h('button', { class: 'ghost', onclick: async (event) => {
        const button = event.currentTarget;
        button.disabled = true;
        try {
          const next = await api.alexa.account.refresh();
          drawAccount(body, next, app, reload);
          toast('Alexa states refreshed', 'ok');
        } catch (error) {
          toast(error.message, 'error');
          button.disabled = false;
        }
      } }, 'Refresh states'),
      h('button', { class: 'ghost', onclick: async () => {
        try {
          const next = await api.alexa.account.disconnect();
          drawAccount(body, next, app, reload);
          toast('Amazon Alexa session removed', 'ok');
        } catch (error) {
          toast(error.message, 'error');
        }
      } }, 'Disconnect')
    );
  } else if (status.state === 'signin') {
    actions.append(
      h('button', { class: 'primary', onclick: () => openAlexaSignIn(status, (next) => drawAccount(body, next, app, reload)) }, 'Sign in inside Helios'),
      h('button', { class: 'ghost', onclick: async () => {
        try {
          const next = await api.alexa.account.status();
          drawAccount(body, next, app, reload);
          toast(next.state === 'connected' ? 'Amazon account connected' : 'Still waiting for Amazon sign-in', next.state === 'connected' ? 'ok' : '');
        } catch (error) {
          toast(error.message, 'error');
        }
      } }, 'Check status'),
      h('button', { class: 'ghost', onclick: async () => {
        try {
          const next = await api.alexa.account.disconnect();
          drawAccount(body, next, app, reload);
        } catch (error) {
          toast(error.message, 'error');
        }
      } }, 'Cancel')
    );
  } else if (status.state === 'connecting') {
    actions.append(
      h('button', { class: 'ghost', onclick: async () => {
        try {
          const next = await api.alexa.account.status();
          drawAccount(body, next, app, reload);
          toast(next.state === 'connected' ? 'Amazon account connected' : 'Still connecting…');
        } catch (error) {
          toast(error.message, 'error');
        }
      } }, 'Check status'),
      h('button', { class: 'ghost', onclick: async () => {
        try {
          const next = await api.alexa.account.disconnect();
          drawAccount(body, next, app, reload);
        } catch (error) {
          toast(error.message, 'error');
        }
      } }, 'Cancel')
    );
  } else {
    actions.append(
      h('button', { class: 'primary', onclick: () => openAlexaAccountDialog(status, app, (next) => drawAccount(body, next, app, reload)) }, 'Connect Amazon account')
    );
  }

  body.replaceChildren(
    ...[
      h('div', { class: 'widget-actions' }, h('span', { class: `badge ${meta.cls}` }, meta.label), h('span', { class: 'hint' }, status.email || 'No Amazon account connected')),
      h('div', { class: 'hint' }, 'Uses the maintained alexa-remote2 client. Amazon has no public API for controlling another account’s smart-home devices; this bridge may stop working if Amazon changes its private endpoints.'),
      status.lastError ? h('div', { class: 'widget-error' }, status.lastError) : null,
      h(
        'div',
        { class: 'kv' },
        h('span', null, 'Session'),
        h('span', null, status.state === 'connected' ? `encrypted · ${status.deviceCount} device${status.deviceCount === 1 ? '' : 's'}` : 'not active')
      ),
      status.syncedAt ? h('div', { class: 'hint' }, `Last sync ${timeAgo(status.syncedAt)}`) : null,
      actions,
      status.state === 'connected' ? smartHomePanel(status, app, refresh) : null,
    ].filter(Boolean)
  );
}

function openAlexaAccountDialog(status, app, onDone) {
  const email = textInput(status.email || '', { type: 'email', placeholder: 'Amazon account email', autocomplete: 'username' });
  const password = h('input', { type: 'password', placeholder: 'Amazon password', autocomplete: 'current-password' });
  const region = selectInput(status.amazonPage || 'amazon.co.uk', status.regions || [{ value: 'amazon.co.uk', label: 'United Kingdom' }]);
  const note = h('div', { class: 'hint' }, 'The password is sent to Amazon for this sign-in only. Helios does not save it; the resulting session is encrypted with Windows DPAPI. If Amazon asks for a captcha or OTP, its sign-in page opens inside Helios, not in an external browser.');
  let dialog;
  const connect = h('button', { class: 'primary', onclick: async () => {
    if (!email.value.trim() || !password.value) {
      note.textContent = 'Enter the Amazon email and password first.';
      return;
    }
    connect.disabled = true;
    connect.textContent = 'Connecting…';
    try {
      const next = await api.alexa.account.connect({ email: email.value.trim(), password: password.value, amazonPage: region.value });
      password.value = '';
      dialog.close();
      onDone(next);
      if (next.state === 'connected') toast('Amazon Alexa account connected', 'ok');
      else if (next.state === 'signin') {
        toast('Complete Amazon sign-in inside Helios', '');
        openAlexaSignIn(next, onDone);
      } else if (next.state === 'error') toast(next.lastError || 'Amazon sign-in failed', 'error');
      else toast('Amazon sign-in started', '');
    } catch (error) {
      connect.disabled = false;
      connect.textContent = 'Connect';
      note.textContent = error.message;
      toast(error.message, 'error');
    }
  } }, 'Connect');
  dialog = openModal({
    title: 'Connect Amazon Alexa',
    body: h(
      'div',
      { class: 'stack' },
      h('div', { class: 'hint' }, 'This is an unofficial integration. Use it only with your own Amazon account. The session can read and control the smart-home devices already linked to Alexa.'),
      field('Amazon account email', email),
      field('Amazon password', password),
      field('Amazon region', region),
      note
    ),
    footer: h('div', { style: { display: 'flex', gap: '8px' } }, h('button', { class: 'ghost', onclick: () => dialog.close() }, 'Cancel'), connect),
  });
}

function openAlexaSignIn(status, onDone) {
  const proxyUrl = status.proxyUrl;
  if (!proxyUrl) {
    toast('No local Amazon sign-in page is active. Start the connection again.', 'error');
    return;
  }

  const frame = document.createElement('webview');
  frame.className = 'embed alexa-signin-frame';
  frame.setAttribute('partition', 'helios-embed-alexa-signin');
  frame.setAttribute('useragent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');
  frame.setAttribute('src', proxyUrl);
  frame.setAttribute('aria-label', 'Amazon sign-in');

  const frameNote = h('div', { class: 'hint' }, 'Amazon’s sign-in page is embedded below. It stays inside Helios.');
  const otp = textInput('', {
    inputmode: 'numeric',
    autocomplete: 'one-time-code',
    placeholder: 'OTP code',
    maxlength: '12',
  });
  const otpNote = h('div', { class: 'hint' }, 'After Amazon asks for a one-time code, enter it here. It is submitted directly into the sign-in page below.');
  const otpButton = h('button', { class: 'ghost' }, 'Submit OTP');
  const check = async () => {
    try {
      const next = await api.alexa.account.status();
      if (next.state === 'connected') {
        close();
        onDone(next);
        toast('Amazon account connected', 'ok');
      } else {
        frameNote.textContent = next.state === 'error' ? next.lastError || 'Amazon sign-in failed.' : 'Amazon is still waiting for sign-in.';
        onDone(next);
      }
    } catch (error) {
      frameNote.textContent = error.message;
    }
  };

  otpButton.addEventListener('click', async () => {
    const code = String(otp.value || '').replace(/\s+/g, '');
    if (!/^[A-Za-z0-9]{4,12}$/.test(code)) {
      otpNote.textContent = 'Enter the 4–12 character code Amazon sent.';
      return;
    }
    otpButton.disabled = true;
    try {
      const result = await frame.executeJavaScript(
        `(() => {
          const value = ${JSON.stringify(code)};
          const inputs = Array.from(document.querySelectorAll('input'));
          const field = inputs.find((input) => {
            const type = String(input.type || 'text').toLowerCase();
            if (['hidden', 'submit', 'button', 'checkbox', 'radio', 'file', 'image', 'reset'].includes(type)) return false;
            const hint = [input.name, input.id, input.getAttribute('autocomplete'), input.getAttribute('placeholder'), input.getAttribute('aria-label')].join(' ').toLowerCase();
            return /(otp|mfa|one.?time|verification|security.?code)/.test(hint);
          });
          if (!field) return { ok: false, reason: 'otp-field-missing' };
          field.focus();
          field.value = value;
          field.dispatchEvent(new Event('input', { bubbles: true }));
          field.dispatchEvent(new Event('change', { bubbles: true }));
          const form = field.form;
          if (!form) return { ok: false, reason: 'form-missing' };
          const submit = form.querySelector('input[type="submit"], button[type="submit"]');
          if (submit) submit.click();
          else if (typeof form.requestSubmit === 'function') form.requestSubmit();
          else form.submit();
          return { ok: true };
        })()`,
        true
      );
      if (!result || !result.ok) {
        otpNote.textContent = result && result.reason === 'otp-field-missing'
          ? 'Amazon is not showing its OTP field yet. Finish the email/password step in the page below, then try again.'
          : 'The OTP field could not be submitted. Enter the code directly on the page below.';
        return;
      }
      otp.value = '';
      otpNote.textContent = 'OTP submitted. Waiting for Amazon…';
    } catch (error) {
      otpNote.textContent = `Could not submit the OTP: ${error.message}. Enter it on the page below.`;
    } finally {
      otpButton.disabled = false;
    }
  });

  frame.addEventListener('did-fail-load', (event) => {
    if (event.errorCode === -3) return;
    frameNote.textContent = `The Amazon sign-in page failed to load: ${event.errorDescription || 'unknown error'}`;
  });
  frame.addEventListener('will-navigate', (event) => {
    try {
      if (new URL(event.url).origin !== new URL(proxyUrl).origin) {
        event.preventDefault();
        frameNote.textContent = 'Amazon tried to leave the Helios sign-in page. Continue in the page below.';
      }
    } catch {
      event.preventDefault();
    }
  });

  let dialog;
  let poll = null;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    window.clearInterval(poll);
    if (dialog) dialog.close();
  };

  dialog = openModal({
    title: 'Amazon sign-in · inside Helios',
    body: h(
      'div',
      { class: 'stack' },
      h('div', { class: 'hint' }, 'Sign in to the same Amazon account that owns the Alexa devices. The page is served through Helios’s loopback-only sign-in proxy. Do not close this panel until it reports the account connected.'),
      frame,
      frameNote,
      field(
        'OTP code',
        h('div', { style: { display: 'flex', gap: '8px', 'align-items': 'center' } }, otp, otpButton),
        null
      ),
      otpNote
    ),
    footer: h(
      'div',
      { style: { display: 'flex', gap: '8px' } },
      h('button', { class: 'ghost', onclick: close }, 'Close'),
      h('button', { class: 'primary', onclick: check }, 'Check sign-in')
    ),
    onClose: () => {
      if (!closed) {
        closed = true;
        window.clearInterval(poll);
      }
    },
  });

  poll = window.setInterval(async () => {
    if (closed) return;
    try {
      const next = await api.alexa.account.status();
      if (!closed && next.state === 'connected') {
        close();
        onDone(next);
        toast('Amazon account connected', 'ok');
      }
    } catch {
      /* keep the panel open; the user can check manually */
    }
  }, 1500);
}

function alexaIds(value) {
  const parts = Array.isArray(value) ? value : String(value || '').split(/[\s,;]+/);
  return Array.from(new Set(parts.map((entry) => String(entry).trim()).filter(Boolean)));
}

function hsbToHex(color) {
  const hue = (((Number(color && color.hue) || 0) % 360) + 360) % 360 / 360;
  const saturation = Math.max(0, Math.min(1, Number(color && color.saturation) || 0));
  const brightness = Math.max(0, Math.min(1, Number(color && color.brightness) || 0));
  const channel = (offset) => {
    const k = (offset + hue * 6) % 6;
    return Math.round(255 * (brightness - brightness * saturation * Math.max(0, Math.min(k, 4 - k, 1))));
  };
  return `#${[channel(5), channel(3), channel(1)].map((value) => value.toString(16).padStart(2, '0')).join('')}`;
}

async function addAlexaGroupToDashboard(group, onAdded) {
  const dashboard = activeDashboard();
  if (!dashboard) {
    toast('Create a dashboard before adding Alexa groups', 'error');
    return;
  }
  const existing = dashboard.widgets.find((widget) => widget.kind === 'alexa-list');
  const ids = existing ? alexaIds(existing.config && existing.config.groupIds) : [];
  if (ids.includes(group.id)) {
    toast(`${group.name} is already in ${dashboard.name}`, '');
    return;
  }
  try {
    const nextIds = [...new Set([...ids, group.id])];
    const state = existing
      ? await api.widgets.update(dashboard.id, existing.id, { config: { groupIds: nextIds.join(',') } })
      : await api.widgets.add(dashboard.id, {
          kind: 'alexa-list',
          title: 'Alexa devices',
          config: { deviceIds: '', groupIds: nextIds.join(','), showBrightness: true, showColor: true, refreshSec: 15 },
          w: 4,
          h: 5,
        });
    setState(state, 'alexa-dashboard-add');
    toast(`Added the group ${group.name} to ${dashboard.name}`, 'ok');
    if (onAdded) Promise.resolve(onAdded()).catch(() => {});
  } catch (error) {
    toast(error.message, 'error');
  }
}

async function addAlexaDeviceToDashboard(device, onAdded) {
  const dashboard = activeDashboard();
  if (!dashboard) {
    toast('Create a dashboard before adding Alexa devices', 'error');
    return;
  }
  const existing = dashboard.widgets.find((widget) => widget.kind === 'alexa-list');
  const ids = existing ? alexaIds(existing.config && existing.config.deviceIds) : [];
  if (ids.includes(device.id)) {
    toast(`${device.name} is already in ${dashboard.name}`, '');
    return;
  }
  try {
    const nextIds = [...new Set([...ids, device.id])];
    const state = existing
      ? await api.widgets.update(dashboard.id, existing.id, { config: { deviceIds: nextIds.join(',') } })
      : await api.widgets.add(dashboard.id, {
          kind: 'alexa-list',
          title: 'Alexa devices',
          config: { deviceIds: nextIds.join(','), showBrightness: true, showColor: true, refreshSec: 15 },
          w: 4,
          h: 5,
        });
    setState(state, 'alexa-dashboard-add');
    toast(`Added ${device.name} to ${dashboard.name}`, 'ok');
    if (onAdded) Promise.resolve(onAdded()).catch(() => {});
  } catch (error) {
    toast(error.message, 'error');
  }
}

function smartHomePanel(status, app, refresh) {
  void app;
  const noDevices = !status.devices.length;
  const dashboard = activeDashboard();
  const listWidget = dashboard && dashboard.widgets.find((widget) => widget.kind === 'alexa-list');
  const listed = new Set(listWidget ? alexaIds(listWidget.config && listWidget.config.deviceIds) : []);
  const groups = Array.isArray(status.groups) ? status.groups : [];
  const selected = new Set();
  const linkButton = h('button', { class: 'mini-btn', disabled: true, onclick: () => openGroupEditor(null, status, [...selected], refresh) }, 'Link selected');
  const updateSelection = () => {
    linkButton.textContent = selected.size ? `Link selected (${selected.size})` : 'Link selected';
    linkButton.disabled = selected.size < 2;
  };
  const rows = status.devices.map((device) => {
    const controls = h('div', { class: 'widget-actions' });
    const stateCell = h('td', { class: 'mono' });
    const local = { power: device.power, brightness: device.brightness, color: device.color };
    let busy = false;
    const paint = () => {
      stateCell.textContent = [local.power, local.brightness === null || local.brightness === undefined ? '' : `${local.brightness}%`].filter(Boolean).join(' · ') || '—';
      powerOn.classList.toggle('toggled', local.power === 'ON');
      powerOff.classList.toggle('toggled', local.power === 'OFF');
      if (brightnessInput) {
        brightnessInput.value = String(local.brightness === null || local.brightness === undefined ? 50 : local.brightness);
        brightnessLabel.textContent = `${brightnessInput.value}%`;
      }
      if (colorInput) colorInput.value = hsbToHex(local.color);
    };
    const send = async (action, value, optimistic) => {
      if (busy) return;
      busy = true;
      const before = Object.assign({}, local);
      if (optimistic) optimistic();
      paint();
      try {
        const next = await api.alexa.account.command(device.id, action, value);
        const updated = (next.devices || []).find((entry) => entry.id === device.id);
        if (updated) {
          local.power = updated.power;
          local.brightness = updated.brightness;
          local.color = updated.color;
          paint();
        }
        toast(`${device.name}: ${action === 'turnOn' ? 'on' : action === 'turnOff' ? 'off' : action === 'setColor' ? 'colour' : `brightness ${value}%`} requested`, 'ok');
      } catch (error) {
        Object.assign(local, before);
        paint();
        toast(error.message, 'error');
      } finally {
        busy = false;
      }
    };
    const powerOn = h('button', { class: 'mini-btn', onclick: () => send('turnOn', undefined, () => { local.power = 'ON'; }) }, 'On');
    const powerOff = h('button', { class: 'mini-btn', onclick: () => send('turnOff', undefined, () => { local.power = 'OFF'; }) }, 'Off');
    let brightnessInput = null;
    let brightnessLabel = null;
    let colorInput = null;
    if (device.supportsPower) controls.append(powerOn, powerOff);
    if (device.supportsBrightness) {
      brightnessInput = h('input', { type: 'range', min: '1', max: '100', step: '1', value: String(device.brightness === null ? 50 : device.brightness), 'aria-label': `${device.name} brightness` });
      brightnessLabel = h('span', { class: 'hint' }, `${brightnessInput.value}%`);
      brightnessInput.addEventListener('input', () => { brightnessLabel.textContent = `${brightnessInput.value}%`; });
      brightnessInput.addEventListener('change', () => send('setBrightness', Number(brightnessInput.value), () => { local.brightness = Number(brightnessInput.value); }));
      controls.append(brightnessInput, brightnessLabel);
    }
    if (device.supportsColor) {
      colorInput = h('input', { type: 'color', value: hsbToHex(device.color), title: `Set ${device.name} colour`, 'aria-label': `${device.name} colour` });
      colorInput.addEventListener('change', () => {
        const next = { hex: colorInput.value };
        if (brightnessInput) next.brightness = Number(brightnessInput.value);
        send('setColor', next);
      });
      controls.append(colorInput);
    }
    if (device.supportsColor || device.supportsColorTemperature) {
      controls.append(
        h(
          'div',
          { class: 'alexa-white-presets' },
          h(
            'button',
            {
              class: 'mini-btn',
              title: `${device.name}: warm 2700K at 30%`,
              onclick: () => send('setColorTemperature', { kelvin: 2700, brightness: 30, label: 'dim white' }, () => { local.brightness = 30; }),
            },
            'Dim white'
          ),
          h(
            'button',
            {
              class: 'mini-btn',
              title: `${device.name}: cool 6500K at 100%`,
              onclick: () => send('setColorTemperature', { kelvin: 6500, brightness: 100, label: 'brilliant white' }, () => { local.brightness = 100; }),
            },
            'Brilliant white'
          )
        )
      );
    }
    if (!device.supportsPower && !device.supportsBrightness && !device.supportsColor && !device.supportsColorTemperature) {
      controls.append(h('span', { class: 'hint' }, 'No supported controls'));
    }
    const addButton = h(
      'button',
      {
        class: 'mini-btn',
        disabled: !dashboard || listed.has(device.id),
        title: dashboard ? `Add ${device.name} to ${dashboard.name}` : 'Create a dashboard first',
        onclick: () => addAlexaDeviceToDashboard(device, refresh),
      },
      listed.has(device.id) ? 'In dashboard' : 'Add to dashboard'
    );
    controls.append(addButton);
    paint();
    return h(
      'tr',
      null,
      h(
        'td',
        { class: 'alexa-select-cell' },
        h('input', {
          type: 'checkbox',
          'aria-label': `Select ${device.name} for a group`,
          onchange: (event) => {
            if (event.currentTarget.checked) selected.add(device.id);
            else selected.delete(device.id);
            updateSelection();
          },
        })
      ),
      h('td', null, h('strong', null, device.name), h('div', { class: 'hint' }, [device.manufacturer, device.model].filter(Boolean).join(' · ') || '—')),
      h('td', null, h('span', { class: 'badge' }, device.kind || 'device')),
      stateCell,
      h('td', null, controls)
    );
  });
  return h(
    'div',
    { class: 'panel', style: { 'margin-top': '4px', background: 'transparent', 'box-shadow': 'none' } },
    voicePanel(refresh),
    h(
      'div',
      { class: 'alexa-groups-panel' },
      h(
        'div',
        { class: 'panel-head', style: { padding: '8px 0' } },
        h('h2', null, `Groups · ${groups.length}`),
        h('span', { class: 'hint' }, 'One control changes every linked device · speak the group name too')
      ),
      groups.length
        ? h('div', { class: 'alexa-groups' }, ...groups.map((group) => groupCard(group, status, refresh)))
        : h(
            'div',
            { class: 'hint' },
            'No groups yet. Tick two or more devices below and press Link selected — for example Landing 1 and Landing 2 as “Landing”, then say or type “Landing off”.'
          ),
      h('div', { class: 'alexa-link-toolbar' }, h('span', { class: 'hint' }, 'Link devices with the checkboxes below'), linkButton)
    ),
    h(
      'div',
      { class: 'panel-head', style: { padding: '8px 0' } },
      h('h2', null, `Alexa smart-home devices · ${status.devices.length}`),
      h('span', { class: 'hint' }, dashboard ? `Add sends to ${dashboard.name} · actions use Amazon’s Alexa cloud` : 'Create a dashboard to use Add to dashboard')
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
          h('th', { class: 'alexa-select-cell' }, ''),
          h('th', null, 'Device'),
          h('th', null, 'Type'),
          h('th', null, 'State'),
          h('th', null, 'Control')
        )
      ),
      h(
        'tbody',
        null,
        ...(rows.length
          ? rows
          : [
              h(
                'tr',
                null,
                h(
                  'td',
                  { colspan: '5' },
                  h('div', { class: 'hint' }, noDevices ? 'No Alexa smart-home devices returned. Press Sync devices — Alexa may need a moment after account linking.' : 'No devices.')
                )
              ),
            ])
      )
    )
  );
}

function voicePanel(refresh) {
  const input = textInput('', {
    placeholder: 'Say or type “Landing off”, “set Dining blue”, “dim Landing to 30”, “all off”',
    'aria-label': 'Alexa voice command',
  });
  const statusLine = h('div', { class: 'hint alexa-voice-status' });
  const note = h(
    'div',
    { class: 'hint' },
    'Understands on, off, brightness, colour and white (dim white / brilliant white) for one device, a group, or all devices. Speech tries the browser engine, then the local Windows recogniser; typing the same phrase always works.'
  );
  let busy = false;
  const runButton = h('button', { class: 'primary' }, 'Send');
  const run = async (text) => {
    const command = String(text || input.value || '').trim();
    if (!command || busy) return;
    busy = true;
    runButton.disabled = true;
    statusLine.classList.remove('widget-error');
    statusLine.textContent = `Sending “${command}”…`;
    try {
      const next = await api.alexa.voice(command);
      const info = next.voice || {};
      statusLine.textContent = info.summary || 'Command sent';
      toast(info.summary || 'Command sent', info.ok ? 'ok' : 'error');
      refresh();
    } catch (error) {
      statusLine.textContent = error.message;
      statusLine.classList.add('widget-error');
      toast(error.message, 'error');
    } finally {
      busy = false;
      runButton.disabled = false;
    }
  };
  runButton.addEventListener('click', () => run());
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') run();
  });

  let listening = false;
  const listenLocally = async () => {
    if (listening) return;
    listening = true;
    statusLine.classList.remove('widget-error');
    statusLine.textContent = 'Listening… speak now';
    try {
      const result = await api.alexa.listen();
      const transcript = result && result.transcript ? String(result.transcript).trim() : '';
      if (!transcript) {
        statusLine.textContent = 'No speech was heard — press Speak and try again.';
        return;
      }
      input.value = transcript;
      await run(transcript);
    } catch (error) {
      statusLine.textContent = `${error.message} You can type the command instead.`;
      statusLine.classList.add('widget-error');
      toast(error.message, 'error');
    } finally {
      listening = false;
    }
  };
  const speak = h('button', { class: 'mini-btn', type: 'button', title: 'Speak an Alexa command' }, 'Speak');
  speak.addEventListener('click', () => {
    const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Recognition) {
      listenLocally();
      return;
    }
    let recognition;
    try {
      recognition = new Recognition();
    } catch {
      listenLocally();
      return;
    }
    recognition.lang = 'en-GB';
    recognition.interimResults = false;
    recognition.maxAlternatives = 1;
    statusLine.classList.remove('widget-error');
    statusLine.textContent = 'Listening…';
    recognition.onresult = (event) => {
      const result = event.results && event.results[0] && event.results[0][0];
      const transcript = result ? result.transcript : '';
      input.value = transcript;
      run(transcript);
    };
    recognition.onerror = (event) => {
      if (event && event.error === 'not-allowed') {
        statusLine.textContent = 'Microphone permission was refused — type the command instead.';
        return;
      }
      listenLocally();
    };
    try {
      recognition.start();
    } catch {
      listenLocally();
    }
  });

  return h(
    'div',
    { class: 'alexa-voice-panel' },
    h(
      'div',
      { class: 'panel-head', style: { padding: '8px 0' } },
      h('h2', null, 'Voice control'),
      h('span', { class: 'hint' }, 'Every device · groups · all devices')
    ),
    h('div', { class: 'alexa-voice-bar' }, input, runButton, speak),
    statusLine,
    note
  );
}

function groupCard(group, status, refresh) {
  const members = group.members || [];
  const memberText = members.length ? members.map((member) => member.name).join(' + ') : 'No synced members';
  const missing = Number(group.missing) || 0;
  const power = String(group.power || 'UNKNOWN');
  const stateLabel = power === 'ON' ? 'On' : power === 'OFF' ? 'Off' : power === 'MIXED' ? 'Mixed' : 'Unknown';
  const stateClass = power === 'ON' ? 'online' : power === 'OFF' ? 'offline' : 'warn';
  let busy = false;

  const send = async (action, value) => {
    if (busy) return;
    busy = true;
    try {
      const next = await api.alexa.groups.command(group.id, action, value);
      const info = next.groupCommand;
      toast(info && info.summary ? info.summary : `${group.name} updated`, info && info.ok ? 'ok' : 'error');
      refresh();
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      busy = false;
    }
  };

  const controls = h('div', { class: 'alexa-group-controls' });
  if (group.supportsPower) {
    controls.append(
      h('button', { class: `mini-btn${power === 'ON' ? ' toggled' : ''}`, onclick: () => send('turnOn') }, 'On'),
      h('button', { class: `mini-btn${power === 'OFF' ? ' toggled' : ''}`, onclick: () => send('turnOff') }, 'Off')
    );
  }
  if (group.supportsBrightness) {
    const brightness = h('input', {
      type: 'range',
      min: '1',
      max: '100',
      step: '1',
      value: String(group.brightness === null || group.brightness === undefined ? 50 : group.brightness),
      'aria-label': `${group.name} brightness`,
    });
    const label = h('span', { class: 'alexa-inline-value' }, `${brightness.value}%`);
    brightness.addEventListener('input', () => {
      label.textContent = `${brightness.value}%`;
    });
    brightness.addEventListener('change', () => send('setBrightness', Number(brightness.value)));
    controls.append(h('label', { class: 'alexa-control-line' }, h('span', { class: 'hint' }, 'Brightness'), brightness, label));
  }
  if (group.supportsColor) {
    const colour = h('input', {
      type: 'color',
      value: hsbToHex(group.color),
      title: `Set ${group.name} colour`,
      'aria-label': `${group.name} colour`,
    });
    colour.addEventListener('change', () => {
      const next = { hex: colour.value };
      if (group.supportsBrightness && group.brightness !== null && group.brightness !== undefined) {
        next.brightness = group.brightness;
      }
      send('setColor', next);
    });
    controls.append(h('label', { class: 'alexa-control-line' }, h('span', { class: 'hint' }, 'Colour'), colour));
  }
  if (group.supportsColor || group.supportsColorTemperature) {
    controls.append(
      h(
        'div',
        { class: 'alexa-white-presets' },
        h(
          'button',
          { class: 'mini-btn', title: `${group.name}: warm 2700K at 30%`, onclick: () => send('setColorTemperature', { kelvin: 2700, brightness: 30, label: 'dim white' }) },
          'Dim white'
        ),
        h(
          'button',
          { class: 'mini-btn', title: `${group.name}: cool 6500K at 100%`, onclick: () => send('setColorTemperature', { kelvin: 6500, brightness: 100, label: 'brilliant white' }) },
          'Brilliant white'
        )
      )
    );
  }

  const dashboard = activeDashboard();
  const listWidget = dashboard && dashboard.widgets.find((widget) => widget.kind === 'alexa-list');
  const listed = new Set(listWidget ? alexaIds(listWidget.config && listWidget.config.groupIds) : []);
  const addToDashboard = h(
    'button',
    {
      class: 'mini-btn',
      disabled: !dashboard || listed.has(group.id),
      title: dashboard ? `Add ${group.name} to ${dashboard.name}` : 'Create a dashboard first',
      onclick: () => addAlexaGroupToDashboard(group, refresh),
    },
    !dashboard ? 'Add to dashboard' : listed.has(group.id) ? 'In dashboard' : 'Add to dashboard'
  );
  const edit = h('button', { class: 'mini-btn', onclick: () => openGroupEditor(group, status, group.deviceIds, refresh) }, 'Edit');
  const unlink = h(
    'button',
    {
      class: 'mini-btn',
      onclick: async () => {
        const ok = await confirmDialog(`Unlink “${group.name}”? The devices stay connected to Alexa; only the group is removed.`, {
          title: 'Unlink group',
          okLabel: 'Unlink',
        });
        if (!ok) return;
        try {
          await api.alexa.groups.remove(group.id);
          toast(`Removed the group “${group.name}”`, 'ok');
          refresh();
        } catch (error) {
          toast(error.message, 'error');
        }
      },
    },
    'Unlink'
  );

  return h(
    'div',
    { class: `alexa-group-card ${power === 'ON' ? 'is-on' : power === 'OFF' ? 'is-off' : 'is-unknown'}` },
    h(
      'div',
      { class: 'alexa-device-top' },
      h('span', { class: `dot ${stateClass}` }),
      h('div', { class: 'alexa-device-meta' }, h('strong', null, group.name), h('div', { class: 'hint' }, memberText), missing ? h('div', { class: 'hint' }, `${missing} linked device${missing === 1 ? '' : 's'} missing from the sync`) : null),
      h('span', { class: `badge ${stateClass}` }, stateLabel)
    ),
    controls,
    h('div', { class: 'alexa-group-actions' }, addToDashboard, edit, unlink)
  );
}

function suggestGroupName(names) {
  const cleaned = names
    .map((name) =>
      String(name || '')
        .replace(/\s+\d+$/, '')
        .replace(/\s+(?:light|lights|lamp|lamps|device|devices)$/i, '')
        .trim()
    )
    .filter(Boolean);
  if (!cleaned.length) return '';
  const first = cleaned[0];
  return cleaned.every((name) => name.toLowerCase() === first.toLowerCase()) ? first : '';
}

function openGroupEditor(group, status, preselect, refresh) {
  const devices = (status && status.devices) || [];
  const chosen = new Set(group ? group.deviceIds : preselect || []);
  const suggested = suggestGroupName(devices.filter((device) => chosen.has(device.id)).map((device) => device.name));
  const name = textInput(group ? group.name : suggested, { placeholder: 'Group name, e.g. Landing' });
  const note = h('div', { class: 'hint' }, 'The group name is what you say: “Landing off”, “set Dining blue”.');
  const picker = h(
    'div',
    { class: 'stack alexa-group-picker' },
    ...devices.map((device) => {
      const box = h('input', { type: 'checkbox', checked: chosen.has(device.id) });
      box.addEventListener('change', () => {
        if (box.checked) chosen.add(device.id);
        else chosen.delete(device.id);
      });
      return h(
        'label',
        { class: 'check' },
        box,
        h(
          'span',
          null,
          device.name,
          h('span', { class: 'hint' }, ` · ${[device.kind, device.model].filter(Boolean).join(' · ') || 'Alexa device'}`)
        )
      );
    })
  );
  let dialog;
  const save = h(
    'button',
    {
      class: 'primary',
      onclick: async () => {
        save.disabled = true;
        try {
          await api.alexa.groups.save({ id: group ? group.id : undefined, name: name.value, deviceIds: [...chosen] });
          dialog.close();
          toast(group ? `Saved the group “${name.value.trim()}”` : `Linked ${chosen.size} devices as “${name.value.trim()}”`, 'ok');
          refresh();
        } catch (error) {
          save.disabled = false;
          note.textContent = error.message;
          note.classList.add('widget-error');
        }
      },
    },
    group ? 'Save group' : 'Link devices'
  );
  dialog = openModal({
    title: group ? `Edit ${group.name}` : 'Link Alexa devices into a group',
    body: h(
      'div',
      { class: 'stack' },
      field('Group name', name),
      h('div', { class: 'section-title' }, 'Devices in this group'),
      picker,
      note
    ),
    footer: h(
      'div',
      { style: { display: 'flex', gap: '8px' } },
      h('button', { class: 'ghost', onclick: () => dialog.close() }, 'Cancel'),
      save
    ),
  });
}

