/* Widget framework.
   Every widget returns { el, destroy } and cleans up its own timers and
   subscriptions. Unknown kinds render a safe placeholder rather than throwing,
   so an imported dashboard can never break the console. */
import { h, formatNumber, timeAgo, truncate, relativeStatus, severityClass } from './util.js';
import { openModal } from './ui.js';

function themeColor(name, fallback) {
  const value = getComputedStyle(document.documentElement).getPropertyValue(`--${name}`).trim();
  return value || fallback;
}

function alexaIds(value) {
  const parts = Array.isArray(value) ? value : String(value || '').split(/[\s,;]+/);
  return Array.from(new Set(parts.map((entry) => String(entry).trim()).filter(Boolean)));
}

function hsbToHex(color) {
  const hue = ((((Number(color && color.hue) || 0) % 360) + 360) % 360) / 360;
  const saturation = Math.max(0, Math.min(1, Number(color && color.saturation) || 0));
  const brightness = Math.max(0, Math.min(1, Number(color && color.brightness) || 0));
  const channel = (offset) => {
    const k = (offset + hue * 6) % 6;
    return Math.round(255 * (brightness - brightness * saturation * Math.max(0, Math.min(k, 4 - k, 1))));
  };
  return `#${[channel(5), channel(3), channel(1)].map((value) => value.toString(16).padStart(2, '0')).join('')}`;
}

function poll(fn, ms) {
  let stopped = false;
  let timer = null;
  const run = async () => {
    if (stopped) return;
    try {
      await fn();
    } catch {
      /* widget-level error is rendered by fn */
    }
    const delay = typeof ms === 'function' ? Number(ms()) : Number(ms);
    if (!stopped) timer = setTimeout(run, Math.max(0, Number.isFinite(delay) ? delay : 0));
  };
  timer = setTimeout(run, 40);
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}

function sparkline(series, options) {
  const opts = options || {};
  const width = 240;
  const height = 70;
  const values = (series || []).map((point) => Number(point.v)).filter((value) => Number.isFinite(value));
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.classList.add('chart-svg');
  if (values.length < 2) {
    const text = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    text.setAttribute('x', '8');
    text.setAttribute('y', '38');
    text.setAttribute('fill', 'currentColor');
    text.setAttribute('font-size', '10');
    text.setAttribute('opacity', '0.55');
    text.textContent = 'collecting…';
    svg.append(text);
    return svg;
  }
  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = max - min || 1;
  const step = width / (values.length - 1);
  const points = values.map((value, index) => [index * step, height - 4 - ((value - min) / range) * (height - 10)]);
  const line = points.map(([x, y], index) => `${index === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const area = `${line} L${width},${height} L0,${height} Z`;
  const defs = document.createElementNS('http://www.w3.org/2000/svg', 'defs');
  const gradient = document.createElementNS('http://www.w3.org/2000/svg', 'linearGradient');
  gradient.setAttribute('id', `g-${opts.id || 'x'}`);
  gradient.setAttribute('x1', '0');
  gradient.setAttribute('y1', '0');
  gradient.setAttribute('x2', '0');
  gradient.setAttribute('y2', '1');
  const chartColor = opts.color || themeColor('accent', '#e8b35b');
  const stop1 = document.createElementNS('http://www.w3.org/2000/svg', 'stop');
  stop1.setAttribute('offset', '0%');
  stop1.style.stopColor = chartColor;
  stop1.setAttribute('stop-opacity', '0.35');
  const stop2 = document.createElementNS('http://www.w3.org/2000/svg', 'stop');
  stop2.setAttribute('offset', '100%');
  stop2.style.stopColor = chartColor;
  stop2.setAttribute('stop-opacity', '0');
  gradient.append(stop1, stop2);
  defs.append(gradient);
  const areaPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  areaPath.setAttribute('d', area);
  areaPath.setAttribute('fill', `url(#${gradient.id})`);
  const linePath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  linePath.setAttribute('d', line);
  linePath.setAttribute('fill', 'none');
  linePath.style.stroke = chartColor;
  linePath.setAttribute('stroke-width', '1.6');
  linePath.setAttribute('vector-effect', 'non-scaling-stroke');
  svg.append(defs, areaPath, linePath);
  return svg;
}

function barChart(series, options) {
  const opts = options || {};
  const values = (series || []).map((point) => Number(point.v)).filter((value) => Number.isFinite(value)).slice(-40);
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 240 70');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.classList.add('chart-svg');
  if (!values.length) return svg;
  const max = Math.max(...values, 1);
  const barWidth = 240 / values.length;
  values.forEach((value, index) => {
    const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    const height = Math.max(1, (value / max) * 62);
    rect.setAttribute('x', String(index * barWidth + 0.6));
    rect.setAttribute('y', String(66 - height));
    rect.setAttribute('width', String(Math.max(1, barWidth - 1.2)));
    rect.setAttribute('height', String(height));
    rect.style.fill = opts.color || themeColor('accent', '#e8b35b');
    rect.setAttribute('opacity', '0.75');
    svg.append(rect);
  });
  return svg;
}

function gaugeSvg(value, min, max, warn, crit) {
  const size = 120;
  const radius = 48;
  const circumference = 2 * Math.PI * radius;
  const ratio = Math.max(0, Math.min(1, (Number(value) - min) / (max - min || 1)));
  const colour =
    crit !== null && value >= crit
      ? themeColor('danger', '#f08080')
      : warn !== null && value >= warn
        ? themeColor('warning', '#f2a65a')
        : themeColor('accent', '#e8b35b');
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
  svg.style.width = '100%';
  svg.style.maxWidth = '120px';
  svg.style.margin = '0 auto';
  const track = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
  track.setAttribute('cx', String(size / 2));
  track.setAttribute('cy', String(size / 2));
  track.setAttribute('r', String(radius));
  track.setAttribute('fill', 'none');
  track.style.stroke = 'var(--surface-hover)';
  track.setAttribute('stroke-width', '8');
  const arc = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
  arc.setAttribute('cx', String(size / 2));
  arc.setAttribute('cy', String(size / 2));
  arc.setAttribute('r', String(radius));
  arc.setAttribute('fill', 'none');
  arc.style.stroke = colour;
  arc.setAttribute('stroke-width', '8');
  arc.setAttribute('stroke-linecap', 'round');
  arc.setAttribute('stroke-dasharray', `${circumference * ratio} ${circumference}`);
  arc.setAttribute('transform', `rotate(-90 ${size / 2} ${size / 2})`);
  const label = document.createElementNS('http://www.w3.org/2000/svg', 'text');
  label.setAttribute('x', String(size / 2));
  label.setAttribute('y', String(size / 2 + 6));
  label.setAttribute('text-anchor', 'middle');
  label.setAttribute('fill', 'currentColor');
  label.setAttribute('font-size', '20');
  label.setAttribute('font-family', 'monospace');
  label.textContent = Number.isFinite(Number(value)) ? formatNumber(value, 0) : '—';
  svg.append(track, arc, label);
  return svg;
}


function embedWebview(url, label) {
  const view = document.createElement('webview');
  view.className = 'embed';
  let host = 'default';
  try {
    host = new URL(url).hostname.replace(/[^a-z0-9.-]/gi, '_');
  } catch {
    /* invalid URL handled by caller */
  }
  view.setAttribute('partition', `persist:helios-embed-${host}`);
  view.setAttribute('src', url);
  view.setAttribute('allowpopups', 'false');
  view.setAttribute('aria-label', label || url);
  return view;
}

/* Shared by the camera view, the generic embed and the Helios Control tile. */
function embedTile(widget, ctx, fallbackUrl) {
  const config = widget.config || {};
  const url = config.url || fallbackUrl || '';
  if (!url) return { el: ctx.notConfigured('Set the URL to embed in Widget Studio'), destroy() {} };
  let view;
  try {
    view = embedWebview(url, config.label);
  } catch (error) {
    return { el: h('div', { class: 'widget-error' }, error.message), destroy() {} };
  }
  const reloadMinutes = Number(config.reloadMinutes) || 0;
  const timer = reloadMinutes > 0 ? setInterval(() => view.reload(), reloadMinutes * 60000) : null;
  return {
    el: view,
    destroy() {
      if (timer) clearInterval(timer);
      view.remove();
    },
  };
}

/* --------------------------------------------------------------- renderers */

/* Launch an app from the installed list instead of typing a package name: a
   Fire TV package id is impossible to remember from the sofa. */
function openAppPicker(device, ctx) {
  return new Promise((resolve) => {
    let settled = false;
    let dialog = null;
    let apps = [];
    let picked = '';
    let filter = '';
    const statusLine = h('div', { class: 'hint' }, 'Reading the installed apps…');
    const search = h('input', { type: 'search', placeholder: 'Find an app', 'aria-label': 'Find an app' });
    const listHost = h('div', { class: 'stack', style: { 'max-height': '320px', overflow: 'auto', gap: '2px' } });
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (dialog) dialog.close();
      resolve(value);
    };
    const draw = () => {
      const needle = filter.toLowerCase();
      const visible = apps.filter(
        (app) => !needle || app.label.toLowerCase().includes(needle) || app.id.toLowerCase().includes(needle)
      );
      listHost.replaceChildren();
      for (const app of visible.slice(0, 80)) {
        listHost.append(
          h(
            'button',
            {
              type: 'button',
              class: `app-row ${app.id === picked ? 'active' : ''}`,
              onclick: () => {
                picked = app.id;
                draw();
              },
              ondblclick: () => finish({ package: app.id }),
            },
            h('span', null, app.label),
            h('span', { class: 'hint' }, app.id)
          )
        );
      }
      if (!visible.length) listHost.append(h('div', { class: 'hint' }, 'No app matches that name.'));
    };
    draw();
    dialog = openModal({
      title: `Launch an app · ${device.name}`,
      body: h('div', { class: 'stack' }, search, statusLine, listHost),
      footer: h(
        'div',
        { style: { display: 'flex', gap: '8px' } },
        h('button', { class: 'ghost', onclick: () => finish(null) }, 'Cancel'),
        h(
          'button',
          { class: 'primary', onclick: () => picked && finish({ package: picked }) },
          'Launch app'
        )
      ),
      onClose: () => finish(null),
    });
    search.addEventListener('input', () => {
      filter = search.value.trim();
      draw();
    });
    ctx.api.devices
      .apps(device.id)
      .then((result) => {
        if (settled) return;
        if (result && result.ok && result.apps.length) {
          apps = result.apps.slice();
          statusLine.textContent = `${result.apps.length} apps · ${
            result.source === 'leanback' ? 'Fire TV launcher' : result.source === 'launcher' ? 'launcher apps' : 'installed apps'
          }`;
        } else {
          statusLine.textContent = (result && result.error) || 'The device listed no apps. Check ADB authorisation first.';
        }
        draw();
      })
      .catch((error) => {
        if (settled) return;
        statusLine.textContent = error.message;
        draw();
      });
  });
}

const RENDERERS = {
  status(body, widget, ctx) {
    const device = ctx.device(widget.deviceId);
    if (!device) return { el: ctx.notConfigured('Select a device for this widget'), destroy() {} };
    const badge = h('span', { class: 'badge unknown' }, 'unknown');
    const updated = h('div', { class: 'kv' }, h('span', 'Last check'), h('span', '—'));
    const pluginLine = h('div', { class: 'kv' }, h('span', 'Plugin'), h('span', device.pluginId || '—'));
    const latency = h('div', { class: 'kv' }, h('span', 'Latency'), h('span', '—'));
    const errorLine = h('div', { class: 'widget-error' });
    const el = h(
      'div',
      { style: { display: 'flex', 'flex-direction': 'column', gap: '6px', height: '100%' } },
      h('div', { style: { display: 'flex', 'align-items': 'center', gap: '8px' } }, h('span', { class: 'dot' }), h('strong', { style: { 'font-size': '13px' } }, device.name), badge),
      pluginLine,
      latency,
      updated,
      errorLine
    );
    function render(entry) {
      const status = relativeStatus(entry);
      badge.className = `badge ${status.cls}`;
      badge.textContent = status.label;
      latency.lastChild.textContent = entry && entry.latencyMs !== null && entry.latencyMs !== undefined ? `${entry.latencyMs} ms` : '—';
      updated.lastChild.textContent = entry && entry.checkedAt ? timeAgo(entry.checkedAt) : 'never';
      latency.classList.toggle('hidden', widget.config.showLatency === false);
      pluginLine.classList.toggle('hidden', widget.config.showPlugin === false);
      errorLine.textContent = entry && entry.error ? truncate(entry.error, 90) : '';
      el.querySelector('.dot').className = `dot ${status.cls}`;
    }
    render(ctx.status(widget.deviceId));
    const unsubscribe = ctx.onTelemetry((entry) => {
      if (entry && entry.deviceId === widget.deviceId) render(entry);
    });
    return { el, destroy: unsubscribe };
  },

  'device-control'(body, widget, ctx) {
    const device = ctx.device(widget.deviceId);
    if (!device) return { el: ctx.notConfigured('Select a device to control'), destroy() {} };
    const plugin = ctx.plugin(device.pluginId);
    const caps = (plugin && plugin.capabilities) || [];
    if (!caps.length) return { el: h('div', { class: 'widget-error' }, 'This plugin has no commands.'), destroy() {} };
    const stateLine = h('div', { class: 'kv' }, h('span', 'State'), h('span', '—'));
    const setupLine = h('div', { class: 'hint' });
    const actions = h('div', { class: 'widget-actions' });
    const result = h('div', { class: 'hint' });
    for (const cap of caps) {
      if (cap.id === 'check') continue;
      actions.append(
        h(
          'button',
          {
            class: `mini-btn ${cap.destructive ? 'danger' : ''}`,
            title: cap.destructive ? 'Destructive — confirmation required' : cap.label,
            onclick: async () => {
              if (cap.id === 'launch-app') {
                const args = await openAppPicker(device, ctx);
                if (!args) return;
                await ctx.runCommand(device.id, cap.id, args);
              } else if (cap.args && cap.args.length) {
                const args = await ctx.promptArgs(device, cap);
                if (!args) return;
                await ctx.runCommand(device.id, cap.id, args);
              } else {
                await ctx.runCommand(device.id, cap.id, {});
              }
            },
          },
          cap.label
        )
      );
    }
    const el = h('div', { class: 'stack', style: { gap: '8px' } }, stateLine, setupLine, actions, result);
    if (widget.config.layout === 'compact') {
      el.insertBefore(h('div', null, h('strong', null, device.name)), stateLine);
    } else {
      el.prepend(h('div', { class: 'kv' }, h('span', 'Device'), h('span', device.name)));
    }
    function render(entry) {
      if (!entry) return;
      const state = entry.state || {};
      const parts = [];
      if (state.power) parts.push(String(state.power));
      if (state.volume !== undefined && state.volume !== null) parts.push(`vol ${state.volume}`);
      if (state.currentApp) parts.push(String(state.currentApp));
      if (state.lightsOn !== undefined) parts.push(`${state.lightsOn} lights on`);
      const reachable = Boolean(entry.reachable || entry.needsSetup);
      stateLine.lastChild.textContent = parts.length
        ? truncate(parts.join(' · '), 46)
        : entry.ok
          ? 'reachable'
          : reachable
            ? 'online · setup needed'
            : 'offline';
      setupLine.textContent = entry.reachable && !entry.ok ? truncate(entry.setupHint || entry.error || '', 120) : '';
    }
    render(ctx.status(device.id));
    const unsubscribe = ctx.onTelemetry((entry) => {
      if (entry && entry.deviceId === device.id) render(entry);
    });
    return { el, destroy: unsubscribe };
  },

  firetv(body, widget, ctx) {
    const device = ctx.device(widget.deviceId);
    if (!device) return { el: ctx.notConfigured('Attach the Fire TV device to this tile'), destroy() {} };
    const image = h('img', { class: 'firetv-frame', alt: `${device.name} screen`, draggable: 'false' });
    const screenNote = h('div', { class: 'hint' }, 'Capturing the screen…');
    const blankHint = h('div', { class: 'firetv-blank', hidden: true });
    const showingLine = h('div', { class: 'hint firetv-showing' }, 'Showing: …');
    const statusLine = h('div', { class: 'hint' });
    const appsSelect = h('select', { class: 'firetv-apps', 'aria-label': 'Installed apps' }, h('option', { value: '' }, 'Apps…'));
    const appsButton = h('button', { type: 'button', class: 'mini-btn', title: 'Read the app list again' }, 'Apps');
    const launchButton = h('button', { type: 'button', class: 'primary mini-btn' }, 'Launch');
    const pauseButton = h('button', { type: 'button', class: 'mini-btn', title: 'Pause or resume the screen capture' }, 'Pause');
    const snapshotButton = h('button', { type: 'button', class: 'mini-btn', title: 'Save this frame as a PNG in data/screenshots' }, 'Snapshot');
    const screenHost = h('div', { class: 'firetv-screen' }, image, blankHint, screenNote);
    const pad = h(
      'div',
      { class: 'firetv-pad' },
      ...[['up', 'pad-up', '▲'], ['left', 'pad-left', '◀'], ['enter', 'pad-ok', 'OK'], ['right', 'pad-right', '▶'], ['down', 'pad-down', '▼']].map(
        ([id, className, label]) =>
          h(
            'button',
            {
              type: 'button',
              class: className,
              title: id === 'enter' ? 'Select' : `D-pad ${id}`,
              onclick: () => press(id),
            },
            label
          )
      )
    );
    const keys = h('div', { class: 'widget-actions' });
    for (const [id, label] of [
      ['wake', 'Wake'],
      ['back', 'Back'],
      ['home', 'Home'],
      ['play-pause', 'Play'],
      ['volume-down', 'Vol −'],
      ['volume-up', 'Vol +'],
      ['mute', 'Mute'],
    ]) {
      keys.append(h('button', { type: 'button', class: 'mini-btn', onclick: () => press(id) }, label));
    }
    const appsRow = h('div', { class: 'firetv-apps-row' }, appsSelect, appsButton, launchButton);
    const el = h(
      'div',
      { class: 'stack firetv', style: { height: '100%', gap: '8px' } },
      screenHost,
      h(
        'div',
        { class: 'firetv-controls' },
        pad,
        h('div', { class: 'stack', style: { gap: '6px' } }, showingLine, keys, widget.config.showApps === false ? null : appsRow)
      ),
      h(
        'div',
        { style: { display: 'flex', 'justify-content': 'space-between', 'align-items': 'center', gap: '8px' } },
        statusLine,
        h('div', { style: { display: 'flex', gap: '6px', 'flex-shrink': '0' } }, snapshotButton, pauseButton)
      )
    );

    async function press(id) {
      const result = await ctx.runCommand(device.id, id, {});
      if (result && result.ok) statusLine.textContent = `${id} sent · ${timeAgo(new Date().toISOString())}`;
      else if (result) statusLine.textContent = truncate(result.error || 'Command failed', 80);
    }

    /* What the TV says it is showing. A black frame next to "HDMI input" is a
       pass-through with nothing on it, not a broken capture. */
    function paintShowing() {
      const entry = ctx.status(device.id) || {};
      const state = entry.state || {};
      const showing = state.currentApp ? String(state.currentApp) : '';
      showingLine.textContent = showing ? `Showing: ${showing}` : 'Showing: not reported yet';
      showingLine.title = showing;
      if (!blankHint.hidden) {
        blankHint.textContent = showing
          ? `The frame is black — the TV is showing ${showing}. Press Home to leave it.`
          : 'The frame is black — the TV screen may be off. Press Wake.';
      }
    }

    let apps = [];
    async function loadApps() {
      appsButton.disabled = true;
      statusLine.textContent = 'Reading the installed apps…';
      try {
        const result = await ctx.api.devices.apps(device.id);
        if (!result || !result.ok) {
          statusLine.textContent = truncate((result && result.error) || 'The app list could not be read', 90);
          return;
        }
        apps = result.apps || [];
        appsSelect.replaceChildren(...apps.map((app) => h('option', { value: app.id }, app.label)));
        statusLine.textContent = `${apps.length} apps · ${result.source === 'leanback' ? 'Fire TV launcher' : result.source === 'launcher' ? 'launcher' : 'installed'}`;
      } catch (error) {
        statusLine.textContent = truncate(error.message, 90);
      } finally {
        appsButton.disabled = false;
      }
    }

    appsButton.addEventListener('click', () => loadApps());
    launchButton.addEventListener('click', async () => {
      const pkg = appsSelect.value;
      if (!pkg) {
        statusLine.textContent = 'Choose an app first, then Launch.';
        return;
      }
      const result = await ctx.runCommand(device.id, 'launch-app', { package: pkg });
      statusLine.textContent = result && result.ok
        ? `Launching ${appsSelect.options[appsSelect.selectedIndex].textContent}…`
        : truncate((result && result.error) || 'Launch failed', 90);
    });

    let stopped = false;
    let paused = false;
    let busy = false;
    let timer = null;
    const interval = Math.max(2, Math.min(30, Number(widget.config.refreshSec) || 3)) * 1000;
    async function capture() {
      if (stopped || busy) return;
      busy = true;
      try {
        const result = await ctx.api.devices.screen(device.id);
        if (stopped) return;
        if (result && result.ok) {
          image.src = result.image;
          screenNote.textContent = `${result.ms} ms · ${result.width}×${result.height}${result.blank ? ' · black' : ''}`;
          blankHint.hidden = !result.blank;
          paintShowing();
        } else if (!image.src) {
          screenNote.textContent = truncate((result && result.error) || 'Screen capture failed', 90);
        }
        /* A capture cancelled by a control press keeps the last frame. */
      } catch (error) {
        if (!stopped && !image.src) screenNote.textContent = truncate(error.message, 90);
      } finally {
        busy = false;
        if (!stopped && !paused) timer = setTimeout(capture, interval);
      }
    }
    snapshotButton.addEventListener('click', async () => {
      snapshotButton.disabled = true;
      try {
        const result = await ctx.api.devices.snapshot(device.id);
        if (result && result.ok) {
          statusLine.textContent = `Saved ${result.file}`;
          ctx.toast(`Snapshot saved to ${result.file}`, 'ok');
        } else {
          statusLine.textContent = truncate((result && result.error) || 'Snapshot failed', 120);
          ctx.toast((result && result.error) || 'Snapshot failed', result && result.blank ? 'warn' : 'error');
        }
      } catch (error) {
        statusLine.textContent = truncate(error.message, 120);
        ctx.toast(error.message, 'error');
      } finally {
        snapshotButton.disabled = false;
      }
    });

    pauseButton.addEventListener('click', () => {
      paused = !paused;
      pauseButton.textContent = paused ? 'Resume' : 'Pause';
      if (!paused) capture();
    });

    paintShowing();
    const unsubscribe = ctx.onTelemetry((entry) => {
      if (entry && entry.deviceId === device.id) paintShowing();
    });
    // The screen first: the app list costs three more ADB calls, and a key
    // press has to answer at once.
    (async () => {
      await capture();
      if (!stopped && widget.config.showApps !== false) await loadApps();
    })();
    return {
      el,
      destroy() {
        stopped = true;
        unsubscribe();
        if (timer) clearTimeout(timer);
        timer = null;
      },
    };
  },

  'alexa-list'(body, widget, ctx) {
    let order = alexaIds(widget.config.deviceIds);
    let groupOrder = alexaIds(widget.config.groupIds);
    const canManage = Boolean(ctx.dashboardId);
    const canReorder = canManage && order.length > 1;
    const columnValue = ['auto', '1', '2', '3'].includes(String(widget.config.columns)) ? String(widget.config.columns) : 'auto';
    const list = h('div', { class: 'alexa-device-list' });
    list.dataset.columns = columnValue;
    const groupsWrap = h('div', { class: 'alexa-device-groups' });
    const emptyHint = h('div', { class: 'hint alexa-device-empty' }, 'No devices or groups on this tile. Add them from Alexa → groups or device table → Add to dashboard.');
    const errorLine = h('div', { class: 'widget-error' });
    const columnsSelect = canManage
      ? h(
          'select',
          {
            class: 'alexa-columns-select',
            title: 'Device columns',
            'aria-label': 'Device columns',
            onchange: () => setColumns(columnsSelect.value),
          },
          h('option', { value: 'auto' }, 'Auto'),
          h('option', { value: '1' }, '1 column'),
          h('option', { value: '2' }, '2 columns'),
          h('option', { value: '3' }, '3 columns')
        )
      : null;
    if (columnsSelect) columnsSelect.value = columnValue;
    const toolbar = canManage
      ? h('div', { class: 'alexa-device-toolbar' }, h('span', { class: 'hint' }, 'Columns'), columnsSelect)
      : null;
    const el = h('div', { class: 'alexa-device-list-wrap' }, toolbar, groupsWrap, list, errorLine);
    if (!order.length && !groupOrder.length) {
      list.append(emptyHint);
      return { el, destroy() {} };
    }

    let stopped = false;
    let orderSaving = false;
    let drag = null;
    let stateRevision = 0;
    const rows = new Map();
    const groupCards = new Map();

    function syncEmpty() {
      if (!order.length && !groupOrder.length) {
        if (!emptyHint.isConnected) list.append(emptyHint);
      } else if (emptyHint.isConnected) {
        emptyHint.remove();
      }
    }

    function layoutGroups() {
      const keep = new Set(groupOrder);
      for (const [id, card] of groupCards) {
        if (!keep.has(id)) {
          card.el.remove();
          groupCards.delete(id);
        }
      }
      for (const id of groupOrder) {
        const card = dashboardGroupCard(id);
        groupsWrap.append(card.el);
        card.paint();
      }
      syncEmpty();
    }

    async function removeGroup(id) {
      if (!canManage || !ctx.dashboardId || !groupOrder.includes(id)) return;
      const before = groupOrder.slice();
      const beforeValue = widget.config.groupIds;
      groupOrder = groupOrder.filter((entry) => entry !== id);
      widget.config.groupIds = groupOrder.join(',');
      layoutGroups();
      try {
        await ctx.api.widgets.update(ctx.dashboardId, widget.id, { config: { groupIds: widget.config.groupIds } });
        errorLine.textContent = '';
        ctx.toast('Removed the group from this dashboard', 'ok');
      } catch (error) {
        groupOrder = before;
        widget.config.groupIds = beforeValue;
        layoutGroups();
        errorLine.textContent = error.message;
        ctx.toast(error.message, 'error');
      }
    }

    function layoutRows() {
      syncEmpty();
      for (const id of order) {
        const row = rows.get(id);
        if (!row) continue;
        list.append(row.el);
        row.paint();
      }
    }

    async function commitOrder(before) {
      if (orderSaving || !ctx.dashboardId) return;
      const previousValue = widget.config.deviceIds;
      orderSaving = true;
      widget.config.deviceIds = order.join(',');
      layoutRows();
      try {
        await ctx.api.widgets.update(ctx.dashboardId, widget.id, { config: { deviceIds: order.join(',') } });
        errorLine.textContent = '';
      } catch (error) {
        order = before;
        widget.config.deviceIds = previousValue;
        errorLine.textContent = error.message;
        ctx.toast(error.message, 'error');
      } finally {
        orderSaving = false;
        layoutRows();
      }
    }

    function move(id, delta) {
      const from = order.indexOf(id);
      const to = from + delta;
      if (orderSaving || from < 0 || to < 0 || to >= order.length) return;
      const before = order.slice();
      const next = order.slice();
      [next[from], next[to]] = [next[to], next[from]];
      order = next;
      void commitOrder(before);
    }

    async function removeDevice(id) {
      if (orderSaving || !ctx.dashboardId || !order.includes(id)) return;
      const row = rows.get(id);
      const before = order.slice();
      const previousValue = widget.config.deviceIds;
      const index = order.indexOf(id);
      order.splice(index, 1);
      widget.config.deviceIds = order.join(',');
      rows.delete(id);
      if (row) row.el.remove();
      orderSaving = true;
      layoutRows();
      try {
        await ctx.api.widgets.update(ctx.dashboardId, widget.id, { config: { deviceIds: order.join(',') } });
        errorLine.textContent = '';
        ctx.toast(`Removed ${row && row.device ? row.device.name : 'device'} from this dashboard`, 'ok');
      } catch (error) {
        order = before;
        widget.config.deviceIds = previousValue;
        if (row) rows.set(id, row);
        errorLine.textContent = error.message;
        ctx.toast(error.message, 'error');
      } finally {
        orderSaving = false;
        layoutRows();
      }
    }

    async function setColumns(value) {
      const next = ['auto', '1', '2', '3'].includes(String(value)) ? String(value) : 'auto';
      const before = widget.config.columns || 'auto';
      list.dataset.columns = next;
      widget.config.columns = next;
      if (columnsSelect) columnsSelect.value = next;
      try {
        await ctx.api.widgets.update(ctx.dashboardId, widget.id, { config: { columns: next } });
        errorLine.textContent = '';
      } catch (error) {
        widget.config.columns = before;
        list.dataset.columns = before;
        if (columnsSelect) columnsSelect.value = before;
        errorLine.textContent = error.message;
        ctx.toast(error.message, 'error');
      }
    }

    function beginDrag(event, id) {
      if (!canReorder || orderSaving || event.button !== 0) return;
      event.preventDefault();
      const row = rows.get(id);
      if (!row) return;
      drag = { id, pointerId: event.pointerId, handle: event.currentTarget, before: order.slice(), next: null };
      event.currentTarget.setPointerCapture(event.pointerId);
      row.el.classList.add('dragging');
    }

    function clearDropTarget() {
      for (const row of rows.values()) row.el.classList.remove('drop-target');
    }

    function dragMove(event) {
      if (!drag || event.pointerId !== drag.pointerId) return;
      const rect = list.getBoundingClientRect();
      if (event.clientY < rect.top + 24) list.scrollTop -= 12;
      else if (event.clientY > rect.bottom - 24) list.scrollTop += 12;
      const under = document.elementFromPoint(event.clientX, event.clientY);
      const target = under && under.closest ? under.closest('.alexa-device-row') : null;
      clearDropTarget();
      if (!target || target.dataset.deviceId === drag.id) {
        drag.next = null;
        return;
      }
      target.classList.add('drop-target');
      const remaining = order.filter((entry) => entry !== drag.id);
      const targetIndex = remaining.indexOf(target.dataset.deviceId);
      if (targetIndex < 0) {
        drag.next = null;
        return;
      }
      const after = event.clientY > target.getBoundingClientRect().top + target.getBoundingClientRect().height / 2;
      const next = remaining.slice();
      next.splice(targetIndex + (after ? 1 : 0), 0, drag.id);
      drag.next = next;
    }

    function endDrag(event) {
      if (!drag || event.pointerId !== drag.pointerId) return;
      const current = drag;
      drag = null;
      const row = rows.get(current.id);
      if (row) row.el.classList.remove('dragging');
      clearDropTarget();
      if (current.handle.hasPointerCapture && current.handle.hasPointerCapture(current.pointerId)) {
        current.handle.releasePointerCapture(current.pointerId);
      }
      if (current.next && current.next.join(',') !== current.before.join(',')) {
        order = current.next;
        void commitOrder(current.before);
      }
    }

    function dashboardGroupCard(id) {
      if (groupCards.has(id)) return groupCards.get(id);
      const dot = h('span', { class: 'dot' });
      const name = h('strong', null, 'Alexa group');
      const meta = h('div', { class: 'hint' }, 'Waiting for account sync…');
      const stateText = h('div', { class: 'alexa-device-state' }, '—');
      const badge = h('span', { class: 'badge' }, 'Unknown');
      const powerOn = h('button', { class: 'mini-btn', type: 'button' }, 'On');
      const powerOff = h('button', { class: 'mini-btn', type: 'button' }, 'Off');
      const powerWrap = h('div', { class: 'alexa-device-controls' }, powerOn, powerOff);
      const brightnessInput = h('input', { type: 'range', min: '1', max: '100', step: '1', 'aria-label': 'Group brightness' });
      const brightnessText = h('span', { class: 'alexa-inline-value' }, '—');
      const brightnessWrap = h('label', { class: 'alexa-control-line' }, h('span', { class: 'hint' }, 'Brightness'), brightnessInput, brightnessText);
      const colorInput = h('input', { type: 'color', 'aria-label': 'Group colour' });
      const colorWrap = h('label', { class: 'alexa-control-line' }, h('span', { class: 'hint' }, 'Colour'), colorInput);
      const whiteWrap = h(
        'div',
        { class: 'alexa-white-presets' },
        h('button', { class: 'mini-btn', type: 'button', onclick: () => send('setColorTemperature', { kelvin: 2700, brightness: 30, label: 'dim white' }) }, 'Dim white'),
        h('button', { class: 'mini-btn', type: 'button', onclick: () => send('setColorTemperature', { kelvin: 6500, brightness: 100, label: 'brilliant white' }) }, 'Brilliant white')
      );
      const remove = canManage
        ? h(
            'button',
            { type: 'button', class: 'icon-btn alexa-remove-btn', title: 'Remove group from dashboard', 'aria-label': 'Remove group from dashboard', onclick: () => removeGroup(id) },
            '×'
          )
        : null;
      const card = { id, group: null, busy: false, el: null };

      const paint = () => {
        const group = card.group;
        const power = group ? String(group.power || 'UNKNOWN') : '';
        const isOn = power === 'ON';
        const isOff = power === 'OFF';
        name.textContent = group ? group.name : 'Group not in this sync';
        meta.textContent = group
          ? (group.members || []).map((member) => member.name).join(' + ') || 'No synced members'
          : 'Unlink or re-sync the Amazon account';
        stateText.textContent = group
          ? [power === 'MIXED' ? 'Mixed' : power || 'Unknown', group.brightness === null || group.brightness === undefined ? '' : `${group.brightness}%`].filter(Boolean).join(' · ')
          : '—';
        badge.textContent = isOn ? 'On' : isOff ? 'Off' : power === 'MIXED' ? 'Mixed' : 'Unknown';
        badge.className = `badge ${isOn ? 'online' : isOff ? 'offline' : 'warn'}`;
        dot.className = `dot ${isOn ? 'online' : isOff ? 'offline' : 'warn'}`;
        if (card.el) {
          card.el.classList.toggle('is-on', isOn);
          card.el.classList.toggle('is-off', isOff);
          card.el.classList.toggle('is-unknown', !isOn && !isOff);
        }
        powerWrap.classList.toggle('hidden', !(group && group.supportsPower));
        brightnessWrap.classList.toggle('hidden', !(group && group.supportsBrightness && widget.config.showBrightness !== false));
        colorWrap.classList.toggle('hidden', !(group && group.supportsColor && widget.config.showColor !== false));
        whiteWrap.classList.toggle(
          'hidden',
          !(group && (group.supportsColor || group.supportsColorTemperature) && widget.config.showColor !== false)
        );
        powerOn.classList.toggle('toggled', isOn);
        powerOff.classList.toggle('toggled', isOff);
        if (!brightnessWrap.classList.contains('hidden')) {
          brightnessInput.value = String(group.brightness === null || group.brightness === undefined ? 50 : group.brightness);
          brightnessText.textContent = `${brightnessInput.value}%`;
        }
        if (!colorWrap.classList.contains('hidden')) colorInput.value = hsbToHex(group.color);
      };

      const send = async (action, value) => {
        if (card.busy) return;
        card.busy = true;
        try {
          const next = await ctx.api.alexa.groups.command(id, action, value);
          const info = next.groupCommand;
          apply(next);
          if (info && info.summary) ctx.toast(info.summary, info.ok ? 'ok' : 'error');
        } catch (error) {
          ctx.toast(error.message, 'error');
        } finally {
          card.busy = false;
          paint();
        }
      };

      powerOn.addEventListener('click', () => send('turnOn'));
      powerOff.addEventListener('click', () => send('turnOff'));
      brightnessInput.addEventListener('input', () => {
        brightnessText.textContent = `${brightnessInput.value}%`;
      });
      brightnessInput.addEventListener('change', () => send('setBrightness', Number(brightnessInput.value)));
      colorInput.addEventListener('change', () => {
        const next = { hex: colorInput.value };
        if (card.group && card.group.supportsBrightness && card.group.brightness !== null && card.group.brightness !== undefined) {
          next.brightness = card.group.brightness;
        }
        send('setColor', next);
      });

      card.el = h(
        'div',
        { class: 'alexa-group-card alexa-dashboard-group-card' },
        h(
          'div',
          { class: 'alexa-device-top' },
          dot,
          h('div', { class: 'alexa-device-meta' }, h('div', { class: 'alexa-dashboard-group-name' }, name, badge), meta, stateText),
          remove ? h('div', { class: 'alexa-device-order' }, remove) : null
        ),
        powerWrap,
        h('div', { class: 'alexa-device-extras' }, brightnessWrap, colorWrap, whiteWrap)
      );
      card.paint = paint;
      groupCards.set(id, card);
      return card;
    }

    const rowFor = (id) => {
      if (rows.has(id)) return rows.get(id);
      const dot = h('span', { class: 'dot' });
      const name = h('strong', null, 'Alexa device');
      const meta = h('div', { class: 'hint' }, 'Waiting for account sync…');
      const stateText = h('div', { class: 'alexa-device-state' }, '—');
      const powerOn = h('button', { class: 'mini-btn' }, 'On');
      const powerOff = h('button', { class: 'mini-btn' }, 'Off');
      const powerWrap = h('div', { class: 'alexa-device-controls' }, powerOn, powerOff);
      const brightnessInput = h('input', { type: 'range', min: '1', max: '100', step: '1', 'aria-label': 'Brightness' });
      const brightnessText = h('span', { class: 'alexa-inline-value' }, '—');
      const brightnessWrap = h('label', { class: 'alexa-control-line' }, h('span', { class: 'hint' }, 'Brightness'), brightnessInput, brightnessText);
      const colorInput = h('input', { type: 'color', 'aria-label': 'Colour' });
      const colorWrap = h('label', { class: 'alexa-control-line' }, h('span', { class: 'hint' }, 'Colour'), colorInput);
      const whiteWrap = h(
        'div',
        { class: 'alexa-white-presets' },
        h('button', { class: 'mini-btn', type: 'button', onclick: () => send('setColorTemperature', { kelvin: 2700, brightness: 30, label: 'dim white' }, () => { row.local.brightness = 30; }) }, 'Dim white'),
        h('button', { class: 'mini-btn', type: 'button', onclick: () => send('setColorTemperature', { kelvin: 6500, brightness: 100, label: 'brilliant white' }, () => { row.local.brightness = 100; }) }, 'Brilliant white')
      );
      const up = canReorder
        ? h('button', { class: 'icon-btn alexa-order-btn', title: 'Move earlier', 'aria-label': 'Move device earlier', onclick: () => move(id, -1) }, '↑')
        : null;
      const down = canReorder
        ? h('button', { class: 'icon-btn alexa-order-btn', title: 'Move later', 'aria-label': 'Move device later', onclick: () => move(id, 1) }, '↓')
        : null;
      const remove = canManage
        ? h(
            'button',
            {
              type: 'button',
              class: 'icon-btn alexa-remove-btn',
              title: 'Remove from dashboard',
              'aria-label': 'Remove from dashboard',
              onclick: () => removeDevice(id),
            },
            '×'
          )
        : null;
      const orderWrap = canManage ? h('div', { class: 'alexa-device-order' }, up, down, remove) : null;
      const dragHandle = canReorder
        ? h(
            'button',
            {
              type: 'button',
              class: 'alexa-drag-handle',
              title: 'Drag to reorder',
              'aria-label': 'Drag to reorder',
              onpointerdown: (event) => beginDrag(event, id),
              onpointermove: dragMove,
              onpointerup: endDrag,
              onpointercancel: endDrag,
            },
            '⠿'
          )
        : null;
      let brightnessEditing = false;
      const row = {
        id,
        device: null,
        busy: false,
        pendingBrightness: null,
        local: { power: '', brightness: null, color: null },
      };

      const paint = () => {
        const device = row.device;
        const power = row.local.power || (device && device.power) || '';
        const connected = Boolean(device) && (Boolean(power) || device.reachable !== false);
        const isOn = !row.busy && connected && power === 'ON';
        const isOff = !row.busy && connected && power === 'OFF';
        const isUnknown = !isOn && !isOff;
        const brightness = row.local.brightness === null || row.local.brightness === undefined ? null : Number(row.local.brightness);
        name.textContent = device ? device.name : 'Alexa device';
        meta.textContent = device
          ? [device.manufacturer, device.model].filter(Boolean).join(' · ') || device.kind || 'Alexa device'
          : 'Not returned by Alexa — press Sync devices';
        if (row.el) {
          row.el.classList.toggle('is-on', isOn);
          row.el.classList.toggle('is-off', isOff);
          row.el.classList.toggle('is-unknown', isUnknown);
        }
        dot.className = `dot ${isOn ? 'online' : isOff ? 'offline' : 'warn'}`;
        if (row.busy) stateText.textContent = 'Sending…';
        else if (!connected) stateText.textContent = 'Not connected';
        else stateText.textContent = [power || 'Unknown', brightness === null ? '' : `${brightness}%`].filter(Boolean).join(' · ');
        powerWrap.classList.toggle('hidden', !(device && device.supportsPower));
        brightnessWrap.classList.toggle('hidden', !(device && device.supportsBrightness && widget.config.showBrightness !== false));
        colorWrap.classList.toggle('hidden', !(device && device.supportsColor && widget.config.showColor !== false));
        whiteWrap.classList.toggle(
          'hidden',
          !(device && (device.supportsColor || device.supportsColorTemperature) && widget.config.showColor !== false)
        );
        powerOn.classList.toggle('toggled', isOn);
        powerOff.classList.toggle('toggled', isOff);
        const index = order.indexOf(id);
        if (up) up.disabled = orderSaving || index <= 0;
        if (down) down.disabled = orderSaving || index < 0 || index >= order.length - 1;
        if (!brightnessWrap.classList.contains('hidden') && !brightnessEditing) {
          brightnessInput.value = String(brightness === null ? (device.brightness === null || device.brightness === undefined ? 50 : device.brightness) : brightness);
          brightnessText.textContent = `${brightnessInput.value}%`;
        }
        if (!colorWrap.classList.contains('hidden')) colorInput.value = hsbToHex(row.local.color || (device && device.color));
      };

      const send = async (action, value, optimistic) => {
        if (row.busy) {
          // Keep the latest slider value instead of dropping it while a command
          // is still in flight; it is sent as soon as the current one finishes.
          if (action === 'setBrightness') {
            row.pendingBrightness = Number(value);
            stateRevision += 1;
            if (optimistic) optimistic();
            paint();
          }
          return;
        }
        stateRevision += 1;
        row.busy = true;
        const before = Object.assign({}, row.local);
        if (optimistic) optimistic();
        if (action !== 'setColor') paint();
        try {
          const status = await ctx.api.alexa.account.command(row.id, action, value);
          const updated = (status.devices || []).find(
            (entry) => entry.id === row.id || entry.endpointId === row.id || entry.entityId === row.id
          );
          if (updated) {
            row.device = updated;
            row.local.power = updated.power;
            row.local.brightness = row.pendingBrightness === null ? updated.brightness : row.pendingBrightness;
            row.local.color = updated.color;
          }
          row.busy = false;
          errorLine.textContent = '';
          paint();
          setTimeout(load, 1200);
        } catch (error) {
          row.busy = false;
          Object.assign(row.local, before);
          errorLine.textContent = error.message;
          paint();
          ctx.toast(error.message, 'error');
        } finally {
          row.busy = false;
          const pending = row.pendingBrightness;
          row.pendingBrightness = null;
          if (pending !== null && !stopped) {
            setTimeout(() => {
              if (!stopped) send('setBrightness', pending, () => { row.local.brightness = pending; });
            }, 0);
          }
        }
      };

      powerOn.addEventListener('click', () => send('turnOn', undefined, () => { row.local.power = 'ON'; }));
      powerOff.addEventListener('click', () => send('turnOff', undefined, () => { row.local.power = 'OFF'; }));
      brightnessInput.addEventListener('pointerdown', () => { brightnessEditing = true; });
      brightnessInput.addEventListener('pointerup', () => { brightnessEditing = false; });
      brightnessInput.addEventListener('pointercancel', () => { brightnessEditing = false; });
      brightnessInput.addEventListener('keydown', () => { brightnessEditing = true; });
      brightnessInput.addEventListener('blur', () => { brightnessEditing = false; });
      brightnessInput.addEventListener('input', () => {
        brightnessEditing = true;
        stateRevision += 1;
        brightnessText.textContent = `${brightnessInput.value}%`;
      });
      brightnessInput.addEventListener('change', () => {
        const value = Number(brightnessInput.value);
        brightnessEditing = false;
        stateRevision += 1;
        send('setBrightness', value, () => { row.local.brightness = value; });
      });
      colorInput.addEventListener('change', () => {
        const next = { hex: colorInput.value };
        if (row.device && row.device.supportsBrightness) next.brightness = Number(brightnessInput.value);
        send('setColor', next);
      });

      row.el = h(
        'div',
        { class: 'alexa-device-row', dataset: { deviceId: id } },
        h('div', { class: 'alexa-device-top' }, dragHandle, dot, h('div', { class: 'alexa-device-meta' }, name, meta, stateText), orderWrap),
        powerWrap,
        h('div', { class: 'alexa-device-extras' }, brightnessWrap, colorWrap, whiteWrap)
      );
      row.paint = paint;
      rows.set(id, row);
      return row;
    };

    const apply = (status, revisionAtStart) => {
      errorLine.textContent = status.state === 'connected' ? '' : status.lastError || 'Connect the Amazon account in Alexa.';
      const canApplyState = revisionAtStart === undefined || revisionAtStart === stateRevision;
      const byId = new Map();
      for (const device of status.devices || []) {
        for (const key of [device.id, device.endpointId, device.entityId]) {
          if (key) byId.set(key, device);
        }
      }
      for (const id of order) {
        const row = rowFor(id);
        const device = byId.get(id) || null;
        row.device = device;
        if (device && !row.busy && canApplyState) {
          if (device.power) row.local.power = device.power;
          if (device.brightness !== null && device.brightness !== undefined) row.local.brightness = device.brightness;
          if (device.color) row.local.color = device.color;
        }
        row.paint();
      }
      const groupsById = new Map();
      for (const group of status.groups || []) {
        if (group && group.id) groupsById.set(group.id, group);
      }
      for (const id of groupOrder) {
        const card = dashboardGroupCard(id);
        card.group = groupsById.get(id) || null;
        card.paint();
      }
    };

    let warmupRetries = 0;
    let warmupTimer = null;
    let refreshing = false;
    const load = async () => {
      if (stopped) return;
      try {
        const revisionAtStart = stateRevision;
        const status = await ctx.api.alexa.account.status();
        apply(status, revisionAtStart);
        const waiting = status.state !== 'connected' || !(status.devices || []).length;
        if (waiting && warmupRetries < 5) {
          warmupRetries += 1;
          warmupTimer = setTimeout(load, 1500);
        } else if (!waiting) {
          warmupRetries = 0;
        }
        if (!refreshing && status.state === 'connected' && (status.devices || []).length) {
          refreshing = true;
          ctx.api.alexa.account
            .refresh(order)
            .then((next) => {
              if (!stopped) apply(next, revisionAtStart);
            })
            .catch((error) => {
              if (!stopped) errorLine.textContent = error.message;
            })
            .finally(() => {
              refreshing = false;
            });
        }
      } catch (error) {
        errorLine.textContent = error.message;
      }
    };

    layoutGroups();
    for (const id of order) list.append(rowFor(id).el);
    load();
    const stop = poll(load, Math.max(5, Number(widget.config.refreshSec) || 15) * 1000);
    return {
      el,
      destroy() {
        stopped = true;
        stop();
        if (warmupTimer) clearTimeout(warmupTimer);
      },
    };
  },

  camera(body, widget, ctx) {
    const device = ctx.device(widget.deviceId);
    const override = widget.config.streamUrl;
    const frame = h('div', { class: 'camera-frame' });
    const stamp = h('span', { class: 'widget-stamp', title: 'Snapshot time' }, '—');
    const image = h('img', { alt: 'Camera snapshot', style: { 'object-fit': widget.config.imageFit || 'fill' } });
    const errorNode = h('div', { class: 'widget-error' });
    const el = h('div', { class: 'stack', style: { gap: '7px', height: '100%' } }, frame, errorNode);
    if (!device && !override) {
      frame.append(h('div', { class: 'hint' }, 'Attach a camera device or set a snapshot URL'));
      return { el, destroy() {} };
    }
    if (widget.config.mode === 'embed') {
      const url = override || (device && device.baseUrl) || '';
      if (!url) {
        frame.append(h('div', { class: 'hint' }, 'No web URL configured'));
        return { el, destroy() {} };
      }
      frame.append(embedWebview(url, 'Camera view'));
      return { el, destroy() {} };
    }
    frame.append(image);
    const header = body.closest('.widget') && body.closest('.widget').querySelector('.widget-head');
    if (header) {
      const tools = header.querySelector('.widget-tools');
      header.insertBefore(stamp, tools || null);
    }
    let lastUrl = '';
    let failures = 0;
    const grab = async () => {
      try {
        let result;
        if (override) {
          result = await ctx.api.data.snapshot(override, true);
        } else {
          const caps = (ctx.plugin(device.pluginId) || {}).capabilities || [];
          const canSnapshot = caps.some((cap) => cap.id === 'snapshot');
          if (!canSnapshot) {
            failures += 1;
            errorNode.textContent = 'This plugin cannot fetch snapshots. Set a snapshot URL override.';
            return;
          }
          const args = device.type === 'frigate' ? { camera: widget.config.camera || (device.capabilities || {}).camera } : {};
          result = await ctx.api.devices.command(device.id, 'snapshot', args);
        }
        if (result && result.ok && result.dataUrl) {
          failures = 0;
          if (result.dataUrl !== lastUrl) {
            image.src = result.dataUrl;
            lastUrl = result.dataUrl;
          }
          stamp.textContent = new Date().toLocaleTimeString();
          errorNode.textContent = '';
        } else {
          failures += 1;
          errorNode.textContent = (result && result.error) || 'Snapshot failed';
        }
      } catch (error) {
        failures += 1;
        errorNode.textContent = error.message;
      }
    };
    const delay = () => {
      if (failures > 0) return Math.min(15000, 1000 * 2 ** Math.min(failures - 1, 4));
      return Math.max(0.5, Number(widget.config.refreshSec) || 0.5) * 1000;
    };
    const stop = poll(grab, delay);
    return { el, destroy: stop };
  },

  thermostat(body, widget, ctx) {
    const device = ctx.device(widget.deviceId);
    if (!device) return { el: ctx.notConfigured('Select a thermostat / Home Assistant device'), destroy() {} };
    const unit = widget.config.unit || '°C';
    const current = h('div', { class: 'big-value' }, '—');
    const targetLine = h('div', { class: 'kv' }, h('span', 'Target'), h('span', '—'));
    const entity = widget.config.entity || '';
    const setTarget = async (delta) => {
      const entry = ctx.status(device.id);
      const base = entry && entry.state && Number(entry.state.targetTemperature);
      const value = (Number.isFinite(base) ? base : 20) + delta;
      const clamped = Math.min(Number(widget.config.max) || 30, Math.max(Number(widget.config.min) || 5, value));
      await ctx.runCommand(device.id, 'set-temperature', { entity, temperature: clamped });
    };
    const el = h(
      'div',
      { class: 'stack', style: { gap: '6px', height: '100%', 'justify-content': 'center' } },
      current,
      targetLine,
      h(
        'div',
        { class: 'widget-actions' },
        h('button', { class: 'mini-btn', onclick: () => setTarget(-0.5), disabled: !entity }, '− 0.5'),
        h('button', { class: 'mini-btn', onclick: () => setTarget(0.5), disabled: !entity }, '+ 0.5')
      ),
      entity ? null : h('div', { class: 'hint' }, 'Set a climate entity in the widget settings')
    );
    function render(entry) {
      const state = (entry && entry.state) || {};
      const temperature = Number(state.temperature);
      current.replaceChildren(
        h('span', null, Number.isFinite(temperature) ? formatNumber(temperature, 1) : '—'),
        h('span', { class: 'unit' }, unit)
      );
      targetLine.lastChild.textContent =
        state.targetTemperature !== undefined && state.targetTemperature !== null ? `${formatNumber(state.targetTemperature, 1)} ${unit}` : '—';
    }
    render(ctx.status(device.id));
    const unsubscribe = ctx.onTelemetry((entry) => {
      if (entry && entry.deviceId === device.id) render(entry);
    });
    return { el, destroy: unsubscribe };
  },

  media(body, widget, ctx) {
    const device = ctx.device(widget.deviceId);
    if (!device) return { el: ctx.notConfigured('Attach a TV, streaming device or media server'), destroy() {} };
    const title = h('div', { style: { 'font-size': '14px', 'font-weight': '600' } }, 'Nothing playing');
    const sub = h('div', { class: 'hint' }, device.name);
    const controls = h('div', { class: 'widget-actions' });
    if (widget.config.showTransport !== false) {
      for (const [id, label] of [['volume-down', 'Vol −'], ['play', 'Play'], ['pause', 'Pause'], ['volume-up', 'Vol +'], ['home', 'Home']]) {
        controls.append(h('button', { class: 'mini-btn', onclick: () => ctx.runCommand(device.id, id, {}) }, label));
      }
    }
    controls.append(
      h(
        'button',
        { class: 'mini-btn', title: 'Show what was watched on this TV', onclick: () => document.dispatchEvent(new CustomEvent('helios:open-watched')) },
        'Watched'
      )
    );
    const el = h('div', { class: 'stack', style: { gap: '8px', height: '100%', 'justify-content': 'center' } }, title, sub, controls);
    function render(entry) {
      const state = (entry && entry.state) || {};
      title.textContent = state.currentApp ? truncate(state.currentApp, 48) : entry && entry.ok ? 'Idle' : 'Unavailable';
      sub.textContent = [
        device.name,
        state.volume !== undefined && state.volume !== null ? `volume ${state.volume}` : null,
        state.muted ? 'muted' : null,
      ]
        .filter(Boolean)
        .join(' · ');
    }
    render(ctx.status(device.id));
    const unsubscribe = ctx.onTelemetry((entry) => {
      if (entry && entry.deviceId === device.id) render(entry);
    });
    return { el, destroy: unsubscribe };
  },

  network(body, widget, ctx) {
    const host = widget.config.host || (ctx.device(widget.deviceId) || {}).host || '';
    const ports = widget.config.ports || '80,443';
    const badge = h('span', { class: 'badge unknown' }, 'unknown');
    const latency = h('div', { class: 'big-value' }, '—');
    const portRow = h('div', { class: 'widget-actions' });
    const el = h(
      'div',
      { class: 'stack', style: { gap: '8px', height: '100%' } },
      h('div', { style: { display: 'flex', 'justify-content': 'space-between', 'align-items': 'center' } }, h('span', { class: 'mono' }, host || 'no host'), badge),
      latency,
      widget.config.showPorts === false ? null : portRow
    );
    if (!host) return { el: ctx.notConfigured('Set a host in the widget settings'), destroy() {} };
    const stop = poll(async () => {
      try {
        const result = await ctx.api.data.network(host, ports);
        const open = result.reachable;
        badge.className = `badge ${open ? 'online' : 'offline'}`;
        badge.textContent = open ? 'reachable' : 'no answer';
        latency.replaceChildren(h('span', null, open && result.latencyMs !== null ? formatNumber(result.latencyMs, 0) : '—'), h('span', { class: 'unit' }, 'ms'));
        if (widget.config.showPorts !== false) {
          portRow.replaceChildren(
            ...result.ports.map((port) =>
              h('span', { class: `cap ${port.open ? '' : 'destructive'}`, title: `${port.port}: ${port.open ? 'open' : port.error || 'closed'}` }, `${port.port} ${port.open ? '●' : '○'}`)
            )
          );
        }
      } catch (error) {
        badge.className = 'badge offline';
        badge.textContent = 'error';
        latency.textContent = truncate(error.message, 40);
      }
    }, 20000);
    return { el, destroy: stop };
  },

  skyinput(body, widget, ctx) {
    const inputBadge = h('span', { class: 'badge unknown' }, 'checking');
    const headline = h('div', { class: 'big-value' }, '—');
    const front = h('div', { class: 'kv' }, h('span', 'TV'), h('span', '—'));
    const puck = h('div', { class: 'kv' }, h('span', 'Puck'), h('span', '—'));
    const unitsBadge = h('span', { class: 'badge unknown' }, '—');
    const rows = h('div', {
      class: 'stack',
      style: { gap: '3px', flex: '1', 'overflow-y': 'auto', 'min-height': '0' },
    });
    const note = h('div', { class: 'hint' }, 'Reading the TV input and the Sky inventory…');
    const scanButton = h('button', { type: 'button', class: 'mini-btn' }, 'Scan');
    const historyButton = h('button', { type: 'button', class: 'mini-btn', title: 'Show what was watched on this TV' }, 'Watched');
    historyButton.addEventListener('click', () => document.dispatchEvent(new CustomEvent('helios:open-watched')));
    const el = h(
      'div',
      { class: 'stack', style: { gap: '4px', height: '100%' } },
      h(
        'div',
        { style: { display: 'flex', 'justify-content': 'space-between', 'align-items': 'center' } },
        h('span', { class: 'hint' }, 'Sky'),
        inputBadge
      ),
      headline,
      front,
      puck,
      h(
        'div',
        {
          style: {
            display: 'flex',
            'justify-content': 'space-between',
            'align-items': 'center',
            'border-top': '1px solid rgba(255, 255, 255, 0.08)',
            'padding-top': '4px',
          },
        },
        h('span', { class: 'hint' }, 'Units'),
        h('div', { style: { display: 'flex', gap: '6px', 'align-items': 'center' } }, unitsBadge, historyButton, scanButton)
      ),
      rows,
      note
    );
    let busy = false;
    let lastSweep = '';
    let lastChecked = '';

    function drawUnits(inventory) {
      const units = (inventory && inventory.units) || [];
      const online = (inventory && inventory.online) || 0;
      lastSweep = (inventory && inventory.lastScanAt) || lastSweep;
      unitsBadge.className = `badge ${online ? 'online' : units.length ? 'unknown' : 'offline'}`;
      unitsBadge.textContent = `${online} of ${units.length} on`;
      rows.replaceChildren(
        ...(units.length
          ? units.map((unit) =>
              h(
                'div',
                { class: 'kv' },
                h(
                  'span',
                  null,
                  h('span', { class: `badge ${unit.online ? 'online' : 'offline'}` }, unit.online ? 'on' : 'off'),
                  ` ${unit.name || unit.ip}`
                ),
                h(
                  'span',
                  { class: 'hint' },
                  unit.online ? 'online' : unit.lastSeen ? `off · seen ${timeAgo(unit.lastSeen)}` : 'off'
                )
              )
            )
          : [h('div', { class: 'hint' }, 'No Sky unit seen yet — scan while one is on, then it stays here when it goes off.')])
      );
    }

    function drawInput(result, inventory) {
      const units = (inventory && inventory.units) || [];
      if (!result || !result.ok) {
        inputBadge.className = 'badge offline';
        inputBadge.textContent = 'unknown';
        headline.textContent = '—';
        front.lastChild.textContent = '—';
        const known = units.find((unit) => unit.online) || units[0];
        puck.lastChild.textContent = known ? `${known.name || known.ip} · ${known.online ? 'on' : 'off'}` : 'no unit';
        note.textContent = truncate((result && result.error) || 'The television did not answer', 110);
        return;
      }
      const on = Boolean(result.onSkyInput);
      lastChecked = result.at || lastChecked;
      inputBadge.className = `badge ${on ? 'online' : 'unknown'}`;
      inputBadge.textContent = on ? 'on Sky' : 'not on Sky';
      headline.replaceChildren(
        h(
          'span',
          { style: { 'font-size': '15px', 'font-weight': '700', opacity: on ? '1' : '0.72' } },
          on ? 'On the Sky input' : 'Fire TV'
        )
      );
      front.lastChild.textContent = result.top ? truncate(result.top.name || result.top.package, 26) : 'unknown';
      /* Prefer the unit the owner pinned, then one the inventory says is on. */
      const pinned = units.find((unit) => unit.ip === result.skyHost) || units.find((unit) => unit.online);
      puck.lastChild.textContent = pinned
        ? `${pinned.name || pinned.ip} · ${pinned.online ? 'on' : 'off'} · ${result.skyHost}`
        : result.sky && result.sky.online
          ? `online · ${result.skyHost}`
          : `no answer · ${result.skyHost}`;
      const parts = [on ? 'Showing the HDMI input' : `Showing ${result.top ? result.top.name : 'the Fire TV'}`];
      if (lastChecked) parts.push(`checked ${timeAgo(lastChecked)}`);
      if (lastSweep) parts.push(`units swept ${timeAgo(lastSweep)}`);
      note.textContent = parts.join(' · ');
    }

    async function refresh() {
      const [inventory, result] = await Promise.all([
        ctx.api.sky.devices().catch(() => null),
        ctx.api.sky.now(widget.config.skyHost || undefined).catch(() => null),
      ]);
      drawUnits(inventory || { units: [], online: 0 });
      drawInput(result, inventory || { units: [] });
    }

    scanButton.addEventListener('click', async () => {
      if (busy) return;
      busy = true;
      scanButton.disabled = true;
      note.textContent = 'Sweeping the LAN for Sky units…';
      try {
        const inventory = await ctx.api.sky.scan();
        drawUnits(inventory);
        const result = await ctx.api.sky.now(widget.config.skyHost || undefined).catch(() => null);
        drawInput(result, inventory);
      } catch (error) {
        note.textContent = truncate(error.message, 100);
      } finally {
        busy = false;
        scanButton.disabled = false;
      }
    });

    const stop = poll(refresh, Math.max(3, Number(widget.config.refreshSec) || 5) * 1000);
    return { el, destroy: stop };
  },

  'wifi-link'(body, widget, ctx) {
    const band = h('span', { class: 'badge unknown' }, '—');
    const rate = h('div', { class: 'big-value' }, '—');
    const channel = h('div', { class: 'kv' }, h('span', 'Channel'), h('span', '—'));
    const signal = h('div', { class: 'kv' }, h('span', 'Signal'), h('span', '—'));
    const note = h('div', { class: 'hint' }, 'Reading the Wi-Fi log…');
    const el = h(
      'div',
      { class: 'stack', style: { gap: '5px', height: '100%' } },
      h(
        'div',
        { style: { display: 'flex', 'justify-content': 'space-between', 'align-items': 'center' } },
        h('span', { class: 'hint' }, 'Band'),
        band
      ),
      rate,
      widget.config.showChannel === false ? null : channel,
      widget.config.showSignal === false ? null : signal,
      note
    );
    const stop = poll(async () => {
      const history = await ctx.api.wifi.history();
      if (!history || !history.ok || !history.latest) {
        band.className = 'badge offline';
        band.textContent = 'no log';
        rate.textContent = '—';
        note.textContent = history && history.error ? truncate(history.error, 60) : 'Run log-wifi.sh in the Home Wifi folder';
        return;
      }
      const latest = history.latest;
      band.className = `badge ${latest.band ? 'online' : 'unknown'}`;
      band.textContent = latest.band || 'unknown';
      rate.replaceChildren(
        h('span', null, latest.phyMbps === null ? '—' : formatNumber(latest.phyMbps, 0)),
        h('span', { class: 'unit' }, 'Mbps')
      );
      channel.lastChild.textContent = latest.channel === null ? '—' : `ch ${latest.channel}`;
      signal.lastChild.textContent =
        latest.rssiDbm === null
          ? '—'
          : `${latest.rssiDbm} dBm${latest.signal === null ? '' : ` · ${Math.round(latest.signal * 100)} %`}`;
      note.textContent = `${latest.phase || latest.time} · ${timeAgo(history.updatedAt || latest.at)}`;
    }, 60000);
    return { el, destroy: stop };
  },

  'wifi-speed'(body, widget, ctx) {
    const value = h('div', { class: 'big-value' }, '—');
    const streams = h('div', { class: 'hint' }, 'Reading the Wi-Fi log…');
    const latencyLine = h('div', { class: 'hint' });
    const trend = h('div', { style: { flex: '1', 'min-height': '30px', display: 'flex' } });
    const el = h('div', { class: 'stack', style: { gap: '4px', height: '100%' } }, value, streams, latencyLine, trend);
    const runs = Math.max(4, Math.min(30, Number(widget.config.runs) || 12));
    const stop = poll(async () => {
      const history = await ctx.api.wifi.history();
      if (!history || !history.ok || !history.latest) {
        value.textContent = '—';
        streams.textContent = history && history.error ? truncate(history.error, 60) : 'Run log-wifi.sh in the Home Wifi folder';
        latencyLine.textContent = '';
        trend.replaceChildren();
        return;
      }
      const latest = history.latest;
      value.replaceChildren(
        h('span', null, latest.t4 === null ? '—' : formatNumber(latest.t4, 1)),
        h('span', { class: 'unit' }, 'Mbps')
      );
      streams.textContent = `1 stream ${formatNumber(latest.t1, 1)} · 8 streams ${formatNumber(latest.t8, 1)} Mbps`;
      latencyLine.textContent =
        widget.config.showLatency === false
          ? ''
          : `hub ${formatNumber(latest.pingHubMs, 0)} ms · internet ${formatNumber(latest.pingNetMs, 0)} ms`;
      trend.replaceChildren(
        sparkline((history.series || []).slice(-runs).map((row) => ({ v: row.t4 })), { id: `wifi-${widget.id}` })
      );
    }, 60000);
    return { el, destroy: stop };
  },

  graph(body, widget, ctx) {
    const unit = widget.config.unit || '';
    const current = h('div', { class: 'big-value' }, '—');
    const chartHost = h('div', { style: { flex: '1', 'min-height': '34px', display: 'flex' } });
    const errorNode = h('div', { class: 'widget-error' });
    const el = h('div', { class: 'stack', style: { gap: '6px', height: '100%' } }, current, chartHost, errorNode);
    const series = [];
    const maxSamples = Math.max(10, Number(widget.config.samples) || 60);
    const draw = () => {
      chartHost.replaceChildren(widget.config.style === 'bar' ? barChart(series) : sparkline(series, { id: widget.id }));
      if (series.length) {
        const last = series[series.length - 1].v;
        current.replaceChildren(h('span', null, formatNumber(last, 1)), h('span', { class: 'unit' }, unit));
      }
    };
    const append = (value) => {
      const number = Number(value);
      if (!Number.isFinite(number)) return;
      series.push({ t: Date.now(), v: number });
      while (series.length > maxSamples) series.shift();
      draw();
    };
    draw();
    let stop = () => {};
    if (widget.deviceId && widget.config.metric) {
      const key = `${widget.deviceId}:${widget.config.metric}`;
      const seeded = (ctx.history()[key] || []).slice(-maxSamples);
      for (const point of seeded) series.push(point);
      draw();
      const unsubscribe = ctx.onTelemetry((entry) => {
        if (entry && entry.deviceId === widget.deviceId) {
          const value = (entry.metrics || {})[widget.config.metric];
          if (value !== undefined) append(value);
        }
      });
      stop = unsubscribe;
    } else if (widget.config.url) {
      stop = poll(async () => {
        const result = await ctx.api.data.read(widget);
        if (result.ok) {
          append(result.number !== null && result.number !== undefined ? result.number : result.value);
          errorNode.textContent = '';
        } else {
          errorNode.textContent = result.error || '';
        }
      }, Math.max(5, Number(widget.config.intervalSec) || 15) * 1000);
    } else {
      errorNode.textContent = 'Choose a device metric, or set a JSON URL in Widget Studio.';
    }
    return { el, destroy: stop };
  },

  alerts(body, widget, ctx) {
    const list = h('div', { style: { overflow: 'auto', height: '100%' } });
    const order = { info: 0, warning: 1, critical: 2 };
    const min = order[widget.config.severity] || 0;
    const render = () => {
      const alerts = ctx.alerts().filter((alert) => {
        if (widget.deviceId && alert.deviceId !== widget.deviceId) return false;
        return (order[severityClass(alert.severity)] || 0) >= min;
      });
      list.replaceChildren(
        ...alerts.slice(0, Number(widget.config.limit) || 6).map((alert) =>
          h(
            'div',
            { class: 'alert-row' },
            h('span', { class: `sev ${severityClass(alert.severity)}` }),
            h('div', { style: { flex: '1' } }, h('div', null, alert.message), h('div', { class: 'hint' }, `${alert.deviceName || 'platform'} · ${timeAgo(alert.ts)}`))
          )
        )
      );
      if (!alerts.length) list.append(h('div', { class: 'hint' }, 'No alerts at this severity.'));
    };
    render();
    const unsubscribe = ctx.onAlerts(render);
    return { el: list, destroy: unsubscribe };
  },

  ai(body, widget, ctx) {
    const statusLine = h('div', { class: 'kv' }, h('span', 'Model'), h('span', '—'));
    const answer = h('div', { class: 'hint', style: { overflow: 'auto', flex: '1' } }, 'Ask the local model a question.');
    const input = h('input', { type: 'text', placeholder: widget.config.prompt || 'Summarise the network' });
    const ask = async () => {
      const question = input.value.trim();
      if (!question) return;
      answer.textContent = 'Thinking…';
      const result = await ctx.api.ai.chat([{ role: 'user', content: question }], ctx.contextSummary());
      answer.textContent = result.ok ? result.content : result.error;
    };
    const el = h(
      'div',
      { class: 'stack', style: { gap: '7px', height: '100%' } },
      statusLine,
      answer,
      h('div', { style: { display: 'flex', gap: '6px' } }, input, h('button', { class: 'mini-btn', onclick: ask }, 'Ask'))
    );
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') ask();
    });
    const render = () => {
      const status = ctx.aiStatus();
      statusLine.lastChild.textContent = status.reachable ? `${status.model} · ${status.models.length} available` : 'offline';
      statusLine.classList.toggle('hidden', widget.config.showModel === false);
    };
    render();
    const unsubscribe = ctx.onAi(render);
    return { el, destroy: unsubscribe };
  },

  gauge(body, widget, ctx) {
    const host = h('div', { style: { flex: '1', display: 'grid', 'place-items': 'center' } });
    const label = h('div', { class: 'kv' }, h('span', widget.config.label || 'Value'), h('span', '—'));
    const errorNode = h('div', { class: 'widget-error' });
    const el = h('div', { class: 'stack', style: { gap: '6px', height: '100%' } }, host, label, errorNode);
    const min = Number(widget.config.min) || 0;
    const max = Number(widget.config.max) || 100;
    const warn = Number.isFinite(Number(widget.config.warnAt)) ? Number(widget.config.warnAt) : null;
    const crit = Number.isFinite(Number(widget.config.critAt)) ? Number(widget.config.critAt) : null;
    let last = null;
    const update = (value) => {
      last = value;
      host.replaceChildren(gaugeSvg(value, min, max, warn, crit));
      label.lastChild.textContent = `${value === null || value === undefined ? '—' : formatNumber(value, 1)} ${widget.config.unit || ''}`;
    };
    if (widget.deviceId && widget.config.metric) {
      const entry = ctx.status(widget.deviceId);
      update(entry && entry.metrics ? entry.metrics[widget.config.metric] : null);
      const unsubscribe = ctx.onTelemetry((entry) => {
        if (entry && entry.deviceId === widget.deviceId && entry.metrics) update(entry.metrics[widget.config.metric] ?? last);
      });
      return { el, destroy: unsubscribe };
    }
    if (!widget.config.url) {
      update(null);
      errorNode.textContent = 'Set a JSON URL and value path in Widget Studio.';
      return { el, destroy() {} };
    }
    update(null);
    const stop = poll(async () => {
      const result = await ctx.api.data.read(widget);
      if (result.ok) {
        update(result.number !== null && result.number !== undefined ? result.number : result.value);
        errorNode.textContent = '';
      } else {
        errorNode.textContent = result.error || '';
      }
    }, Math.max(5, Number(widget.config.intervalSec) || 15) * 1000);
    return { el, destroy: stop };
  },

  switch(body, widget, ctx) {
    const config = widget.config;
    const label = config.label || 'Switch';
    const isMqtt = config.transport === 'mqtt';
    let state = null;
    const dot = h('span', { class: 'dot' });
    const labelNode = h('div', { style: { 'font-size': '13px' } }, label);
    const button = h('button', { class: 'mini-btn', onclick: toggle }, 'Toggle');
    const el = h(
      'div',
      { class: 'stack', style: { gap: '8px', height: '100%', 'justify-content': 'center' } },
      h('div', { style: { display: 'flex', 'align-items': 'center', gap: '8px' } }, dot, labelNode),
      button
    );

    function render() {
      dot.className = `dot ${state === true ? 'online' : state === false ? 'offline' : ''}`;
      button.textContent = state === true ? 'Turn off' : 'Turn on';
      button.disabled = isMqtt ? !config.topic || !config.brokerUrl : !(config.onUrl || config.offUrl);
    }

    async function toggle() {
      const next = !(state === true);
      if (isMqtt) {
        const result = await ctx.api.data.action({
          transport: 'mqtt',
          brokerUrl: config.brokerUrl,
          topic: config.topic,
          payload: next ? config.onPayload || 'ON' : config.offPayload || 'OFF',
        });
        if (!result.ok) {
          ctx.toast(result.error || 'MQTT publish failed', 'error');
          return;
        }
      } else {
        const url = next ? config.onUrl : config.offUrl;
        if (!url) {
          ctx.toast('No control URL configured for this state', 'error');
          return;
        }
        const result = await ctx.api.data.action({ transport: 'http', url, method: config.method || 'POST' });
        if (!result.ok) {
          ctx.toast(result.error || 'Request failed', 'error');
          return;
        }
      }
      state = next;
      render();
    }

    if (isMqtt) {
      ctx.api.mqtt.subscribe(config.brokerUrl, config.topic).catch(() => {});
      const unsubscribe = ctx.onMqtt((message) => {
        if (message.topic === config.topic) state = String(message.payload).toLowerCase() === String(config.onPayload || 'ON').toLowerCase();
        render();
      });
      render();
      return { el, destroy: unsubscribe };
    }

    if (config.url) {
      const stop = poll(async () => {
        const result = await ctx.api.data.read(widget);
        if (result.ok) {
          const raw = result.value;
          state = typeof raw === 'boolean' ? raw : ['on', 'true', '1', 'ON'].includes(String(raw).trim());
          render();
        }
      }, Math.max(5, Number(config.intervalSec) || 15) * 1000);
      render();
      return { el, destroy: stop };
    }
    render();
    return { el, destroy() {} };
  },

  button(body, widget, ctx) {
    const config = widget.config;
    const resultLine = h('div', { class: 'hint' });
    const button = h(
      'button',
      {
        class: 'primary',
        onclick: async () => {
          if (config.destructive) {
            const confirmed = await ctx.confirmDialog(`Run “${config.label || 'action'}”? This widget is marked destructive.`);
            if (!confirmed) return;
          }
          const payload =
            config.transport === 'mqtt'
              ? { transport: 'mqtt', brokerUrl: config.brokerUrl, topic: config.topic, payload: config.payload }
              : { transport: 'http', url: config.url, method: config.method || 'POST', body: config.body || undefined };
          const result = await ctx.api.data.action(payload);
          resultLine.textContent = result.ok ? 'Sent.' : result.error || 'Failed.';
          ctx.toast(result.ok ? 'Action sent' : result.error || 'Action failed', result.ok ? 'ok' : 'error');
        },
      },
      config.label || 'Run'
    );
    const el = h(
      'div',
      { class: 'stack', style: { gap: '8px', height: '100%', 'justify-content': 'center' } },
      button,
      config.destructive ? h('div', { class: 'hint' }, 'Destructive — asks before sending') : null,
      resultLine
    );
    return { el, destroy() {} };
  },

  indicator(body, widget, ctx) {
    const dot = h('span', { class: 'dot' });
    const text = h('div', { style: { 'font-size': '13px' } }, widget.config.label || 'Indicator');
    const value = h('div', { class: 'hint' }, '—');
    const el = h(
      'div',
      { class: 'stack', style: { gap: '6px', height: '100%', 'justify-content': 'center' } },
      h('div', { style: { display: 'flex', 'align-items': 'center', gap: '8px' } }, dot, text),
      value
    );
    const apply = (boolean) => {
      dot.className = `dot ${boolean === true ? 'online' : boolean === false ? 'offline' : ''}`;
      value.textContent = boolean === true ? widget.config.trueLabel || 'On' : boolean === false ? widget.config.falseLabel || 'Off' : 'Unknown';
    };
    if (!widget.config.url) {
      apply(null);
      value.textContent = 'Set a JSON URL in Widget Studio';
      return { el, destroy() {} };
    }
    const stop = poll(async () => {
      const result = await ctx.api.data.read(widget);
      if (result.ok) apply(typeof result.value === 'boolean' ? result.value : ['on', 'true', '1'].includes(String(result.value).toLowerCase()));
    }, Math.max(5, Number(widget.config.intervalSec) || 15) * 1000);
    return { el, destroy: stop };
  },

  label(body, widget, ctx) {
    const size = widget.config.size === 'lg' ? '22px' : widget.config.size === 'sm' ? '12px' : '15px';
    const node = h('div', { style: { 'font-size': size, 'overflow-wrap': 'anywhere' } }, widget.config.text || '—');
    if (!widget.config.url) return { el: node, destroy() {} };
    const stop = poll(async () => {
      const result = await ctx.api.data.read(widget);
      if (!result.ok) return;
      const template = widget.config.template || '{value}';
      node.textContent = template.replace('{value}', result.value === undefined || result.value === null ? '—' : String(result.value));
    }, Math.max(5, Number(widget.config.intervalSec) || 15) * 1000);
    return { el: node, destroy: stop };
  },

  chart(body, widget, ctx) {
    return RENDERERS.graph(body, Object.assign({}, widget, { config: Object.assign({}, widget.config, { style: 'bar' }) }), ctx);
  },

  'json-feed'(body, widget, ctx) {
    const list = h('div', { style: { overflow: 'auto', height: '100%' } });
    const errorNode = h('div', { class: 'widget-error' });
    const el = h('div', { class: 'stack', style: { gap: '6px', height: '100%' } }, list, errorNode);
    if (!widget.config.url) {
      list.append(h('div', { class: 'hint' }, 'Set a JSON URL in Widget Studio.'));
      return { el, destroy() {} };
    }
    const readPath = (value, path) =>
      String(path || '')
        .split('.')
        .filter(Boolean)
        .reduce((cursor, part) => (cursor === null || cursor === undefined ? undefined : cursor[part]), value);
    const stop = poll(async () => {
      const probe = Object.assign({}, widget, { config: Object.assign({}, widget.config, { jsonPath: widget.config.itemsPath || '' }) });
      const result = await ctx.api.data.read(probe, true);
      if (!result.ok) {
        errorNode.textContent = result.error || '';
        return;
      }
      errorNode.textContent = '';
      const items = Array.isArray(result.raw) ? result.raw : Array.isArray(result.value) ? result.value : [];
      list.replaceChildren(
        ...items.slice(0, Number(widget.config.limit) || 8).map((item) =>
          h(
            'div',
            { class: 'feed-row' },
            h('span', null, truncate(readPath(item, widget.config.titlePath) || JSON.stringify(item).slice(0, 40), 42)),
            h('span', null, String(readPath(item, widget.config.valuePath) ?? '—').slice(0, 24))
          )
        )
      );
      if (!items.length) list.append(h('div', { class: 'hint' }, 'No items at that path.'));
    }, Math.max(5, Number(widget.config.intervalSec) || 30) * 1000);
    return { el, destroy: stop };
  },

  'mqtt-feed'(body, widget, ctx) {
    const config = widget.config;
    const value = h('div', { class: 'big-value' }, '—');
    const label = h('div', { class: 'hint' }, config.label || config.topic || 'MQTT');
    const status = h('div', { class: 'hint' }, 'connecting…');
    const el = h('div', { class: 'stack', style: { gap: '4px', height: '100%', 'justify-content': 'center' } }, value, label, status);
    if (!config.brokerUrl || !config.topic) {
      status.textContent = 'Set broker and topic in Widget Studio';
      return { el, destroy() {} };
    }
    ctx.api.mqtt
      .subscribe(config.brokerUrl, config.topic)
      .then((result) => {
        status.textContent = result.ok ? 'live' : result.error || 'not connected';
      })
      .catch((error) => {
        status.textContent = error.message;
      });
    const unsubscribe = ctx.onMqtt((message) => {
      if (message.topic !== config.topic) return;
      let payload = message.payload;
      try {
        payload = JSON.parse(message.payload);
      } catch {
        /* text */
      }
      const picked = config.valuePath
        ? String(config.valuePath)
            .split('.')
            .reduce((cursor, part) => (cursor === null || cursor === undefined ? undefined : cursor[part]), payload)
        : payload;
      value.replaceChildren(h('span', null, String(picked ?? '—').slice(0, 20)), h('span', { class: 'unit' }, config.unit || ''));
      status.textContent = timeAgo(new Date(message.at).toISOString());
    });
    return { el, destroy: unsubscribe };
  },

  'websocket-feed'(body, widget, ctx) {
    const value = h('div', { class: 'big-value' }, '—');
    const label = h('div', { class: 'hint' }, widget.config.label || 'WebSocket');
    const status = h('div', { class: 'hint' }, 'connecting…');
    const el = h('div', { class: 'stack', style: { gap: '4px', height: '100%', 'justify-content': 'center' } }, value, label, status);
    if (!widget.config.url) {
      status.textContent = 'Set a WebSocket URL in Widget Studio';
      return { el, destroy() {} };
    }
    ctx.api.stream.start(widget).then((result) => {
      status.textContent = result.ok ? 'live' : result.error || 'failed';
    });
    const unsubscribe = ctx.onStream((message) => {
      if (message.widgetId !== widget.id) return;
      if (message.error) {
        status.textContent = message.error;
        return;
      }
      if (message.data && message.data.status) {
        status.textContent = message.data.status;
        return;
      }
      if (message.data && message.data.value !== undefined) {
        value.replaceChildren(
          h('span', null, String(message.data.value).slice(0, 20)),
          h('span', { class: 'unit' }, widget.config.unit || '')
        );
      }
    });
    return {
      el,
      destroy() {
        unsubscribe();
        ctx.api.stream.stop(widget.id).catch(() => {});
      },
    };
  },

  clock(body, widget, ctx) {
    const time = h('div', { class: 'big-value' }, '--:--');
    const date = h('div', { class: 'hint' }, '');
    const el = h('div', { class: 'stack', style: { gap: '2px', height: '100%', 'justify-content': 'center' } }, time, date);
    const tick = () => {
      const now = new Date();
      time.textContent = now.toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
        second: widget.config.showSeconds === false ? undefined : '2-digit',
      });
      date.textContent = [widget.config.label, now.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })].filter(Boolean).join(' · ');
    };
    tick();
    const timer = setInterval(tick, 1000);
    return { el, destroy: () => clearInterval(timer) };
  },

  embed(body, widget, ctx) {
    return embedTile(widget, ctx);
  },

  __fallback(body, widget, ctx) {
    return {
      el: h(
        'div',
        { class: 'stack' },
        h('div', { class: 'widget-error' }, `Unknown widget type “${widget.kind}”.`),
        h('div', { class: 'hint' }, 'It was imported from a newer version. Edit or remove it.')
      ),
      destroy() {},
    };
  },
};

export function renderBody(kind, body, widget, ctx) {
  const renderer = RENDERERS[kind] || RENDERERS.__fallback;
  return renderer(body, widget, ctx);
}

export const WIDGET_IDS = Object.keys(RENDERERS).filter((id) => !id.startsWith('__'));

export { sparkline, gaugeSvg, embedWebview };
