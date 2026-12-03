# Helios Command Centre

A local-first Windows desktop command centre for the devices, services and
web-managed systems on your home network. One console for Android TV boxes, LG
televisions, Sky equipment, cameras, routers, NAS units, smart-home hubs, MQTT
brokers, local AI services and anything with a web interface.

- **Local-first.** No Helios cloud, no telemetry, no account. State lives in
  `data/` next to the app.
- **Fast.** No bundler, no framework: an Electron main process and vanilla ES
  modules. The renderer hydrates in ~110–180 ms on this PC (measured by `npm run smoke`).
- **Extensible.** Every device family is a plugin with declared capabilities and
  honest limitations. Add a device type without touching the core.
- **Recoverable.** Every structural change snapshots state first. One-click
  rollback, portable JSON export, corruption recovery.
- **Safe by default.** Credentials encrypted with Windows DPAPI, renderer
  sandboxed with a strict CSP, destructive actions behind single-use
  confirmation tokens, full audit trail.

## Quick start

Requires Windows 10/11 and Node.js 20+ (built and tested on Node 24.18).

```bat
cd /d F:\HeliosCommandCentre
npm install
npm start
```

The `/d` is not optional in `cmd.exe`. A plain `cd F:\HeliosCommandCentre` only
remembers that directory on `F:` and leaves the prompt on `C:`, so every
following command runs in your home folder: `npm install` then installs the
wrong project and `npm start` answers `Missing script: "start"`.

`npm install` also downloads the Electron runtime. If
`node_modules\electron\dist\electron.exe` is missing afterwards (newer npm
releases block install scripts by default), run this once from the project
folder:

```bat
node node_modules\electron\install.js
```

Or double-click **`Helios Command Centre.bat`**, which performs the install steps
the first time and then launches.

## Verify the install

```bat
npm run diagnose     rem environment, state, plugins, AI, ADB, disk
npm test             rem 168 automated tests
npm run smoke        rem launches Electron hidden and checks the real UI
npm run discover     rem read-only LAN discovery → docs/discovery-report.generated.md
```

Measured on the build machine (2026-11-19):

| Check | Result |
| --- | --- |
| Automated tests | 168 passed, 0 failed |
| Smoke test | exit 0, every listed check ok |
| Renderer hydration | 110–180 ms across smoke runs |
| Main process memory | 106 MB RSS, 7 MB heap |
| Plugins loaded | 18 |
| Credential vault | Windows DPAPI available |
| Local AI | Ollama online, 14 models |
| Discovery (quick scan) | 14 responsive hosts of 17 probed, 8.6 s · 10 Echo-classified · targeted re-scan of 2 hosts in 5.1 s |

## What is in the box

| Area | Detail |
| --- | --- |
| Dashboards | Unlimited, cloneable, exportable, importable; seven starter layouts |
| Widgets | 20 types: status, controls, camera, thermostat, media, network, graph, chart, gauge, alerts, AI, switch, button, indicator, label, JSON feed, MQTT, WebSocket, clock, embedded web view |
| Widget Studio | Point-and-click designer with live preview, templates and AI drafting |
| Discovery | SSDP, mDNS/DNS-SD, ARP, TCP scan, HTTP banner fingerprinting; read-only |
| Plugins | Android TV (ADB), LG webOS, LG NetCast, Sky Q/Stream, TP-Link Kasa/Tapo, Tuya/Smart Life, EZVIZ, Cam720/Jooan, Ideal Halo, Alexa/Echo, camera/ONVIF, router, NAS/Synology, Home Assistant, Frigate, MQTT, local AI, energy, generic web |
| Alexa | Echo detection over UPnP and port 4070, a 28-skill catalogue with local alternatives, per-device skill mapping, and an optional unofficial Amazon account bridge for syncing and switching Alexa-only bulbs/plugs. Local groups (Landing 1 + 2 → “Landing”), a speak/type bar, and native Dim white / Brilliant white presets control one device, a group or all devices. No Amazon password is stored |
| AI | Ollama or any OpenAI-compatible local endpoint; read-only assistant |
| Security | DPAPI vault, RBAC + PIN, CSP + sandbox, audit log, confirmation tokens |
| Recovery | Rollback points, reset layout/config, export/import, diagnostics, audit viewer |

## Documentation

- [Discovery report](docs/01-discovery-report.md) — what is actually on this network
- [Repository assessment](docs/02-repository-assessment.md) — review of `F:\TV\rea-main`
- [Architecture](docs/03-architecture.md) — process model, data flow, decisions
- [Plugin SDK](docs/04-plugin-sdk.md) — build a device adapter
- [User guide](docs/05-user-guide.md) — install, configure, operate
- [Recovery](docs/06-recovery.md) — backup, rollback, reset
- [Security](docs/07-security.md) — controls, threat model, limits
- [Alexa integration](docs/09-alexa-integration.md) — Echo detection, optional account bridge, skill mapping and the local-first alternatives
- [Device operations](docs/10-device-operations.md) — detection depth, control confirmation and bulk management
- [Final report](docs/08-final-report.md) — delivered, verified, not verified, next

## Honesty notes

- Sky Q exposes real local services (REST on 9006, remote keys on 49160) and
  Helios uses them. Sky Stream pucks expose no remote socket, so they are
  identified and monitored only — the plugin says so rather than pretending.
- Android TV control uses the project-local `tools/platform-tools/adb.exe`
  (auto-detected), or `ADB_PATH` when set, and requires debugging authorised on
  the box. Both the Fire TV and Xiaomi MiTV box were connected and exercised
  over ADB.
- LG webOS, ONVIF cameras, Home Assistant, Frigate and Synology were implemented
  against their documented local APIs. No such device was present during the
  build, so those paths are **unverified against hardware**.
- The MQTT client is verified against a protocol-accurate stub broker, not a
  production broker (none was reachable).
- An installer is configured (`npm run package`) but has not been built.

## Licence

MIT.
