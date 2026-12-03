/* Plugins: what is loaded, what each can do, and what it explicitly cannot. */
import { h, timeAgo } from '../util.js';
import { App } from '../state.js';
import { api } from '../api.js';
import { toast, confirmDialog } from '../ui.js';

export function render(host, app) {
  const diagnostics = App.pluginDiagnostics || { errors: [], loaded: 0, userPlugins: { loaded: [], blocked: [] } };
  const cards = h('div', { class: 'grid-2' });

  for (const plugin of App.plugins) {
    cards.append(
      h(
        'div',
        { class: 'plugin-card' },
        h(
          'h3',
          null,
          plugin.name,
          h('span', { class: 'cap' }, `v${plugin.version}`),
          h('span', { class: 'cap' }, plugin.builtin ? 'built in' : 'user plugin')
        ),
        h('div', { class: 'hint' }, plugin.description),
        h(
          'div',
          { class: 'plugin-caps' },
          ...plugin.deviceTypes.map((type) => h('span', { class: 'cap' }, type)),
          ...plugin.capabilities.map((cap) => h('span', { class: `cap ${cap.destructive ? 'destructive' : ''}` }, cap.label))
        ),
        plugin.limitations && plugin.limitations.length
          ? h('div', null, h('div', { class: 'section-title' }, 'Limitations'), h('ul', { class: 'limitations' }, ...plugin.limitations.map((item) => h('li', null, item))))
          : null,
        h('div', { class: 'hint' }, plugin.permissions && plugin.permissions.length ? `Requests: ${plugin.permissions.join(', ')}` : 'No special permissions')
      )
    );
  }

  const errors = h('div', { class: 'stack' });
  if (diagnostics.errors && diagnostics.errors.length) {
    for (const error of diagnostics.errors) errors.append(h('div', { class: 'widget-error' }, error));
  } else {
    errors.append(h('div', { class: 'hint' }, 'All plugin manifests validated and loaded.'));
  }

  const blocked = (diagnostics.userPlugins && diagnostics.userPlugins.blocked) || [];
  const userBox = h(
    'div',
    { class: 'stack' },
    h('div', { class: 'hint' }, `User plugin folder: ${diagnostics.directory || 'data/plugins'}`),
    blocked.length
      ? h(
          'div',
          { class: 'stack' },
          h('div', { class: 'section-title' }, `${blocked.length} plugin file(s) present but not loaded`),
          ...blocked.map((entry) => h('div', { class: 'hint mono' }, `${entry.file} · ${entry.reason} · sha256 ${entry.hash.slice(0, 12)}…`))
        )
      : h('div', { class: 'hint' }, 'No user plugin files found.'),
    h(
      'div',
      { style: { display: 'flex', gap: '8px', 'flex-wrap': 'wrap' } },
      h(
        'button',
        {
          class: App.state.settings.allowUserPlugins ? 'danger' : 'ghost',
          disabled: !App.auth.permissions['plugin.install'],
          onclick: async () => {
            const next = !App.state.settings.allowUserPlugins;
            if (next) {
              const confirmed = await confirmDialog(
                'User plugins are JavaScript running with full main-process privileges. Only enable this for code you have read and trust. Helios records a SHA-256 of every loaded file.',
                { okLabel: 'I trust these files', danger: true }
              );
              if (!confirmed) return;
            }
            try {
              const result = await api.plugins.setUserEnabled(next);
              App.state.settings.allowUserPlugins = next;
              const listing = await api.plugins.list();
              App.plugins = listing.plugins;
              App.pluginDiagnostics = listing.diagnostics;
              toast(next ? 'User plugins enabled' : 'User plugins disabled', 'ok');
              app.reload();
            } catch (error) {
              toast(error.message, 'error');
            }
          },
        },
        App.state.settings.allowUserPlugins ? 'Disable user plugins' : 'Enable user plugins'
      ),
      h(
        'button',
        {
          class: 'ghost',
          onclick: async () => {
            const listing = await api.plugins.list();
            App.plugins = listing.plugins;
            App.pluginDiagnostics = listing.diagnostics;
            toast('Plugin registry refreshed', 'ok');
            app.reload();
          },
        },
        'Refresh'
      )
    )
  );

  host.replaceChildren(
    h(
      'div',
      { class: 'page-head' },
      h('div', null, h('h1', { class: 'page-title' }, 'Plugins'), h('div', { class: 'page-sub' }, `${App.plugins.length} adapters loaded · new device types are added as plugins, never as core changes`))
    ),
    h(
      'div',
      { class: 'panel', style: { 'margin-bottom': '14px' } },
      h('div', { class: 'panel-head' }, h('h2', null, 'Registry health'), h('span', { class: 'badge ' + (diagnostics.errors && diagnostics.errors.length ? 'offline' : 'online') }, diagnostics.errors && diagnostics.errors.length ? 'errors' : 'healthy')),
      h('div', { class: 'panel-body stack' }, h('div', { class: 'kv' }, h('span', null, 'Loaded'), h('span', null, String(App.plugins.length))), h('div', { class: 'kv' }, h('span', null, 'Plugin errors'), h('span', null, String((diagnostics.errors || []).length))), errors)
    ),
    h('div', { class: 'panel', style: { 'margin-bottom': '14px' } }, h('div', { class: 'panel-head' }, h('h2', null, 'User plugins')), h('div', { class: 'panel-body' }, userBox)),
    h('div', { class: 'panel', 'margin-bottom': '14px' }, h('div', { class: 'panel-head' }, h('h2', null, 'Installed adapters')), h('div', { class: 'panel-body' }, cards))
  );
  void timeAgo;
}
