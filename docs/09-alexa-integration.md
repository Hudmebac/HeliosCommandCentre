# Alexa integration

**Status:** delivered and unit-tested. Echo detection exercised on the live LAN.
An optional Amazon account bridge can sync and switch Alexa smart-home devices.
It uses an unofficial client API. Device groups and a speak/type command bar are
local to Helios; Alexa skill invocation is still not implemented.

## Why this exists

A large share of home devices are only controllable through a vendor cloud and an
Alexa skill. Helios can now do two separate things, and keeps them clearly apart:

1. recognise Echo hardware on the LAN,
2. record **which skill really owns each device**,
3. show the exact setup steps and the security-sensitive choices (voice unlock,
   account linking),
4. state whether a local protocol exists that avoids Alexa entirely, and
5. optionally sign in to the owner's Amazon account to list and control the
   smart-home devices already linked to Alexa.

The account bridge is **unofficial**. Amazon publishes Smart Home APIs for device
makers and skills, not for controlling another account's devices. Helios uses the
maintained community client `alexa-remote2`, which speaks Amazon's private Alexa
endpoints and may stop working if Amazon changes them.

## What was added

| Piece | File | Behaviour |
| --- | --- | --- |
| Skill catalogue | `src/shared/alexa-skills.js` | 28 device families; validated structure; 13 with a real local path |
| Mapping helpers | `src/main/alexa.js` | suggestion ranking, guide payload, assign/clear |
| Echo plugin | `src/main/plugins/alexa.js` | UPnP identity, TCP presence, monitoring, explicit refusals |
| Discovery fingerprints | `src/main/discovery.js` | Echo scoring, Fire TV exclusion, ports 4070/49152 |
| Device type | `src/shared/schema.js` | `alexa` → plugin `alexa` |
| IPC | `src/main/ipc.js`, `src/main/preload.js` | `alexa:guide`, `alexa:assign` (owner/operator, audited) |
| UI | `src/renderer/js/views/alexa.js` | Echo table, searchable catalogue, mapped-device table |
| Devices integration | `src/renderer/js/views/devices.js` | *Alexa* button + mapped-skill badge per device |
| Account bridge | `src/main/alexa-account.js` | optional sign-in, encrypted session, device sync, power/brightness/colour actions |
| Account IPC | `src/main/ipc.js`, `src/main/preload.js` | status/connect/disconnect/sync/refresh/command, permission-checked and audited |
| Account UI | `src/renderer/js/views/alexa.js` | account panel, in-app Amazon sign-in/OTP panel, smart-device table, dashboard pinning and controls |
| Dashboard list | `src/renderer/js/widgets.js` | `alexa-list` tile with optimistic on/off, brightness, colour and white controls, plus linked group cards |
| Groups | `src/main/alexa-groups.js` | named device groups, validated and persisted in settings |
| Voice commands | `src/main/alexa-command.js`, `src/main/speech.js`, `src/main/alexa-account.js` | on/off, brightness, colour and white phrases for a device, a group or all devices; browser speech with a local Windows fallback |
| Group/voice UI | `src/renderer/js/views/alexa.js` | device checkboxes, link editor, group cards, white presets and a speak/type bar |
| Tests | `tests/alexa.test.js`, `tests/alexa-account.test.js`, `tests/alexa-groups.test.js`, `tests/alexa-command.test.js` | skill catalogue, endpoint/state mapping, group validation/state and phrase parsing |

## Evidence from this network (2026-11-19)

A live read-only scan classified **10 hosts** as Echo hardware:

| Host | Confidence | Evidence |
| --- | --- | --- |
| `.44`, `.59`, `.65`, `.69`, `.140`, `.144`, `.237`, `.252` | 60% | mDNS hostname `amazon-*.Home` + port 4070 |
| `.249` | 35% | mDNS hostname `echoshow-…`, port 4070 (hostname pattern not yet weighted) |
| `.243` | 35% | port 4070 only, no hostname |

Follow-up probes were deliberately run before writing this down:

- `49152/description.xml` **did not answer** on the five hosts sampled, so no
  friendly name or model was obtained.
- `4070/` answered **HTTP 404** on all five. Echo devices do serve a local Alexa
  endpoint there, but so can unrelated software — hence 35% for the port alone.
- mDNS did provide Amazon hostnames, which is the strongest evidence available
  without an account and is why eight hosts score 60%.

**This is inference, not confirmation.** The scan is labelled that way in the UI
and in the generated report. No Echo was paired, no account was used, and no
device was changed.

Fire TV is explicitly excluded from the Echo rule (`fire tv`, `_amzn-wplay`,
`aft*` hostnames), because it also carries Amazon fingerprints but is a streaming
device. A unit test pins that behaviour.

## How classification scores

| Signal | Weight | Note |
| --- | --- | --- |
| Port 4070 open | +35 | Alexa's local endpoint, not unique |
| Hostname starts `amazon-` / `amazon.` / `amazon_` | +25 | mDNS-provided |
| Hostname or banner mentions Echo/Alexa (`echo dot`, `echo show`, `echo pop`, `echo studio`, `alexa`) | +45 | |
| Port 49152 open **and** Amazon/Alexa/Echo banner | +40 | UPnP description often silent |
| Amazon mDNS service and nothing else | +16 | Weak fallback |

The recommended flow is: scan → read the evidence column → add the device →
probe it. The plugin fills in `friendlyName`/`modelName` when UPnP answers, so a
low-confidence inference becomes a confirmed identity without credentials.

## What the plugin does

`probe` / `status`:

- TCP checks 4070 and 8080 (configurable via `capabilities.localPorts`),
- fetches the UPnP description (`capabilities.descriptionUrl`, otherwise
  `http://<host>:49152/description.xml`),
- parses `<friendlyName>`, `<modelName>`, `<modelNumber>`, `<manufacturer>`,
  `<serialNumber>`,
- reports which local ports are open, and never sends a login form.

Commands:

| Command | Result |
| --- | --- |
| `check` | Full status, non-destructive |
| `open-console` | Returns the Alexa web console URL (region override via `capabilities.alexaConsoleUrl`) |
| `speak`, `announce`, `routine`, `volume` | **Refused** with: *"Amazon does not publish a local voice/announcement API…"* |

## The skill catalogue

28 entries, each with: vendor, skill name, categories, matching device types,
keywords, summary, ordered setup steps, and a `localAlternative` that is either
a real local protocol or an explicit `cloud-only` with the reason.

- **Local path available (13):** Hue (bridge REST), Kasa (TCP 9999), Tapo
  bulbs/plugs (KLAP), Shelly (HTTP/MQTT), Wemo (UPnP), LIFX (UDP 56700),
  Nanoleaf (HTTP), Eufy (RTSP on HomeBase), Sonos (UPnP 1400), LG webOS
  (SSAP), Tuya/Smart Life (TCP 6668 with the local key), SmartThings (partial),
  Home Assistant (REST/WebSocket).
- **Cloud only (15):** Meross, Govee, Ring, Blink, Arlo, Roborock, iRobot,
  Nest, tado°, Hive, Daikin Onecta, SwitchBot, Yale/August, Honeywell Home,
  Fire TV.

Where Helios already has a better path, the catalogue says so — for Home
Assistant, LG, Tuya and Tapo it points at the existing plugins rather than
Alexa.

## Using it

1. **Alexa** in the sidebar. Echo hardware appears automatically after discovery;
   otherwise *Add Echo manually*.
2. Search the catalogue (e.g. “Hue”, “thermostat”, “vacuum”).
3. Choose a device from the card, then **Record mapping**.
4. Or open **Devices → Alexa** on a specific device: Helios suggests skills from
   that device’s manufacturer/model/notes, shows the steps and the local
   alternative, and records the choice.
5. Mapped devices show `Alexa: <skill>` in the device list, and appear in the
   mapped table with an **Unmap** action.
6. For bulbs and plugs that only exist in Alexa, connect the Amazon account in
   the account panel, press **Sync devices**, then use the On/Off/Brightness
   controls in the smart-device table.

A Tuya/Smart Life device synced into Alexa is still cloud-only from Helios’s
point of view. Record the Smart Life mapping for documentation, then add the
device under **Devices → Add Tuya device** with its LAN IP, device ID and local
key; the Alexa sync does not provide the key or create a local endpoint.

Mapping is stored at `device.capabilities.alexaSkill` inside `state.json`, so it
survives backups and is included in snapshot rollback.

## Optional Amazon account bridge

Open **Alexa → Amazon account → Connect Amazon account**. The email, password
and Amazon region are used for one sign-in attempt. The password is **not**
written to `state.json`, the audit log or the secret vault. Only the resulting
session/cookie bundle is stored, encrypted by Windows DPAPI through the existing
secret store.

What the bridge does:

- lists the smart-home devices already linked to the Alexa account;
- shows device type, reported power, brightness and colour capability;
- sends `turnOn`, `turnOff`, `setBrightness` and `setColor` through Alexa's
  GraphQL `setEndpointFeatures` controls;
- can pin a device into an **Alexa device list** dashboard tile, where power,
  brightness and colour are editable in place;
- updates the tile optimistically so a click gives immediate feedback while the
  Alexa cloud request is in flight, then reconciles with the returned state;
- reads live power, brightness, colour and reachability through Alexa's
  GraphQL endpoint-features query on demand and after a command.

Alexa's legacy `/api/phoenix/state` read and control endpoints no longer answer
reliably; Helios uses the same GraphQL service that supplies the device list for
both state and controls.

What it does not do:

- install skills or discover a vendor's cloud credentials;
- expose the local key needed by Tuya or Tapo local control;
- send announcements, routines or arbitrary speech to Echo hardware;
- listen for a wake word: the command bar runs when you press **Speak** or type;
- work without an Amazon account for devices that exist only in Alexa.

If Amazon presents a captcha or OTP, the client returns a loopback-only sign-in
URL. Helios loads that page in an embedded panel inside **Amazon account** and
provides an OTP field that submits the code into the embedded Amazon form. No
external browser is required. After the page reports success Helios closes the
panel and syncs the account; **Check sign-in** is available if it does not.
Disconnecting removes the encrypted session.

### Dashboard list

Open **Alexa → Amazon account**, find a smart-home device and press **Add to
dashboard**. The device is added to the active dashboard's **Alexa device list**
tile, creating the tile if needed. Devices are shown as cards in a responsive
grid. Use the **Columns** picker on the tile to choose Auto, 1, 2 or 3 columns;
widening the tile also lets Auto fit more columns. Each card exposes On/Off, a
brightness slider when Alexa reports brightness support, and a colour picker
when Alexa reports `Alexa.ColorController`.

Cards are always coloured by state: ON is green, OFF is red, and unknown,
offline or command-in-flight is amber. The same colour is used on the card,
state pill and status dot. Every card gets one of those three states.

Drag the **⠿** handle on a card to reorder devices; the order changes only when
the card is dropped, so poll updates cannot shuffle the layout. The **↑** and
**↓** buttons remain as keyboard-friendly alternatives. The new order is saved
in the tile's `deviceIds`. Use the **×** button on a card to remove that device
from the dashboard without disconnecting it from Alexa. The tile polls account
state every 15 seconds by default; its interval is editable in Widget Studio.

### Groups and voice commands

Tick two or more rows in the smart-device table and press **Link selected** to
name a group — for example Landing 1 + Landing 2 → **Landing**, Dining 1–4 →
**Dining Room**. Groups live in `settings.alexaGroups`; nothing is written back
to Alexa. A group card shows its members and an aggregate state: **On** only when
every readable member is on, **Off** only when every readable member is off,
otherwise **Mixed**. It exposes the same On/Off, brightness, colour and white
controls as a device. Each group action is sent to each member's own endpoint and
the result names any member that failed. **Add to dashboard** puts a group on the
active dashboard's **Alexa devices** tile, above the individual device cards, so
one On/Off, brightness, colour or white control reaches every member. Remove it
with the tile's **×** without unlinking the group.

Tuya and other colour bulbs expose a separate `colorTemperature` feature. Helios
detects it from the synced endpoint and uses it for **Dim white** (2700K at 30%)
and **Brilliant white** (6500K at 100%), sending the brightness feature in the
same request. This is the clean, bright white the Alexa app produces; the RGB
colour picker alone often looks dull on these lamps. Bulbs without a native
white channel fall back to a tinted RGB white plus the requested brightness. A
colour picked from the picker now also sends the visible brightness level, so a
colour at 100% stays at 100%.

The **Voice control** bar accepts typed or spoken phrases:

| Phrase | Result |
| --- | --- |
| `Landing off` / `turn on Landing` | every Landing group member off/on |
| `set Landing blue` / `make Dining Room warm white` | colour on every capable group member |
| `Landing dim white` / `set Dining brilliant white` | warm 2700K at 30% / cool 6500K at 100% |
| `dim Landing to 30` / `Landing 50 percent` | brightness on every capable member |
| `Dining 2 off` | that one device; an exact device name beats its group |
| `all off` / `dim everything to 10` | every synced device with that capability |

The parser accepts a leading wake word (“Hey Helios”) and politeness, ignores
case and punctuation, and reads “one”–“ten” as digits. **Speak** first tries the
browser speech engine. If the build has none, Helios uses Windows' own
System.Speech engine with a grammar built from the synced device and group names
(400-phrase chunks, one utterance, audio never uploaded). Microphone privacy
settings or a missing speech language produce a plain error, and the same phrase
can always be typed. A spoken phrase may be processed by the browser's speech
service when the browser engine is the one used; typed commands go only to the
Alexa endpoint.

### Account security

- `alexa:account:connect` and `disconnect` require `credentials.write`.
- Device sync, refresh and commands require `device.control`.
- Every connect/disconnect/sync/command result is audited; credentials are not.
- The session is scoped to `alexa-account` in the DPAPI vault and is removed on
  disconnect.
- The sign-in proxy binds to `127.0.0.1` only. The embedded page uses an
  in-memory browser partition, and browser permission requests are denied.
- The bridge is labelled **unofficial** in the UI because Amazon does not
  support this use of its private API.

## Deliberate limits

- **No announcement or routine execution on Echo hardware.** There is no
  supported local API; the plugin refuses rather than half-working. The voice
  bar issues smart-home controls through the account bridge, not commands to an
  Echo.
- **The account bridge is unofficial and can break.** It is isolated behind one
  module so a future Amazon change does not affect local device control.
- **Skills are not installed.** The catalogue documents them; installation
  happens in the Alexa app, as the steps say.
- **Hostname evidence can be spoofed** by anything on the LAN. This is why every
  classification is marked unverified until a probe succeeds.
- **No live Echo was paired during development.** Detection, UPnP parsing and
  refusals are covered by tests against a stub server and the live scan above.
  Voice recognition depends on the browser engine or Windows speech data and is
  not claimed as tested; the phrase parser, generated speech grammar and group
  fan-out are unit-tested.
- **No real Amazon account was used in the automated tests.** The account bridge
  is covered by mapping/status tests; live sign-in and device control require the
  owner's credentials and cannot be claimed as verified here.

## Security notes

- `alexa:assign` requires `device.configure` (operator or owner) and is audited.
- The catalogue is static data in the app bundle; no remote fetch, no telemetry.
- Opening the Alexa console goes through the same external-URL guard as every
  other link (`http`/`https` only, cloud-metadata addresses blocked).
- A voice-unlock warning is part of the Yale/August steps, because enabling it
  without an Alexa voice PIN turns a speaker into a lock opener.
