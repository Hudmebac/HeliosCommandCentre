'use strict';
/**
 * Atomic JSON state store with rollback points.
 *
 * Every structural change is written through a temp file + rename so a crash
 * cannot leave a half-written state.json. A snapshot is taken before each
 * mutation, which is what the Recovery Centre restores from.
 */
const fs = require('node:fs');
const path = require('node:path');
const schema = require('../shared/schema');

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function createStore(options) {
  const opts = options || {};
  if (!opts.statePath) throw new Error('createStore requires a statePath');
  const statePath = opts.statePath;
  const backupDir = opts.backupDir || path.join(path.dirname(statePath), 'backups');
  const keep = Number.isFinite(opts.keep) ? opts.keep : 40;
  let cache = null;
  let lastSavedAt = 0;

  function readFileSafe(file) {
    try {
      const text = fs.readFileSync(file, 'utf8');
      return text.trim() ? JSON.parse(text) : null;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw new Error(`state file is unreadable: ${error.message}`);
    }
  }

  function writeAtomic(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 1), 'utf8');
    fs.renameSync(tmp, file);
  }

  function listSnapshotFiles() {
    try {
      return fs
        .readdirSync(backupDir)
        .filter((name) => name.endsWith('.json'))
        .sort()
        .map((name) => path.join(backupDir, name));
    } catch {
      return [];
    }
  }

  function prune() {
    const files = listSnapshotFiles();
    const removable = files.slice(0, Math.max(0, files.length - keep));
    for (const file of removable) {
      try {
        fs.unlinkSync(file);
      } catch {
        /* a locked snapshot is not worth failing the save over */
      }
    }
  }

  function snapshot(reason) {
    const state = cache || load();
    fs.mkdirSync(backupDir, { recursive: true });
    const name = `${stamp()}-${String(reason || 'change').replace(/[^a-z0-9_-]+/gi, '-').slice(0, 40)}.json`;
    const file = path.join(backupDir, name);
    writeAtomic(file, state);
    prune();
    return file;
  }

  function load() {
    if (cache) return cache;
    let raw = null;
    let corrupt = null;
    try {
      raw = readFileSafe(statePath);
    } catch (error) {
      corrupt = error.message;
    }
    if (corrupt) {
      // Preserve the broken file for inspection, then recover to defaults.
      try {
        fs.copyFileSync(statePath, `${statePath}.corrupt-${Date.now()}`);
      } catch {
        /* best effort */
      }
      cache = schema.migrateState({});
      writeAtomic(statePath, cache);
      cache.__repaired = [corrupt];
      return cache;
    }
    if (!raw) {
      cache = schema.defaultState();
      writeAtomic(statePath, cache);
      lastSavedAt = Date.now();
      return cache;
    }
    cache = schema.migrateState(raw);
    const errors = schema.validateState(cache);
    if (errors.length) {
      // Keep the bad file for inspection, then recover rather than brick the app.
      try {
        fs.copyFileSync(statePath, `${statePath}.corrupt-${Date.now()}`);
      } catch {
        /* best effort */
      }
      cache = schema.migrateState({});
      writeAtomic(statePath, cache);
      cache.__repaired = errors;
    }
    return cache;
  }

  function save() {
    const errors = schema.validateState(cache);
    if (errors.length) throw new Error(`refusing to save invalid state: ${errors.join('; ')}`);
    cache.updatedAt = new Date().toISOString();
    writeAtomic(statePath, cache);
    lastSavedAt = Date.now();
    return cache;
  }

  function get() {
    load();
    return structuredClone(cache);
  }

  /**
   * Mutate a copy; only commit when the mutation succeeds and the result
   * validates. A thrown mutator leaves the stored state untouched.
   */
  function update(mutator, meta) {
    const info = meta || {};
    load();
    const before = cache;
    if (info.snapshot !== false) snapshot(info.reason || 'update');
    const draft = structuredClone(before);
    const result = mutator(draft, structuredClone(before));
    cache = result && result.__state ? result.__state : draft;
    cache.version = schema.SCHEMA_VERSION;
    try {
      save();
    } catch (error) {
      cache = before;
      throw error;
    }
    return { state: get(), snapshot: info.snapshot === false ? null : lastSavedAt };
  }

  function replace(next, meta) {
    const info = meta || {};
    const previous = get();
    const migrated = schema.migrateState(next);
    const errors = schema.validateState(migrated);
    if (errors.length) throw new Error(`import rejected: ${errors.join('; ')}`);
    const file = info.snapshot === false ? null : snapshot(info.reason || 'replace');
    cache = migrated;
    save();
    return { file, previous };
  }

  function listBackups() {
    const entries = [];
    for (const file of listSnapshotFiles()) {
      let createdAt = null;
      try {
        createdAt = JSON.parse(fs.readFileSync(file, 'utf8')).updatedAt || null;
      } catch {
        createdAt = null;
      }
      const stat = fs.statSync(file);
      entries.push({
        id: path.basename(file),
        path: file,
        size: stat.size,
        modifiedAt: stat.mtime.toISOString(),
        createdAt,
        reason: parseReason(path.basename(file)),
      });
    }
    return entries.sort((a, b) => {
      if (a.modifiedAt === b.modifiedAt) return b.id.localeCompare(a.id);
      return a.modifiedAt < b.modifiedAt ? 1 : -1;
    });
  }

  function parseReason(name) {
    const match = /^\d{4}-\d{2}-\d{2}T[^-]+-[^-]+-[^-]+-[^-]+-([a-z0-9_-]+)\.json$/i.exec(name);
    return match ? match[1].replace(/_/g, ' ') : 'snapshot';
  }

  function restore(snapshotId) {
    const file = listSnapshotFiles().find((candidate) => path.basename(candidate) === snapshotId);
    if (!file) throw new Error('snapshot not found');
    const raw = readFileSafe(file);
    if (!raw) throw new Error('snapshot is empty or unreadable');
    const migrated = schema.migrateState(raw);
    const errors = schema.validateState(migrated);
    if (errors.length) throw new Error(`snapshot rejected: ${errors.join('; ')}`);
    snapshot('pre-restore');
    cache = migrated;
    save();
    return get();
  }

  function exportBundle() {
    const state = get();
    return {
      kind: 'helios-command-centre-export',
      schemaVersion: schema.SCHEMA_VERSION,
      exportedAt: new Date().toISOString(),
      state,
    };
  }

  function importBundle(bundle, options2) {
    const opts2 = options2 || {};
    if (!schema.isPlainObject(bundle) || bundle.kind !== 'helios-command-centre-export') {
      throw new Error('not a Helios export bundle');
    }
    const incoming = schema.migrateState(bundle.state);
    if (opts2.mode === 'merge') {
      const current = get();
      const dashboardIds = new Set(current.dashboards.map((d) => d.id));
      for (const dashboard of incoming.dashboards) {
        current.dashboards.push(
          dashboardIds.has(dashboard.id)
            ? Object.assign({}, dashboard, { id: schema.uid('dash'), name: `${dashboard.name} (imported)` })
            : dashboard
        );
      }
      const deviceIds = new Set(current.devices.map((d) => d.id));
      for (const device of incoming.devices) {
        if (!deviceIds.has(device.id)) current.devices.push(device);
      }
      current.widgetTemplates.push(...incoming.widgetTemplates);
      replace(current, { reason: 'import-merge' });
      return get();
    }
    replace(incoming, { reason: 'import-replace' });
    return get();
  }

  return {
    get,
    load,
    update,
    replace,
    snapshot,
    listBackups,
    restore,
    exportBundle,
    importBundle,
    get lastSavedAt() {
      return lastSavedAt;
    },
    get statePath() {
      return statePath;
    },
    get backupDir() {
      return backupDir;
    },
  };
}

module.exports = { createStore };
