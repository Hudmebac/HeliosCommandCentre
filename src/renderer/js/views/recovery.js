/* Recovery Centre: rollback points, resets, export/import, diagnostics and audit. */
import { h, timeAgo, formatBytes } from '../util.js';
import { App, setState } from '../state.js';
import { api } from '../api.js';
import { toast, confirmDialog, openModal, field, selectInput } from '../ui.js';

export function render(host, app) {
  const backupsHost = h('div', { class: 'stack' }, h('div', { class: 'hint' }, 'Loading rollback points…'));
  const diagnosticsHost = h('div', { class: 'stack' });
  const auditHost = h('div', { class: 'stack' });
  const auditSearch = h('input', { type: 'search', placeholder: 'Filter audit trail…' });

  const loadBackups = async () => {
    try {
      const backups = await api.recovery.list();
      backupsHost.replaceChildren();
      if (!backups.length) {
        backupsHost.append(h('div', { class: 'hint' }, 'No rollback points yet. One is created before every structural change.'));
        return;
      }
      backupsHost.append(
        h(
          'table',
          { class: 'table' },
          h('thead', null, h('tr', null, h('th', null, 'When'), h('th', null, 'Reason'), h('th', null, 'Size'), h('th', null, ''))),
          h(
            'tbody',
            null,
            ...backups.slice(0, 25).map((backup) =>
              h(
                'tr',
                null,
                h('td', null, timeAgo(backup.modifiedAt)),
                h('td', null, backup.reason),
                h('td', { class: 'mono' }, formatBytes(backup.size)),
                h(
                  'td',
                  null,
                  h(
                    'button',
                    {
                      class: 'mini-btn',
                      onclick: async () => {
                        const confirmed = await confirmDialog(`Restore the state from ${new Date(backup.modifiedAt).toLocaleString()}? The current state is snapshotted first, so this is reversible.`);
                        if (!confirmed) return;
                        try {
                          const state = await api.recovery.restore(backup.id);
                          setState(state, 'restore');
                          toast('Rollback complete', 'ok');
                          app.reload();
                        } catch (error) {
                          toast(error.message, 'error');
                        }
                      },
                    },
                    'Restore'
                  )
                )
              )
            )
          )
        )
      );
    } catch (error) {
      backupsHost.replaceChildren(h('div', { class: 'widget-error' }, error.message));
    }
  };

  const loadDiagnostics = async () => {
    diagnosticsHost.replaceChildren(h('div', { class: 'hint' }, 'Running diagnostics…'));
    try {
      const report = await api.recovery.diagnostics();
      diagnosticsHost.replaceChildren(
        h('div', { class: 'kv' }, h('span', null, 'Platform'), h('span', { class: 'mono' }, report.platform)),
        h('div', { class: 'kv' }, h('span', null, 'Runtime'), h('span', { class: 'mono' }, `electron ${report.versions.electron} · chrome ${report.versions.chrome} · node ${report.versions.node}`)),
        h('div', { class: 'kv' }, h('span', null, 'Data folder'), h('span', { class: 'mono' }, report.dataDir)),
        h('div', { class: 'kv' }, h('span', null, 'Data size'), h('span', null, formatBytes(report.dataBytes))),
        ...report.checks.map((check) =>
          h(
            'div',
            { class: `check-row ${check.severity}` },
            h('span', { class: 'mark' }, check.ok ? '✓' : check.severity === 'warning' ? '!' : '✕'),
            h('div', null, h('div', null, check.name), h('div', { class: 'hint' }, check.detail || ''))
          )
        )
      );
    } catch (error) {
      diagnosticsHost.replaceChildren(h('div', { class: 'widget-error' }, error.message));
    }
  };

  const loadAudit = async (term) => {
    try {
      const rows = term ? await api.audit.search(term, 120) : await api.audit.tail(120);
      auditHost.replaceChildren();
      if (!rows.length) {
        auditHost.append(h('div', { class: 'hint' }, 'Audit trail is empty.'));
        return;
      }
      for (const row of rows) {
        auditHost.append(
          h(
            'div',
            { class: 'audit-line' },
            h('span', { class: 'ts' }, new Date(row.ts).toLocaleString()),
            h('span', { class: 'action' }, auditLabel(row.action)),
            h('span', null, row.target || ''),
            h('span', { class: row.result === 'error' ? 'widget-error' : 'hint' }, row.result || ''),
            row.detail && Object.keys(row.detail).length ? h('span', { class: 'hint mono' }, JSON.stringify(row.detail).slice(0, 120)) : null
          )
        );
      }
    } catch (error) {
      auditHost.replaceChildren(h('div', { class: 'widget-error' }, error.message));
    }
  };

  let debounceTimer = null;
  auditSearch.addEventListener('input', () => {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => loadAudit(auditSearch.value.trim() || undefined), 250);
  });

  host.replaceChildren(
    h('div', { class: 'page-head' }, h('div', null, h('h1', { class: 'page-title' }, 'Recovery Centre'), h('div', { class: 'page-sub' }, 'Rollback points, resets, portable exports and diagnostics'))),
    h(
      'div',
      { class: 'grid-2' },
      h(
        'div',
        { class: 'panel' },
        h('div', { class: 'panel-head' }, h('h2', null, 'Rollback points'), h('button', { class: 'ghost small', onclick: loadBackups }, 'Refresh')),
        h('div', { class: 'panel-body' }, backupsHost)
      ),
      h(
        'div',
        { class: 'panel' },
        h('div', { class: 'panel-head' }, h('h2', null, 'Reset & restore')),
        h(
          'div',
          { class: 'panel-body stack' },
          h('div', { class: 'hint' }, 'Every action here creates a snapshot first, so it can itself be undone.'),
          h(
            'button',
            {
              class: 'ghost',
              onclick: async () => {
                const confirmed = await confirmDialog('Repack every dashboard so widgets flow without overlap? Layout positions are recalculated.');
                if (!confirmed) return;
                try {
                  const result = await api.recovery.resetLayout();
                  toast(`Layout reset across ${result.dashboards} dashboards`, 'ok');
                  app.reload();
                } catch (error) {
                  toast(error.message, 'error');
                }
              },
            },
            'Reset dashboard layout'
          ),
          h(
            'button',
            {
              class: 'danger',
              onclick: async () => {
                const confirmed = await confirmDialog('Reset configuration to defaults? Devices are kept; dashboards, theme and preferences are replaced. A rollback point is created.', { okLabel: 'Reset configuration' });
                if (!confirmed) return;
                try {
                  let result = await api.recovery.resetConfig();
                  if (result.needsConfirmation) {
                    const token = await api.confirm(result.confirmationKind, result.confirmationTarget, result.prompt);
                    result = await api.recovery.resetConfig(token.token);
                  }
                  App.chat = [];
                  const state = await api.state();
                  setState(state, 'reset-config');
                  toast('Configuration reset to defaults', 'ok');
                  app.reload(true);
                } catch (error) {
                  toast(error.message, 'error');
                }
              },
            },
            'Reset configuration'
          ),
          h(
            'div',
            { class: 'row', style: { 'margin-top': '6px' } },
            h('button', { class: 'primary', onclick: () => exportBundle() }, 'Export backup'),
            h('button', { class: 'ghost', onclick: () => openImport() }, 'Import backup')
          ),
          h('div', { class: 'hint' }, 'Export is a single JSON bundle: dashboards, devices, widget templates, theme and preferences. Credentials are never included.')
        )
      )
    ),
    h(
      'div',
      { class: 'panel', style: { 'margin-top': '14px' } },
      h('div', { class: 'panel-head' }, h('h2', null, 'Maintenance mode · diagnostics'), h('button', { class: 'ghost small', onclick: loadDiagnostics }, 'Run again')),
      h('div', { class: 'panel-body stack' }, diagnosticsHost)
    ),
    h(
      'div',
      { class: 'panel', style: { 'margin-top': '14px' } },
      h('div', { class: 'panel-head' }, h('h2', null, 'Audit trail'), h('span', { class: 'hint' }, 'Append-only · secrets redacted')),
      h('div', { class: 'panel-body stack' }, auditSearch, h('div', { style: { 'max-height': '320px', overflow: 'auto' } }, auditHost))
    )
  );

  async function exportBundle() {
    try {
      const result = await api.recovery.export();
      toast(`Backup written to ${result.file} (${formatBytes(result.bytes)})`, 'ok');
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  function openImport() {
    const textarea = h('textarea', { placeholder: 'Paste a Helios export bundle', style: { 'min-height': '140px' } });
    const mode = selectInput('replace', [
      { value: 'replace', label: 'Replace current configuration' },
      { value: 'merge', label: 'Merge into current configuration' },
    ]);
    const dialog = openModal({
      title: 'Import backup',
      wide: true,
      body: h('div', { class: 'stack' }, h('div', { class: 'hint' }, 'A snapshot of the current state is created before importing.'), field('Import mode', mode), textarea),
      footer: h(
        'div',
        { style: { display: 'flex', gap: '8px' } },
        h('button', { class: 'ghost', onclick: () => dialog.close() }, 'Cancel'),
        h(
          'button',
          {
            class: 'primary',
            onclick: async () => {
              try {
                const bundle = JSON.parse(textarea.value);
                const state = await api.recovery.import(bundle, undefined, mode.value);
                setState(state, 'import');
                dialog.close();
                toast('Backup imported', 'ok');
                app.reload(true);
              } catch (error) {
                toast(error.message, 'error');
              }
            },
          },
          'Import'
        )
      ),
    });
  }

  loadBackups();
  loadDiagnostics();
  loadAudit();
  return () => {
    clearTimeout(debounceTimer);
  };
}

/* Older builds logged the handler function itself. Keep those rows readable
   without pretending they carry a meaningful action name. */
function auditLabel(action) {
  const text = String(action || '').replace(/\s+/g, ' ').trim();
  if (!text) return 'ipc';
  if (text.length > 60 || text.includes('=>')) return 'ipc handler (legacy entry)';
  return text;
}
