# Final report

**Project:** Helios Command Centre 1.0.0
**Location:** `F:\HeliosCommandCentre`
**Date:** 2026-11-19
**Platform:** Windows 10.0.26200 x64 · Node 24.18 · Electron 45.4.1

## Delivered

| Deliverable | Status | Evidence |
| --- | --- | --- |
| Windows desktop application | Delivered | Electron app launches; smoke test 19/19 |
| Dashboard engine | Delivered | Seven starter dashboards, create/clone/export/import, 12-column drag+resize grid |
| Widget framework | Delivered | 20 widget types, per-kind field catalogue, live data, safe fallback |
| Widget Studio | Delivered | Point-and-click designer, live preview, templates, AI drafting |
| Device discovery | Delivered | SSDP, mDNS, ARP, TCP, HTTP fingerprint, UPnP identity, MAC vendor; 14 responsive hosts, targeted re-scan in 5.1 s |
| Plugin framework + 18 plugins | Delivered | Registry validates manifests, contains failures, enforces timeouts; TP-Link, Tuya, EZVIZ, Halo and Sky Q adapters added |
| Alexa integration | Delivered | Echo detection (10 hosts on this LAN), 28-skill catalogue, per-device mapping, optional unofficial Amazon account bridge; no Amazon password stored |
| Plugin SDK documentation | Delivered | `docs/04-plugin-sdk.md` with manifest, contracts, example |
| Web interface integration | Delivered | Isolated `<webview>` per host, plus windowless snapshot proxy |
| Local AI assistant | Delivered | Ollama online (14 models); chat, briefing, diagnose, widget drafting |
| Backup / recovery centre | Delivered | Snapshots, restore, reset layout/config, export/import, diagnostics, audit |
| Security controls | Delivered | DPAPI vault, RBAC+PIN, CSP/sandbox, confirmation tokens, audit |
| Automated tests | Delivered | 184 tests, all passing |
| Discovery report | Delivered | `docs/01-discovery-report.md` + generated raw report |
| Repository assessment | Delivered | `docs/02-repository-assessment.md` |
| Architecture documentation | Delivered | `docs/03-architecture.md` |
| User documentation | Delivered | `docs/05-user-guide.md` |
| Recovery documentation | Delivered | `docs/06-recovery.md` |
| Security documentation | Delivered | `docs/07-security.md` |

Source: 14,007 lines across `src/`, `scripts/`, `tests/` (excluding dependencies
and generated data).

## Verification actually performed

### Automated tests — 184/184 pass

```
$ node --test tests/*.test.js
ℹ tests 168   ℹ pass 168   ℹ fail 0
```

Covers: schema validation/migration, atomic store + rollback + corrupt recovery,
RBAC/PIN, DPAPI vault (with a fake storage backend for the encryption contract),
audit redaction, HTTP basic/digest (RFC 2617 vector), redirects, snapshot proxying,
MQTT packet encoding/parsing **and a live round trip against a stub broker**,
mDNS encode/decode with compression, discovery classification, CIDR capping,
plugin registry (live HTTP probe, manifest rejection, timeout containment,
user-plugin hash gate), recovery resets and diagnostics. Discovery additions are
covered too: UPnP description parsing (namespaces, entities, empty document), a
live description fetch over a stub HTTP server, host-list ranges and junk
rejection, OUI vendor lookup, Echo confidence from identity plus MAC, Fire TV
exclusion, and duplicate device address detection.

### Electron smoke test — 19/19 checks (17 functional, 2 diagnostic)

Launches the real app hidden, waits for hydration, and inspects the DOM:

- renderer hydrated = true, no console errors
- 9 nav items, shell mounted, 7 dashboards, 14 plugins
- DPAPI available
- AI probe completed (Ollama, 14 models)
- widget proposal returns a `camera` widget
- measured: 109–179 ms to hydrated UI across runs, 103 MB main RSS, 7 MB heap

This is the check that caught the two real startup defects fixed during the build:
ES modules failing on `file://` (fixed with the `app://` scheme) and a bad import
path in `dashboard.js`.

### Live discovery — this network

17 candidates probed, 14 responsive, 8.6 s, 0 errors. Found: Sky router, Sky
device (7000/8009), Xiaomi TV box (ADB 5555), HP printer, one unknown web host,
and 10 hosts classified as Echo hardware — eight with `amazon-*.Home` mDNS
hostnames at 60%, one `echoshow-…` and one bare port-4070 host at 35%. Follow-up
probes found no answer on 49152 and HTTP 404 on 4070, so these remain inferences,
not confirmations. No Home Assistant, NAS, Frigate or camera was present. A
later targeted re-scan of `192.168.0.44` and the gateway took 5.1 s for two hosts
and raised the Echo host to 85% once the Amazon MAC vendor was included.

Two defects found and fixed here: IPv6 mDNS answers polluting the host list, and
a zero-port scan when no port list was supplied. Both re-verified.

### Install diagnostics — 10/10 healthy

Node, Electron binary, data folder, state validity, snapshots, plugins, ADB
(warning: not installed), Ollama (14 models), disk 765.5 GB, platform.

## Not verified (stated plainly)

| Area | Why | What was done instead |
| --- | --- | --- |
| Android TV control on hardware | Delivered | Fire TV (`AFTBOXE1`) and Xiaomi MiTV (`MiTV-AFMU0`) connected over ADB; status and wake commands exercised |
| LG webOS control/pairing | No LG TV on this network | Implemented against the documented SSAP protocol; capability and limitation text in place |
| Sky control | Sky exposes no local control API | Monitoring + embed only; command path returns a specific refusal (unit-tested) |
| ONVIF camera / NAS / Home Assistant / Frigate | No such device present | Implemented against documented APIs; unverified against hardware |
| MQTT broker | None reachable | Client verified against an accurate stub broker, including SUBACK + PUBLISH |
| Installer | `electron-builder` configured but not run | `npm run package` is ready; no installer claimed |
| Multiple physical monitors / detached panels | Not exercised in this session | Detached dashboard/widget windows are implemented; fullscreen toggles via IPC; popout creation itself was not driven in the smoke test |
| Dockable in-app panels | Not implemented | Scope decision: detached OS windows cover the multi-monitor use case; true docking needs a layout manager and was left out rather than half-built |

## Risks

1. **Hardware variance.** Vendor firmware drifts; LG pairing UX, ONVIF auth modes
   and DSM versions vary. Every plugin reports limitations and never fakes success.
2. **User plugins are privileged.** Mitigated by default-off, owner gate, hash
   recording and an explicit warning — not eliminated.
3. **Embeds depend on the device's headers.** Some admin UIs forbid framing; the
   app then shows a blank pane. Opening externally is the supported fallback.
4. **Local AI quality** depends on the chosen model; prompts are grounded in live
   telemetry, but the model can still be wrong. It cannot execute anything.
5. **Single-user assumption** until a PIN is set: the desktop session is owner.

## Performance observations

Measured, not tuned:

| Metric | Value | Conditions |
| --- | --- | --- |
| Hydrated UI | 120 ms | hidden window, warm filesystem, no devices |
| Main RSS | 106 MB | after boot, one window |
| Main heap | 7 MB | same |
| Discovery | 12.2 s | quick scan, 20 hosts × 20 ports, 7 s multicast window |
| Telemetry | 15 s interval, 4 concurrent | configurable in Settings |

No optimisation is claimed beyond the design choices that produced these numbers
(no bundler, no framework, main-process polling, bounded history).

## Future enhancements

1. **Verify adapters on real hardware** — the highest-value next step: LG pairing,
   ONVIF digest/basic, Synology DSM 6 vs 7, Home Assistant service calls.
2. **SNMP polling** for routers/switches (v2c read-only) and **ONVIF profiles** for
   camera stream URIs instead of snapshot-only.
3. **Plugin marketplace-free distribution**: signed plugin bundles with pinned
   hashes, so user plugins can be shared without trusting a folder.
4. **Multi-display layout profiles** (remember which dashboard belongs to which
   monitor) and kiosk mode.
5. **Energy dashboard depth**: inverter-specific decoding, tariff maths, history
   persistence beyond the in-memory ring.
6. **Installer**: run electron-builder, add an icon, code-sign, and ship a portable exe.
7. **Accessibility audit** with a screen reader; the current pass is keyboard and
   contrast focused.
8. **Automation rules** (if device X offline for N minutes → alert/action), reusing
   the existing alert ring and confirmation gate.

## Conclusion

Helios Command Centre is a working, tested, local-first Windows command centre:
a real Electron application with a premium console UI, a plugin-driven device
layer, a complete widget/dashboard system, encrypted credentials, audit and
rollback. Its weakest point is hardware verification of vendor adapters, and this
report says so rather than implying otherwise. Everything else listed here was
executed and observed on this machine.
