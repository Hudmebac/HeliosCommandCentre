# Detecting, controlling and managing devices

**Status:** delivered, unit-tested (184 tests) and exercised on the live LAN.
Everything below is read-only unless a user explicitly runs a command.

## 1. Detection

### 1.1 UPnP identity, not just an open port

Discovery already collected SSDP responses and stored their `LOCATION` URL, but
never read the document behind it. It now fetches that description once per host
(2.5 s timeout, `http`/`https` only, no credentials) and parses:

`friendlyName`, `manufacturer`, `modelName`, `modelNumber`, `serialNumber`,
`deviceType`, `deviceCategory`, `UDN`.

That text feeds classification, so a device that publishes “LG Electronics
OLED55” or “Hikvision DS-2CD” is identified from its own statement rather than a
port guess. Parsing handles XML namespaces (`ns:friendlyName`), CDATA and
entities, and an empty document returns `null` instead of an empty object.

A silent 49152 is normal — as the earlier Echo probes showed — so a failed
description fetch is not an error and never blocks a scan.

### 1.2 MAC vendor from the ARP table

The ARP table was already read for MAC addresses; those addresses were unused.
`src/shared/oui.js` now maps a short, conservative list of OUI prefixes to a
vendor (Amazon, LG, Samsung, Sony, Google, Apple, TP-Link, Ubiquiti, Synology,
Hikvision, Dahua, Signify, Sonos, Roku, Xiaomi). Unknown prefixes return `''`,
because a wrong vendor hint is worse than none.

Vendor prefixes are treated as hints, never proof: phones and tablets share the
same vendors, so weights are low (Amazon 25, LG 25, Synology 30, camera vendors
40, network gear 15). Amazon hardware is still excluded from the Echo class when
the Fire TV fingerprints match.

### 1.3 Targeted scans

`discover()` accepts `hosts` (array or string) and skips the subnet sweep:

```bash
node scripts/discover.js --hosts 192.168.0.44,192.168.0.1 --timeout 4
```

The Discovery view has an **Only these hosts** field for the same thing, and
`parseHostList` supports comma lists, spaces and ranges (`192.168.0.40-60`). It
validates every octet, deduplicates and ignores junk. Invalid input falls back to
the normal sweep with a warning rather than scanning nothing silently.

Measured on this network: **2 of 2 hosts in 5.1 s**, versus 8.6 s for 17
candidates. `192.168.0.44` scored **85%** (port 4070 + Amazon hostname + Amazon
MAC), up from 60% before the vendor signal existed.

### 1.4 No duplicate adds

Scan results for an address that is already configured now show **Added** instead
of an *Add* button. The main process also rejects a duplicate at the source
(`src/shared/device-address.js`): same base URL, or same host and port. The error
names the existing device. This prevents two telemetry pollers and two
competing rows for one box.

## 2. Control

- **Destructive commands are confirmed in the main process**, not just the UI:
  `device.destructive` permission plus a single-use confirmation token scoped to
  `deviceId:commandId`. A renderer that skips the dialog gets
  `needsConfirmation` and nothing runs.
- The control dialog now shows the outcome of every command inline (`✓ Volume up
  sent` / `✗ …error…`) and refreshes device state, instead of relying on a toast
  that may have scrolled away.
- Destructive buttons are marked and carry a “asks for confirmation first”
  tooltip.
- Devices with background polling off say so in the dialog; commands still work
  on demand.

## 3. Management

The device table was a flat list with no way to find anything. It now has:

| Capability | Behaviour |
| --- | --- |
| Search | Name, host, URL, room, manufacturer, model, notes and tags |
| Type filter | Only types actually present |
| Status filter | Online / offline / not checked / polling off |
| Sort | Name (pinned first), status, room |
| Pin | ★ per device; pinned devices lead the default sort |
| Multi-select | Header checkbox selects everything visible |
| Bulk probe | Counts responders, one summary toast |
| Bulk polling | Enable/disable background polling for the selection |
| Bulk remove | Single confirmation, rollback point kept |
| Tags, room | Editable, searchable, shown under the device name |

Filters survive a reload during a bulk action, and selection is pruned when
devices disappear.

Polling-off devices are visibly muted and carry a **polling off** hint, so a
device that looks “offline” because the user paused it is not mistaken for a
failure.

## Safety and honesty

- Discovery remains read-only: no login form, no password guess, no device
  change. Every classification is `verified: false`.
- OUI and UPnP data can be spoofed or randomised; both are labelled as evidence,
  not confirmation.
- The OUI table is intentionally small. Extending it is a data change in one
  file, with a test for each new prefix.
- Commands still run through the plugin registry timeout and audit log.

## Verification

| Check | Result |
| --- | --- |
| `node --test tests/*.test.js` | 168 passed, 0 failed |
| Live targeted scan | 2/2 hosts, 5.1 s, `.44` at 85% with Amazon vendor |
| `npm run smoke` | 19/19, 18 plugins, no renderer errors |
| `npm run diagnose` | 10/10 healthy |

New tests cover UPnP parsing (namespaces, entities, empty), a live description
fetch over a stub HTTP server, host-list ranges and junk rejection, OUI lookups,
Echo confidence from identity + MAC, camera classification from vendor alone,
Fire TV exclusion, and duplicate address keys.

**Not verified live:** no UPnP description was retrieved from the Echo hosts on
this network because 49152 did not answer; the fetch path is covered by the stub
server test instead.
## Reverse engineering a host

Devices → **Reverse-engineer a host** (also offered on each Alexa skill card) runs
a read-only pass against an address and turns what answers into controls.

What it does:

- sends unaided `GET` requests to ten common paths (`/`, `/api`, `/api/status`,
  `/status`, `/state`, `/info`, `/health`, `/api/json`, `/devices`, `/api/v1`);
- records status, content type, `Server` header, `<title>`, top-level JSON keys
  and any `WWW-Authenticate` scheme for each path;
- offers one **read-only control button** per 2xx answer, stored on the device as
  `capabilities.httpCommands` and executed through the web interface plugin;
- offers **Add device with N controls**, which opens the normal editor prefilled
  with the base URL and those controls.

What it does not do: it never sends credentials, never issues `POST`, `PUT`,
`PATCH` or `DELETE`, never writes to the target, and never guesses a password.
Only `GET` controls can be created; anything that changes state needs a
vendor-specific plugin. Endpoints that demand authentication are reported as
such so a credential can be saved first, after which the pass can be repeated.

## Connectivity diagnosis per device

Devices → **Connectivity** answers what a single host actually exposes, instead
of returning one status word:

- scans the device's declared port plus common service ports (80, 443, 8008,
  8080, 3000, 3001, 5000, 8123, 9000, 32400, 4070, 5555), eight at most;
- fingerprints every open port with a read-only `GET`, recording status, content
  type, `Server` header and `<title>`;
- reads a UPnP description when the device advertises one (or via the stored
  `descriptionUrl`), showing friendly name, manufacturer and model;
- names the next step: **Reverse-engineer port N** when HTTP answers, **Open web
  interface**, or an explicit note when the only open port is ADB (5555) and
  Android platform-tools are required.

The report is returned to the UI and never cached over the device record; each
run is audited as `device.connectivity` with the open-port and web-port counts.

## Reachability versus readability

A host that answers HTTP 404 has answered. Reverse-engineer reports both counts
separately, so a television that speaks its own protocol is never described as
silent:

- **answered** — any HTTP status came back, including 404/401;
- **readable** — at least one path returned a 2xx payload that could become a
  read-only control.

Samsung televisions answer on port 8080 with ROAP envelopes and a \`UDAP/1.0\`
Server header (for example \`29LN470U-ZB\`). They are now classified as
\`tv_samsung\` instead of LG, and the report says plainly that ROAP is a remote
control protocol with no readable HTTP API and no Helios plugin behind it.

## Correction: UDAP is LG NetCast, not Samsung

UDAP 2.0 is LG's own second-screen protocol for NetCast sets (2012-2014), and a
\`Linux/... UDAP/1.0\` Server header with \`ROAPError\` envelopes is LG, not
Samsung. The television at \`192.168.0.137:8080\` reports
\`modelName 29LN470U-ZB_89\`, \`friendlyName [TV][LG]29LN470U-ZB\`,
\`tvEvent NC4.0\`, which is NetCast 4.0.

The **LG NetCast (UDAP)** plugin controls it over HTTP on port 8080:

1. \`POST /udap/api/pairing\` with \`<auth><type>AuthKeyReq</type></auth>\` makes
   the set display a pairing code.
2. Enter the code in **Pair**: \`<auth><type>AuthReq</type><value>CODE</value></auth>\`
   returns a session, and the code is stored encrypted (DPAPI).
3. Commands post \`HandleKeyInput\` key codes to \`/udap/api/command\`
   (volume 24/25, mute 26, home 21, back 23, OK 20, power 1, apps 417…).

Identity is read with \`GET /udap/api/data?target=rootservice.xml\` and the
\`User-Agent: UDAP/2.0\` header.

## Automatic plugin detection

You never have to pick a plugin by hand. On probe, connectivity or an explicit
Auto-detect, Helios asks every specific plugin to probe the host (read-only, five
seconds each, in parallel), scores the survivors and stores the winner on the
device as `pluginId` plus an `autoDetected` record. Scores favour an explicit
device-type match, then anything the plugin could actually identify (model,
friendly name, tvEvent). Generic transports (webapp, mqtt, ai, alexa) are never
candidates, because they answer for almost anything.

A candidate that merely answered HTTP scores 15 and is not an identification:
the floor is 40 points, so a bare web answer can never replace an adapter that
already works. A working adapter is kept, and is only replaced by a candidate
that is both recognised and clearly stronger (75+). "No confident match" is a
result, not a failure, and the device keeps the plugin it had.

The same sweep runs when the assigned plugin stops answering, so a television
added with the default LG adapter is corrected to LG NetCast on its first probe
without anyone editing the device.

- `Auto-detect all` on the Devices page runs this across every device and reports
  how many matched.
- A device with no plugin is detected automatically the first time you probe or
  open connectivity; the result is saved, so polling and control use it from
  then on.
- Nothing is written to the device during detection: probes are GET requests, plus
  for LG webOS a WebSocket registration the set may refuse.

### Read-only endpoint map

When connectivity identifies an LG NetCast set it also reads the documented
`/udap/api/data` targets (`volume_info`, `cur_channel`, `channel_list`, `applist`,
`software_version`, `externalinput`) and lists status, size and a sample for each.
These are GETs with the UDAP/2.0 user agent; key control still needs the one-time
pairing code. Root, bootloader and firmware operations are out of scope by policy,
so no attempt is made to gain them.


## Device families and their local paths

| Family | Adapter | What Helios actually does | What it still needs |
| --- | --- | --- | --- |
| TP-Link Kasa plugs and bulbs | `tplink` | Identity, power on/off and brightness over TCP 9999 (AES-128-CBC plus rolling XOR), no account | Nothing |
| TP-Link Tapo | `tplink` | Real on/off and brightness through the KLAP handshake once the account credential is stored | TP-Link account email/password (encrypted at rest; never sent to the cloud) |
| Tuya / Smart Life bulbs and plugs | `tuya` | Power, brightness (DP3/DP2) and arbitrary datapoints over TCP 6668 (3.1-3.3 AES-ECB/CRC32, 3.4 session key/HMAC-SHA256) | Device id as username, 16-character local key as password |
| Surplife bulbs | `tuya` candidate | Offered to the Tuya adapter at low confidence | The local key, if the bulb is Tuya-based underneath |
| EZVIZ cameras | `ezviz` | Local ISAPI identity/snapshot/RTSP; account-cloud status, still snapshots and PTZ for every imported camera | `admin` + verification code for local; EZVIZ account email/password for **Import EZVIZ account** |
| Sky Q | `sky` | Identity and power state from 9006, remote keys on 49160 | Nothing |
| Sky Stream / Sky Glass | `sky` | Identity where REST answers; 8091 RICS detected and reported as certificate-gated | The physical Sky remote or app (local control needs the vendor client certificate, which Helios does not bundle) |
| Ideal Halo heating | `halo` | Identification and reachability | Control stays in the Halo app; Ideal publishes no local API |
| LG NetCast / webOS, Fire TV, Alexa | existing | As before | Pairing code / ADB authorisation / none |

Discovery now probes 554, 6668, 9006, 9999 and 49160 as well, so a Tuya bulb, a
Kasa plug, a Sky box and an EZVIZ camera are typed from their own protocol rather
than from a generic HTTP banner. The detection floor still applies: a bare web
answer cannot displace an adapter that already works.

**Tuya setup.** On Devices choose **Add Tuya device**, or select the
**Tuya / Smart Life bulb** or **plug** type. The host is the device's LAN IP and
the port defaults to 6668. Open the device credential dialog and enter the device
id as the username and the local key as the password. The key comes from the
Tuya/Smart Life app or the Tuya IoT platform, changes when the device is
re-paired, and the phone app must not hold the single local connection while
Helios sends a command. Protocols 3.1-3.4 are implemented; 3.5 devices are
identified and refused.

**EZVIZ setup.** Open the device credential dialog: the username is `admin` and
the password is the camera verification code, not the EZVIZ account password. In
the EZVIZ app open the camera, then Settings > Device Verification Code; the code
is also on the label near the camera QR code. For live view, enable the camera's
local server: EZVIZ app > Settings > LAN Live View > Start Scanning > camera >
gear > Local Server Settings > enable RTSP. Alexa, Amazon and Google Assistant
links are cloud-to-cloud; they do not expose a local API and cannot be used by
Helios. Cloud-only cameras (some doorbells and battery models) have no local
ISAPI/RTSP service and stay in the EZVIZ app. The "Open EZVIZ web portal" button
now launches the portal in the default browser.

**EZVIZ account mode.** On the Devices page, **Import EZVIZ account** signs in
with the EZVIZ app email/password (plus a one-time verification code when EZVIZ
asks), imports every camera in the account and stores one encrypted account
credential. Imported cameras use the account cloud for status, still snapshots
and PTZ. This is EZVIZ's undocumented app API, so it can change without notice;
it is not used for local RTSP. Local RTSP still needs `admin` + the verification
code and Local Server Settings > RTSP. Cloud mode does not expose live video or
recordings; the official EZVIZ Open Platform (appKey/appSecret) is the separate
supported path for cloud live view.

**Tapo setup.** Use the **TP-Link Tapo bulb** or **plug** device type, set the
port to 80 unless the device is on another port, and enter the TP-Link account
email as the username and the account password as the password. Helios performs
the KLAP handshake locally (seed exchange, SHA-256 challenge, signed AES
requests); the credential is never sent to the cloud. The adapter tries the Tapo
account hash first and the older Kasa account hash second, and a wrong password
is reported as rejected rather than retried or guessed. An L530 previously saved
as a generic web page is reclassified on the next start; open its Credentials
dialog and add the account. Tapo cameras use a different local API and are not
controlled by this adapter.

**Verified here:** 168 automated tests, including a fake Kasa peer, a fake Tapo KLAP peer, a fake Tuya
peer, Sky's 9006 JSON and 49160 handshake, ISAPI identity and snapshot, and the
Halo refusal path. **Not verified:** physical Tuya, Kasa, EZVIZ, Sky or Halo
hardware was not reachable during this session, so those command paths still need
the devices on the LAN before they can be called proven.

## What a plugin is (and is not)

A plugin is executable code, not a database row. Each adapter exports a manifest
(`id`, `name`, `version`, `deviceTypes`), a read-only `probe(device, ctx)`, a
`status(device, ctx)` for telemetry, an explicit `capabilities` list and - only
if it can really act - a `command(device, ctx, commandId, args)` function. The
registry validates the manifest, runs every call behind a timeout, contains
throws and audits commands. `data/state.json` stores only the pointer
(`pluginId`), address, identity fields and a DPAPI credential reference; widgets
and dashboards consume the telemetry the plugin produces.

That distinction is why an adapter with no control path (Ideal Halo, Sky Stream
without the remote port, Alexa voice) declares `check` and refuses everything
else with a reason. A plugin that only returns a health check is monitoring code,
not a fake driver.

## The Identified items dashboard

`Auto-detect all` on the Devices page now finishes by rebuilding a dashboard with
id `dash_identified`. Every enabled device gets a status card (3 columns wide)
and, when its adapter implements `command`, a control card beneath it; cameras
get a snapshot card instead. Widget ids are stable (`inv_<deviceId>_status`,
`inv_<deviceId>_controls`, `inv_<deviceId>_camera`), so rebuilding updates in
place instead of duplicating cards. The dashboard is created on first use and
only then becomes the active view. `helios:inventory:build` rebuilds it on demand.

## Using REA for deeper protocol recovery

REA (`F:\TV\rea-main`) is a reverse-engineering toolchain, not a device driver:
it inspects binaries, APKs, JavaScript/Electron bundles, firmware images, saved
packet captures and live web sessions. Helios exposes a narrow, read-only bridge
in `src/main/rea.js`:

| Kind | Command | Use |
| --- | --- | --- |
| `capture` | `inspect-pcap-capture <file> --json` | Turn a saved capture from a vendor phone app into endpoint/DNS/SNI evidence |
| `package` | `inspect-android-package <file> --json` | Recover endpoints, topics and API shapes from an APK |
| `web` | `observe-web-execution <url> --json` | Observe a web portal such as EZVIZ |

The bridge validates the kind and path, caps output, audits each call and reports
`available: false` with the exact build hint when REA has no `dist/` yet. It never
acquires traffic, sends no credentials, executes nothing the analysis returns and
does not bypass authentication or access controls. REA own disclaimer applies:
use it on software and devices you are authorised to examine.