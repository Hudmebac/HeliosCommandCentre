# Repository assessment — `F:\TV\rea-main`

## What it actually is

| Fact | Value |
| --- | --- |
| Package | `rea-agents` (REA: Reverse Engineer Anything) |
| Version | 6.7.0 |
| Licence | MIT (Copyright 2026 morluto) |
| Language | TypeScript, ESM (`"type": "module"`) |
| Entry points | `rea` and `rea-agents` → `scripts/rea.mjs` |
| Runtime requirement | Node `^22.23.4 || ^24.22.1 || >=26.12.1` |
| Dependency count | 42 runtime, 27 dev |
| Surface | A CLI plus an MCP server with a large generated tool catalogue |
| Submodules | `third_party/jadx-headless-mcp`, `binwalk`, `unblob`, `ghidra-nativeaot`, `wakaru` |

Its README describes one MCP server for reverse engineering across binaries,
applications (APK/APKS, IPA, Electron, Flutter, wasm), firmware and runtime
behaviour. The `package.json` script list confirms this scope: Ghidra, IDA,
Hopper, jadx/apktool, Frida, GDB, wasm, EVM, firmware/devicetree, browser
observation, plus verification harnesses for each.

## Relevance to Helios

**Useful, but not as a dependency.**

1. **Understanding vendor protocols.** If you want to go deeper than the
   documented local APIs (e.g. what an LG webOS or Sky companion app actually
   calls), REA is the right kind of tool: decompile the Android app
   (`jadx`/`apktool`), inspect the JS bundle (`wakaru`), observe the runtime
   (`frida`, browser observation).
2. **Inspecting firmware for NAS/router/camera features.** Binwalk/unblob/ghidra
   paths exist for this.
3. **ADB device inspection.** `src/adb/*` and `docs/adb-device-analysis.md` show a
   disciplined approach: fixed argument vectors, caller-supplied `adb`, never
   installing platform tools, never managing devices. Helios independently
   follows the same principle (it uses your `adb`, never bundles one).

## Why it is not integrated

- **Wrong layer.** REA analyses binaries; Helios operates devices at runtime.
  Nothing in REA provides a supported LG/Sky/camera control API.
- **Heavy and fragile as a runtime dependency.** Five git submodules, native
  toolchains (Ghidra/IDA/Frida), and optional external binaries. A command
  centre should not require a reverse-engineering toolchain to show a dashboard.
- **Different trust boundary.** REA's MCP server exposes powerful analysis
  actions. Helios deliberately ships no generic execution surface.
- **Node engine mismatch risk.** REA requires Node 22.23+/24.22+; Helios targets
  Node 20+ and Electron's bundled Node. Coupling them would narrow Helios's
  install base for no runtime benefit.

**No code was copied.** MIT would permit it, but no REA source is needed or used.

## Recommended use alongside Helios

Treat REA as an **offline analysis companion**, not a module:

```text
# only when you want to understand a vendor app's local API
npx rea-agents setup
rea inspect-apk --path "C:\path\to\vendor-app.apk"
```

Then document the discovered endpoint in the Helios device's `notes`, and model
it with the generic widget types (HTTP JSON, MQTT, WebSocket) already provided.
If it becomes a recurring integration, write a Helios plugin (docs/04).

## Verdict

| Question | Answer |
| --- | --- |
| Is it compatible with Helios? | Different layer; no shared code required |
| Is it maintained? | Active-looking: v6.7.0, large changelog, CI, mutation testing configured (not independently verified beyond repository contents) |
| Is it suitable as a runtime dependency? | **No** |
| Is it valuable for this project? | **Yes, for protocol research**, not for operation |
| Licence compatibility | MIT — compatible if code were ever borrowed (none is) |
