# Architecture

## Shape

```
┌──────────────────────────── Electron main process ────────────────────────────┐
│                                                                               │
│  main.js ──▶ protocol app:// ──▶ window (sandboxed renderer)                  │
│     │                                                                         │
│     ├─ store.js        atomic state.json + snapshots (data/backups)            │
│     ├─ secrets.js      safeStorage (DPAPI) vault, no plaintext fallback        │
│     ├─ authz.js        viewer < operator < owner, optional scrypt PIN          │
│     ├─ audit.js        append-only JSONL, secret redaction                     │
│     ├─ recovery.js     restore / reset / export / import / diagnostics         │
│     ├─ discovery.js    SSDP + mDNS + ARP + TCP + HTTP fingerprint              │
│     │    ├─ mdns.js    DNS-SD encoder/decoder (compression aware)              │
│     │    └─ netprobe.js TCP probe, ARP parse, CIDR expansion                   │
│     ├─ http.js         request/digest/basic/snapshot, size-capped              │
│     ├─ mqtt.js         MQTT 3.1.1 client (QoS 0)                               │
│     ├─ mqtt-manager.js shared broker connections + fan-out                     │
│     ├─ plugins/        registry + 13 adapters, timeouts, capability manifest    │
│     ├─ alexa.js        skill catalogue bridge: mapping notes, no cloud          │
│     ├─ alexa-account.js optional unofficial Amazon Alexa account bridge         │
│     ├─ telemetry.js    poller, bounded history, alerts, delta push             │
│     ├─ datasource.js   widget HTTP/JSON, snapshots, WebSocket feeds            │
│     ├─ ai.js           Ollama / OpenAI-compatible, deterministic drafting      │
│     └─ ipc.js          explicit, permission-checked, audited channels          │
└───────────────────────────────────────────────────────────────────────────────┘
                                    │ contextBridge (narrow API)
┌──────────────────────────── Renderer (sandboxed) ────────────────────────────┐
│ app.js shell · views (dashboard/devices/alexa/discovery/studio/plugins/ai/     │
│ recovery/settings) · grid.js drag+resize engine · widgets.js 20 renderers     │
│ theme.js token engine · ui.js modal/toast · state.js client cache            │
└───────────────────────────────────────────────────────────────────────────────┘
```

## Key decisions

### Electron with no bundler and no UI framework
Hand-written ES modules and CSS. No webpack/vite step, no React. Consequences:
startup does no bundle parse (measured 120 ms to hydrated UI), the code is
readable, and a widget cannot break the console because each renderer is wrapped
and unknown kinds fall back to a placeholder. Cost: more manual DOM code.

### `app://` origin instead of `file://`
ES modules are fetched with CORS semantics, and `file://` is an opaque origin, so
`<script type="module">` silently fails there (this was observed, not theorised).
A privileged `app` scheme (`standard`, `secure`, `corsEnabled`) serves only
`src/renderer/**` with explicit MIME types and path containment. No port is
opened; there is no listening socket anywhere in the app.

### State: one JSON file, snapshots before change
`store.update(mutator)` clones, mutates, validates against the schema, writes via
temp+rename, and only then commits. A throwing mutator leaves memory and disk
untouched. Every structural write snapshots first; `listBackups()` powers the
Recovery UI. Corrupt JSON is preserved as `state.json.corrupt-*` and recovered to
defaults instead of bricking the app.

### Plugins as data + three functions
A plugin is `{id, name, version, description, deviceTypes, capabilities,
permissions, limitations, probe, status, command}`. The registry validates the
manifest, binds calls with 15–25 s timeouts, and contains every exception. The
renderer never loads plugin code; it receives the manifest over IPC.

Capabilities carry `destructive: true` and a confirmation prompt. The IPC layer
refuses a destructive command unless it receives a single-use, 120-second token
created by a separate `confirm:create` call for that exact device+command.

### Telemetry in main, rendering in renderer
The poller keeps device status warm (concurrency 4, configurable interval),
maintains a 240-point ring per metric for graphs, and emits deltas. Dashboards
stay responsive when a device is slow because the renderer never waits on a
socket.

### Web embedding is isolated per host
`<webview>` guests get `nodeIntegration:false`, `contextIsolation:true`,
`sandbox:true`, their preload stripped, and a `persist:helios-embed-<host>`
partition. Non-HTTP(S) sources, cloud-metadata addresses and popups are refused.

### Security invariants
- Renderer: `contextIsolation`, `sandbox`, no Node, strict CSP (`script-src
  'self'`, `connect-src 'self'`), permission handlers deny everything.
- Credentials: only `safeStorage` (DPAPI). If encryption is unavailable, storing
  is refused rather than writing plaintext.
- IPC: explicit channel list, sender-origin check (`app://helios/`), permission
  check, audit record.
- No hidden remote access: the app opens no server socket and has no updater.

## Widget model

A widget is `{id, kind, title, deviceId, x, y, w, h, config}` on a 12-column grid
with fixed row units. `config` is a free-form object validated by the kind's
field catalogue in `src/shared/schema.js`; the same catalogue renders the Studio
form and the default values, so one definition drives both.

Data paths:

- **Device-bound kinds** (`status`, `device-control`, `camera`, `thermostat`,
  `media`) read telemetry or call plugin commands through IPC.
- **Source-bound kinds** (`graph`, `gauge`, `label`, `indicator`, `chart`,
  `json-feed`, `switch`, `button`) use `datasource.read()` in main, with dot-path
  mapping and per-widget interval caching.
- **Push kinds** (`mqtt-feed`, `websocket-feed`) subscribe once and receive
  events; subscriptions are released on widget destroy.
- **`embed`** creates the isolated webview described above.

Layout: drag from the header, resize from the corner, both pointer-capture based.
Position updates are persisted per widget; the server repacks on import so an
overlapping file cannot corrupt a layout.

## IPC surface (selected)

| Channel | Permission | Purpose |
| --- | --- | --- |
| `app:bootstrap` / `app:state:get` | app.read | full/lite state |
| `app:settings:update`, `theme:update` | config.write | preferences, tokens |
| `app:confirm:create` | app.read | mint single-use destructive token |
| `dashboard:*`, `widget:*`, `templates:*` | dashboard.write | layout CRUD |
| `device:add/update/remove` | device.configure | inventory |
| `device:credential:set/clear` | credentials.write | DPAPI vault |
| `device:probe/status/command` | device.control | plugin calls |
| `discovery:scan` | device.configure | read-only scan + progress stream |
| `data:read/snapshot/network/action` | app.read / device.control | widget data |
| `ai:*` | ai.use | local model |
| `recovery:restore`, `recovery:reset-config` | owner | rollback |
| `auth:unlock/lock/set-pin` | — / credentials.write | PIN session |

## Extension points

1. **New device type** → a plugin (docs/04). No core change.
2. **New widget** → add a field catalogue entry in `schema.js` and a renderer in
   `widgets.js`. Studio and defaults update automatically.
3. **New data transport** → add a reader in `datasource.js` and a field option.
4. **New dashboard pack** → export/import JSON; no code.

## Performance budget

| Metric | Measured |
| --- | --- |
| Renderer hydration (smoke) | 120 ms |
| Main RSS after boot | 106 MB |
| Main heap | 7 MB |
| Discovery, 20 hosts × 20 ports | 12.2 s |
| Telemetry poll | concurrency 4, 15 s default |

This is a baseline, not a tuned result; no optimisation was claimed without a
measurement.
