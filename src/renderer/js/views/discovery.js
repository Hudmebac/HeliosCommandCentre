/* Discovery: SSDP + mDNS + ARP + port scan, with evidence shown per host. */
import { h, timeAgo, truncate } from '../util.js';
import { App } from '../state.js';
import { api } from '../api.js';
import { toast, field, textInput, numberInput, checkbox, emptyState } from '../ui.js';
import { openDeviceEditor } from './devices.js';

export function render(host, app) {
  const settings = App.state.settings.netScan;
  const subnet = textInput(settings.subnet || '', { placeholder: 'leave blank for this PC’s /24' });
  const hosts = textInput('', { placeholder: 'optional: 192.168.0.20, 192.168.0.40-60' });
  const ports = textInput(settings.ports || '');
  const deep = checkbox(false, 'Deep scan (probe every address in the subnet)');
  const timeout = numberInput(App.state.settings.discoveryTimeoutSec || 6, { min: 2, max: 30 });
  const progress = h('div', { class: 'hint' }, App.discovery.running ? 'Scanning…' : 'Ready');
  const scanButton = h('button', { class: 'primary' }, 'Scan network');
  const report = App.discovery.last;
  const resultsHost = h('div', { class: 'stack' });

  scanButton.addEventListener('click', async () => {
    scanButton.disabled = true;
    progress.textContent = 'Starting…';
    App.discovery.running = true;
    try {
      const scan = await api.discovery.scan({
        subnet: subnet.value.trim() || undefined,
        hosts: hosts.value.trim() || undefined,
        ports: ports.value.trim() || undefined,
        deep: deep.input.checked,
        timeoutSec: Number(timeout.value) || 6,
      });
      App.discovery.last = scan;
      App.discovery.running = false;
      progress.textContent = `Finished: ${scan.summary.responsive} responsive of ${scan.summary.candidates} probed.`;
      renderResults(resultsHost, scan, app);
      toast(`Discovery complete: ${scan.summary.responsive} hosts`, 'ok');
    } catch (error) {
      App.discovery.running = false;
      progress.textContent = error.message;
      toast(error.message, 'error');
    } finally {
      scanButton.disabled = false;
    }
  });

  host.replaceChildren(
    h(
      'div',
      { class: 'page-head' },
      h('div', null, h('h1', { class: 'page-title' }, 'Device discovery'), h('div', { class: 'page-sub' }, 'SSDP, mDNS, ARP and unauthenticated TCP/HTTP fingerprints — read-only'))
    ),
    h(
      'div',
      { class: 'panel' },
      h('div', { class: 'panel-head' }, h('h2', null, 'Scan'), h('span', { class: 'hint' }, 'Nothing is changed on any device')),
      h(
        'div',
        { class: 'panel-body stack' },
        h('div', { class: 'field-grid' }, field('Subnet (CIDR or base address)', subnet), field('Only these hosts', hosts, 'Skips the subnet sweep. Accepts a comma list or a range like 192.168.0.40-60.'), field('Ports', ports), field('Timeout (seconds)', timeout)),
        deep.node,
        h('div', { style: { display: 'flex', gap: '10px', 'align-items': 'center', 'flex-wrap': 'wrap' } }, scanButton, progress),
        App.discovery.running ? h('div', { class: 'meter' }, h('i', { style: { width: '60%' } })) : null
      )
    ),
    h('div', { class: 'hint', style: { 'margin-top': '10px' } }, 'Helios never guesses passwords and never submits a login form during discovery. Every classification below is an inference from banners and open ports.'),
    resultsHost
  );

  if (App.discovery.running) {
    progress.textContent = 'Scanning…';
  }
  if (report) {
    renderResults(resultsHost, report, app);
    progress.textContent = `Last scan ${timeAgo(report.finishedAt)}: ${report.summary.responsive} responsive hosts.`;
  }
  if (App.discovery.autoScan) {
    App.discovery.autoScan = false;
    scanButton.click();
  }
}

function renderResults(container, scan, app) {
  const devicesByHost = new Map(
    (App.state ? App.state.devices : [])
      .filter((device) => device.host)
      .map((device) => [String(device.host).toLowerCase(), device])
  );
  const savedNames = Object.assign({}, (App.state && App.state.settings && App.state.settings.netScan && App.state.settings.netScan.names) || {});
  const rows = scan.hosts.map((host) => {
    const suggestion = host.suggestion;
    const identity = host.upnp
      ? [host.upnp.friendlyName, host.upnp.manufacturer, host.upnp.modelName, host.upnp.modelNumber].filter(Boolean)
      : [];
    const device = devicesByHost.get(String(host.ip).toLowerCase()) || null;
    const added = Boolean(device);
    const knownAs = device ? device.name : savedNames[host.ip] || '';
    const copyIp = h(
      'button',
      {
        class: 'mini-btn',
        title: `Copy ${host.ip} to the clipboard`,
        onclick: async () => {
          try {
            await api.clipboard.write(host.ip);
            toast(`Copied ${host.ip}`, 'ok');
          } catch (error) {
            toast(error.message, 'error');
          }
        },
      },
      'Copy IP'
    );
    const nameInput = textInput(knownAs, { placeholder: 'Name this device', maxlength: '80', 'aria-label': `Known as for ${host.ip}` });
    const saveName = h('button', { class: 'mini-btn', title: 'Save this name' }, 'Save');
    const clearName = !device && knownAs
      ? h('button', { class: 'mini-btn', title: 'Clear the saved name' }, 'Clear')
      : null;
    let saving = false;
    let known = knownAs;
    const commitName = async () => {
      if (saving) return;
      const value = nameInput.value.trim().slice(0, 80);
      if (!value) {
        if (device) {
          nameInput.value = known;
          toast('A device name cannot be empty', 'error');
        } else {
          const names = Object.assign({}, (App.state.settings.netScan && App.state.settings.netScan.names) || {});
          delete names[host.ip];
          try {
            await api.settings.update({ netScan: { names } });
            toast('Saved name cleared', 'ok');
            app.reload();
          } catch (error) {
            toast(error.message, 'error');
          }
        }
        return;
      }
      if (value === known) return;
      saving = true;
      saveName.disabled = true;
      try {
        if (device) {
          await api.devices.update(device.id, { name: value });
          toast(`Renamed to ${value}`, 'ok');
        } else {
          const names = Object.assign({}, (App.state.settings.netScan && App.state.settings.netScan.names) || {}, { [host.ip]: value });
          await api.settings.update({ netScan: { names } });
          toast(`Saved as ${value}`, 'ok');
        }
        known = value;
        app.reload();
      } catch (error) {
        nameInput.value = known;
        toast(error.message, 'error');
      } finally {
        saving = false;
        saveName.disabled = false;
      }
    };
    saveName.addEventListener('click', () => commitName());
    nameInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        commitName();
      }
    });
    nameInput.addEventListener('blur', () => {
      if (nameInput.value.trim() && nameInput.value.trim() !== known) commitName();
    });
    if (clearName) {
      clearName.addEventListener('click', () => {
        nameInput.value = '';
        commitName();
      });
    }
    const nameCell = h(
      'td',
      null,
      h('div', { class: 'known-as' }, nameInput, saveName, clearName),
      h('div', { class: 'hint' }, device ? 'Renames the saved device' : 'Saved for this IP address')
    );
    return h(
      'tr',
      null,
      h(
        'td',
        { class: 'mono' },
        h('div', { class: 'host-actions' }, h('span', null, host.ip), copyIp),
        h('div', { class: 'hint' }, [host.hostname, host.vendor, host.mac].filter(Boolean).join(' · '))
      ),
      nameCell,
      h(
        'td',
        null,
        h('span', { class: 'badge' }, suggestion.type),
        h('div', { class: 'hint' }, `${suggestion.plugin} · ${Math.round(suggestion.confidence * 100)}%`)
      ),
      h('td', { class: 'mono' }, host.openPorts.length ? host.openPorts.join(', ') : '—'),
      h(
        'td',
        null,
        identity.length
          ? h('div', null, h('div', null, truncate(identity[0], 40)), h('div', { class: 'hint' }, identity.slice(1).join(' · ') || 'UPnP identity'))
          : host.http && host.http.ok
            ? truncate(host.http.title || host.http.server || 'HTTP', 40)
            : '—'
      ),
      h('td', { class: 'hint', style: { 'max-width': '280px' } }, suggestion.evidence.join('; ')),
      h(
        'td',
        null,
        added
          ? h('span', { class: 'badge ok' }, 'Added')
          : h(
              'button',
              {
                class: 'mini-btn',
                onclick: () =>
                  openDeviceEditor(
                    null,
                    () => app.reload(),
                    {
                      name: knownAs || (host.upnp && host.upnp.friendlyName) || host.hostname || `${suggestion.type} ${host.ip.split('.').pop()}`,
                      type: suggestion.type,
                      pluginId: suggestion.plugin,
                      host: host.ip,
                      port:
                        suggestion.type === 'tapo_light' || suggestion.type === 'tapo_plug'
                          ? 80
                          : suggestion.plugin === 'tuya'
                            ? 6668
                            : suggestion.plugin === 'tplink'
                              ? 9999
                              : suggestion.plugin === 'androidtv'
                                ? 5555
                                : host.openPorts.length
                                  ? host.openPorts[0]
                                  : 0,
                      manufacturer: (host.upnp && host.upnp.manufacturer) || (host.http && host.http.server) || host.vendor || '',
                      model: (host.upnp && host.upnp.modelName) || '',
                      capabilities: Object.assign(
                        {},
                        host.ssdp && host.ssdp[0] && host.ssdp[0].location
                          ? { descriptionUrl: host.ssdp[0].location }
                          : {},
                        suggestion.plugin === 'androidtv' && host.openPorts.includes(7000)
                          ? { adbPort: 5555, airplayPort: 7000 }
                          : {}
                      ),
                      notes: `Discovered ${new Date().toISOString()}. Evidence: ${suggestion.evidence.join('; ')}`,
                    }
                  ),
              },
              'Add'
            )
      )
    );
  });

  const panel = h(
      'div',
      { class: 'panel', style: { 'margin-top': '14px' } },
      h(
        'div',
        { class: 'panel-head' },
        h('h2', null, `Results · ${scan.hosts.length} hosts`),
        h(
          'div',
          { style: { display: 'flex', gap: '8px', 'align-items': 'center' } },
          h('span', { class: 'hint' }, scan.targeted ? 'targeted scan' : scan.deep ? 'deep scan' : 'quick scan'),
          h(
            'button',
            {
              class: 'ghost small',
              onclick: async () => {
                try {
                  const saved = await api.discovery.report(scan);
                  toast(`Report written to ${saved.file}`, 'ok');
                } catch (error) {
                  toast(error.message, 'error');
                }
              },
            },
            'Save report'
          )
        )
      ),
      h('div', { class: 'panel-body', style: { padding: '0' } },
        scan.hosts.length
          ? h(
              'table',
              { class: 'table' },
              h('thead', null, h('tr', null, h('th', null, 'Host'), h('th', null, 'Known as'), h('th', null, 'Inference'), h('th', null, 'Open ports'), h('th', null, 'Identity'), h('th', null, 'Evidence'), h('th', null, ''))),
              h('tbody', null, ...rows)
            )
          : emptyState('No responsive hosts', 'Try a deep scan, or widen the subnet.')
      )
    );
  // replaceChildren(null) would append a literal "null" text node.
  const warningPanel = scan.warnings.length
    ? h('div', { class: 'panel', style: { 'margin-top': '12px' } }, h('div', { class: 'panel-body stack' }, h('div', { class: 'section-title' }, 'Warnings'), ...scan.warnings.map((warning) => h('div', { class: 'hint' }, `• ${warning}`))))
    : null;
  container.replaceChildren(panel, ...(warningPanel ? [warningPanel] : []));
}
