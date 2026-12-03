'use strict';
/**
 * Backup, recovery and diagnostics.
 *
 * Recovery is a product feature, not an afterthought: every reset is a real
 * restore of a snapshot, every export is a single validated JSON bundle, and
 * Maintenance Mode reports what is actually true about the install.
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const schema = require('../shared/schema');

function dirSize(dir) {
  let total = 0;
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) total += dirSize(full);
      else {
        try {
          total += fs.statSync(full).size;
        } catch {
          /* file vanished */
        }
      }
    }
  } catch {
    return 0;
  }
  return total;
}

function createRecoveryService(deps) {
  const { store, dataDir, exportDir } = deps;
  if (!store) throw new Error('recovery service needs a store');

  function listBackups() {
    return store.listBackups().map((entry) => ({
      id: entry.id,
      reason: entry.reason,
      size: entry.size,
      modifiedAt: entry.modifiedAt,
      createdAt: entry.createdAt,
    }));
  }

  function restore(backupId) {
    const state = store.restore(backupId);
    return { restored: backupId, state };
  }

  function resetLayout(options) {
    const opts = options || {};
    const before = store.get();
    const state = store.get();
    state.dashboards = state.dashboards.map((dashboard) => {
      if (opts.dashboardId && dashboard.id !== opts.dashboardId) return dashboard;
      return Object.assign({}, dashboard, {
        widgets: dashboard.widgets.map((widget) => ({ ...widget, x: widget.x, y: widget.y })),
      });
    });
    // Repack every dashboard so overlapping or off-grid widgets return to a clean flow.
    state.dashboards = state.dashboards.map((dashboard) =>
      schema.sanitiseDashboard(Object.assign({}, dashboard, { updatedAt: new Date().toISOString() }))
    );
    store.replace(state, { reason: 'reset-layout' });
    return { dashboards: state.dashboards.length, previousDashboardCount: before.dashboards.length };
  }

  function resetConfig() {
    const current = store.get();
    const fresh = schema.defaultState();
    fresh.devices = current.devices; // devices are user data, not configuration
    // Name the rollback point explicitly so the Recovery Centre explains itself.
    store.snapshot('pre-reset-config');
    store.replace(fresh, { reason: 'reset-config', snapshot: false });
    return { restoredDefaults: true, devicesKept: fresh.devices.length };
  }

  function exportBundle(targetFile) {
    const bundle = store.exportBundle();
    const file = targetFile || path.join(exportDir, `helios-export-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(bundle, null, 1), 'utf8');
    return { file, bytes: fs.statSync(file).size, dashboards: bundle.state.dashboards.length, devices: bundle.state.devices.length };
  }

  function importBundle(bundle, mode) {
    return store.importBundle(bundle, { mode: mode || 'replace' });
  }

  function importFile(file, mode) {
    const text = fs.readFileSync(file, 'utf8');
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new Error(`import is not valid JSON: ${error.message}`);
    }
    importBundle(parsed, mode);
    return { imported: true, mode: mode || 'replace' };
  }

  async function diagnostics(context) {
    const ctx = context || {};
    const state = store.get();
    const checks = [];
    const add = (name, ok, detail, severity) => checks.push({ name, ok, detail, severity: severity || (ok ? 'ok' : 'error') });

    let writable = false;
    try {
      const probe = path.join(dataDir, '.write-test');
      fs.writeFileSync(probe, 'ok', 'utf8');
      fs.unlinkSync(probe);
      writable = true;
    } catch {
      writable = false;
    }
    add('Data folder writable', writable, dataDir);
    add('State validates', schema.validateState(state).length === 0, schema.validateState(state).join('; ') || 'schema ok');
    add(
      'Credential encryption',
      Boolean(ctx.secrets && ctx.secrets.encryptionAvailable),
      ctx.secrets && ctx.secrets.backend ? ctx.secrets.backend : 'unknown',
      ctx.secrets && ctx.secrets.encryptionAvailable ? 'ok' : 'warning'
    );
    add(
      'Dashboards',
      state.dashboards.length > 0,
      `${state.dashboards.length} dashboards, ${state.dashboards.reduce((sum, d) => sum + d.widgets.length, 0)} widgets`
    );
    add('Devices', true, `${state.devices.length} configured`, 'info');
    add(
      'Snapshots',
      listBackups().length > 0,
      `${listBackups().length} rollback points`,
      listBackups().length ? 'ok' : 'warning'
    );
    if (ctx.pluginErrors && ctx.pluginErrors.length) {
      add('Plugins', false, ctx.pluginErrors.join('; '), 'error');
    } else {
      add('Plugins', true, `${ctx.pluginCount || 0} plugins loaded`);
    }
    if (ctx.ai) {
      add('Local AI reachable', Boolean(ctx.ai.reachable), ctx.ai.detail || '', ctx.ai.reachable ? 'ok' : 'warning');
    }
    const mem = process.memoryUsage();
    add('Main process memory', true, `${Math.round(mem.rss / 1024 / 1024)} MB RSS`, 'info');

    return {
      generatedAt: new Date().toISOString(),
      platform: `${os.type()} ${os.release()} (${os.arch()})`,
      versions: { node: process.versions.node, chrome: process.versions.chrome, electron: process.versions.electron || 'n/a' },
      dataDir,
      dataBytes: dirSize(dataDir),
      auditFileBytes: ctx.auditFile ? safeSize(ctx.auditFile) : 0,
      checks,
      ok: checks.every((check) => check.severity !== 'error'),
    };
  }

  function safeSize(file) {
    try {
      return fs.statSync(file).size;
    } catch {
      return 0;
    }
  }

  return { listBackups, restore, resetLayout, resetConfig, exportBundle, importBundle, importFile, diagnostics };
}

module.exports = { createRecoveryService, dirSize };
