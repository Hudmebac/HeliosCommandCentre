# User guide

## Install

1. Install Node.js 20 or newer (tested on 24.18).
2. Open a terminal in `F:\HeliosCommandCentre`. In `cmd.exe` use
   `cd /d F:\HeliosCommandCentre`: a plain `cd` will not change drive, and your
   later commands will run in the wrong folder.
   ```bat
   npm install
   npm start
   ```
   If `node_modules\electron\dist\electron.exe` is missing after `npm install`
   (newer npm releases block install scripts by default), run
   `node node_modules\electron\install.js` once, then `npm start`.
   Or double-click **`Helios Command Centre.bat`**, which does all of this itself.

`npm run diagnose` prints a health table. `data/` is created on first launch and
contains all state, credentials and logs; back it up like any document folder.

## First run

You get seven empty dashboards (Main, Media, Smart Home, Security, Network,
Energy, AI), a 12-column grid, and a sidebar: Dashboards, Devices, Alexa,
Discovery, Widget Studio, Plugins, Helios AI, Recovery, Settings.

Press **Ctrl+K** anywhere for the command palette (navigate, add a widget, scan,
export, lock).

## Discover and add devices

1. **Discovery** → *Scan network*. Quick mode probes hosts already visible via
   ARP, mDNS or SSDP; *Deep scan* sweeps every address in the subnet (slower).
2. Read the evidence column. Confidence below ~30% means "reachable, unidentified"
   — not "this is definitely a TV".
3. Click **Add** on a row. Host, type and plugin are pre-filled; give it a name
   and room, then save.
4. **Probe** opens the adapter's honest report: model, firmware, capabilities and
   limitations. Nothing is authenticated during discovery; credentials are only
   used for probe/control when you add them.

Manual add: **Devices → Add device**. You can set a host, a port, a base URL
(e.g. `http://192.168.1.50:8123`), notes and an optional credential.

### Credentials

- Username+password or a token, stored via Windows DPAPI.
- Never shown again, never logged, never included in backups.
- If the OS cannot encrypt, Helios refuses to store it and says so.

## Dashboard basics

- Tiles can be dragged by their header and resized from the bottom-right grip at any time. The **▦** button opens size presets: Small, Medium, Large, 2×2 through 7×7, Landscape and Portrait, plus exact width/height fields.
- **Add widget** opens the gallery; pick a type, configure, preview live, save.
- **Clone / Rename / Export / Import / Delete** act on the active dashboard.
- **Detach** opens the dashboard in its own window for a second monitor; the ⧉
  button on a widget detaches just that widget. **Full screen** for a wall display.

Everything is a JSON export: share dashboards without sharing code. Imported
dashboards drop device bindings, so they never point at someone else's hardware.

## Widgets

| Widget | What it needs |
| --- | --- |
| Device status / controls | a device |
| Camera | a camera device (snapshot) or a snapshot/MJPEG URL |
| Thermostat / media | a Home Assistant or TV/streaming device |
| Network | host + ports |
| Graph / gauge / label / indicator / chart | device metric **or** JSON URL + dot path |
| Switch / button | HTTP on/off URLs, or an MQTT broker + topic |
| JSON feed | URL + items path + title/value paths |
| MQTT feed / WebSocket feed | broker/topic or ws URL |
| Embedded web view | router/NAS/CCTV/HA URL |
| Alerts, AI, clock | nothing |

Data requests run in the main process; the dashboard never holds a credential.

## Widget Studio

1. Pick a type, then fill the generated fields (source, URL, JSON path, interval,
   unit, thresholds…). The preview is live and uses real data when configured.
2. **Draft with Helios AI**: describe the widget in a sentence. The local
   heuristic creates the right type and points out which fields still need input.
3. **Save as template** to reuse it; templates appear in Studio and can be added
   to any dashboard.

## Plugins

**Plugins** lists every adapter, its capabilities, requested permissions and
limitations. Destructive capabilities are marked in amber.

- Android TV uses the project-local `tools/platform-tools/adb.exe` (or `ADB_PATH`) and requires debugging authorised on the device.
- Sky is monitoring/embedding only — there is no local control API.
- User plugins (`data/plugins/*.js`) are disabled by default. Enabling them is an
  owner action with an explicit warning and SHA-256 recording.

## Helios AI

Defaults to Ollama at `http://127.0.0.1:11434` with `qwen3.5:4b`. Settings → AI
can point at any OpenAI-compatible local server. The assistant:
explains status, drafts widgets, analyses failures, suggests automations.
It **cannot execute commands**; destructive actions always need your confirmation.

If it says offline, start Ollama (`ollama serve`) or change the endpoint/model.
Chat asks Ollama with thinking disabled (`think: false`). Reasoning models such
as `qwen3.5` otherwise spend the token budget on hidden reasoning and return an
empty answer; if a server ignores the flag, the assistant reports that instead
of a blank bubble.

## Settings

- **Appearance**: dark/light, per-token colour editor, radius, density, UI scale,
  fonts, reduced motion, high contrast. Applies instantly.
- **Behaviour**: telemetry interval, discovery timeout/subnet/ports.
- **Security**: set or clear a local PIN, lock now, see the access matrix and
  vault backend. With a PIN, the app starts locked as viewer.
- **Data & about**: data folder, runtime versions, measured memory, export.

## Keyboard and accessibility

| Shortcut | Action |
| --- | --- |
| Ctrl+K | command palette |
| Esc | close modal/palette |
| Enter / arrows | palette navigation |
| Ctrl+Enter | send AI message |

Accessibility: full keyboard focus rings, reduced-motion mode, high-contrast
borders, UI scaling 0.85–1.35, custom fonts. Colour is never the only signal
(status is always labelled in text).

## Troubleshooting

| Symptom | Check |
| --- | --- |
| App won't start | `npm run diagnose`; ensure the Electron binary exists |
| Renderer blank | run `npm run smoke`; it reports console errors and missing modules |
| Screen blurred, nothing clickable | an empty modal overlay covered the window; fixed in the renderer CSS, restart Helios |
| Device offline | Probe; confirm credentials and that the port is reachable |
| LG pairing fails | accept the prompt on the TV, port 3000 must be reachable |
| Android TV unsupported | check `tools/platform-tools/adb.exe`, or set `ADB_PATH`; authorise the debugging prompt |
| Camera snapshot fails | set a snapshot URL override, or add ONVIF credentials |
| Web embed blank | many devices send `X-Frame-Options`; open it externally instead |
| AI offline | `ollama serve`, then Settings → AI → Test endpoint |
| State looks wrong | Recovery → Restore a rollback point |

Logs and data live in `data/`: `state.json`, `audit.log.jsonl`, `backups/`, `exports/`.
