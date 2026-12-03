# Backup and recovery

Recovery is treated as a product feature. Every structural change writes a
snapshot before it happens, and every reset is a restore of real data.

## What exists

| Location | Content |
| --- | --- |
| `data/state.json` | dashboards, devices, settings, theme, templates |
| `data/backups/*.json` | automatic rollback points (60 retained) |
| `data/secrets.json` | encrypted credential blobs (never backed up) |
| `data/audit.log.jsonl` | append-only audit trail (rotated at 5 MB) |
| `data/exports/` | dashboard packs, full backups, discovery reports |
| `data/state.json.corrupt-*` | preserved corrupt file if recovery was needed |

## Rollback points

Created automatically before: dashboard/widget changes, device add/update/remove,
credential changes, settings writes, imports, layout/config resets, restores.

Naming: `<timestamp>-<reason>.json`. The file contains the state **before** the
change, so restoring it undoes that change.

**Recovery → Rollback points → Restore.** The restore itself snapshots the current
state as `pre-restore`, so a mistaken restore is reversible.

## Reset layout

**Recovery → Reset dashboard layout** repacks every dashboard so widgets flow
without overlaps and stay on the 12-column grid. It snapshots first.

## Reset configuration

**Recovery → Reset configuration** restores default settings, theme, dashboards
(seven starter layouts) and clears templates. It **keeps your devices** — the
inventory is user data, not configuration.

It requires an owner session and a two-step confirmation, and writes
`pre-reset-config` first. Undo: restore that rollback point.

## Export and import

**Export backup** writes one JSON bundle:

```json
{ "kind": "helios-command-centre-export", "schemaVersion": 1,
  "exportedAt": "…", "state": { … } }
```

Contains dashboards, devices, widget templates, theme and preferences.
**Credentials are never included** — re-enter them after restoring on another PC.

**Import backup** validates the bundle (schema, duplicate ids, widget kinds) and
offers:

- **Replace** — swap configuration (device credentials stay, as they live in the
  vault keyed by credential id).
- **Merge** — append conflicting dashboards under an "(imported)" name, add device
  records with new ids, keep existing state.

A snapshot is taken before either mode consumes the file.

## Maintenance mode

**Recovery → Diagnostics** reports measured facts:

- platform and runtime versions, data folder and size
- state validates against the schema
- credential encryption available (DPAPI backend)
- plugin registry count and errors
- rollback point count
- local AI reachability
- main-process memory

Any red check is a real failure; amber means "degraded but usable" (e.g. no AI).

`npm run diagnose` performs the same class of checks without the UI.

## Corrupt state file

If `state.json` cannot be parsed or fails validation:

1. the file is copied to `state.json.corrupt-<timestamp>`
2. defaults are written, the app opens
3. the previous content is still on disk for inspection or manual repair

No silent data loss: the bad file is always preserved.

## Disaster recovery sequence

1. Install Helios on the new PC: `cd /d F:\HeliosCommandCentre`, then `npm install`.
   If `node_modules\electron\dist\electron.exe` is missing afterwards, run
   `node node_modules\electron\install.js`, then `npm start`.
2. **Recovery → Import backup** with your latest export.
3. Re-enter credentials per device (Devices → Credentials).
4. Probe each device; expect offline entries until credentials are restored.
5. If an import was wrong: restore the automatic `pre-import` snapshot.

## What recovery does not cover

- **Credentials**: deliberately excluded from backups. Re-enter them; this is a
  security boundary, not an oversight.
- **The Windows user profile / OS encryption keys**: if DPAPI keys are lost
  (new user account), stored credentials cannot be decrypted and must be replaced.
- **Device-side changes**: Helios never flashes firmware or resets devices, so
  there is nothing device-side to roll back. Destructive commands ask first.

## Tested behaviour

`tests/store.test.js` and `tests/recovery.test.js` verify:

- a throwing mutation leaves state untouched
- invalid state is refused and rolled back
- restore returns to a snapshot and snapshots the restore itself
- export/import round-trips; merge renames collisions and keeps devices
- corrupt state is preserved and recovered
- reset layout repacks overlaps
- reset config keeps devices and is reversible via `pre-reset-config`
- diagnostics reports failures honestly
