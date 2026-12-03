# Remaining devices: identified paths and what they cost

This is the solutions map for the families Helios still only monitors. Each entry
separates what is technically possible from what Helios will actually do, so a
"monitored only" badge is never mistaken for a missing probe.

## Sky Stream / Sky Glass

**Identified path.** Sky's own remote app controls these boxes over the LAN on
TCP **8091**. The service advertises over mDNS as `_rdk-rics._tcp.local.` with
`wol_mac`/`wowl_mac` TXT records, and speaks TLS 1.3 with **mutual TLS**,
WebSocket `/iptarget`, then JSON `Pair Request` → `Bind Request` →
`Key Command Request`. A Wake-on-LAN magic packet to the advertised MAC wakes a
box in standby. Community projects document the full key list
(Arrow/Enter/Home/MediaPlay/Power and so on).

**What blocks it.** The mTLS client certificate and EC private key are embedded
in the vendor app, not in the box. Using them means shipping a shared vendor
identity that the device treats as the official remote. That is an
authentication bypass, so Helios does not bundle those keys or extract them from
an APK.

**What Helios does now.** It probes 9006 (REST), 49160/5900 (Sky Q remote) and
8091, reports `transport: sky-rics` when 8091 answers, and states that control
there needs the vendor certificate. It can still be woken with any ordinary WoL
tool on the LAN if the MAC is known.

**Honest options.** Use the Sky remote/app; use an IR blaster pointed at the box;
or accept a community integration that carries the vendor certificate, knowing
that it is a shared identity rather than a per-user pairing.

## Ideal Halo heating

**Identified path.** There is no documented local API. Community work found the
Halo app talks to an AWS Cognito-authenticated REST service; a cloud integration
can read status and set temperature/domestic hot water, but every command leaves
the house. The local alternative is an **OpenTherm gateway** between the boiler
and the thermostat, which gives boiler flow/return temperatures and modulation
without the Halo cloud.

**What Helios does now.** It identifies the Halo interface and refuses control
with that reason. It does not hold Ideal credentials or scrape the app.

**Honest options.** A cloud integration with the user's own Ideal account
(explicit consent, internet dependency), or OpenTherm hardware. Neither is a
local Halo protocol, because Ideal does not publish one.

## Amazon Echo / Alexa

**Identified path.** Echo devices expose UPnP descriptions and port 4070 for
local discovery, which Helios already uses to identify them. Voice control
itself runs through Amazon's cloud; there is no supported local command API.

**What Helios does now.** Detection, the 28-skill catalogue with local
alternatives, and an optional account bridge that syncs and switches the
smart-home devices already linked to Alexa. The bridge uses the community
`alexa-remote2` client and Amazon's private endpoints; it is not an official
API. No Amazon password is stored, and no voice traffic is sent.

**Honest options.** Keep using Alexa for voice and let Helios own the devices
directly where a local protocol exists (it already controls LG, Fire TV, Kasa,
Tapo and Tuya with keys). For bulbs and plugs that exist only in Alexa, the
account bridge is the available path; it may break when Amazon changes those
private endpoints. A supported cloud skill would require an Amazon developer
account and OAuth, which is a separate product decision.

## Tuya protocol 3.5

**Identified path.** 3.5 moves to a `6699` frame with AES-GCM, a global device
sequence, a 12-byte IV, a 16-byte tag, and discovery on UDP 6667/7000. The
session handshake is the same nonce exchange as 3.4, but the session key is
carved from a GCM encryption (`[12:28]`) and every frame is authenticated by its
tag.

**What Helios does now.** Protocols 3.1-3.4 are implemented, including the 3.4
nonce handshake and HMAC-SHA256 framing. A 3.5 device is identified on port 6668
and refused with the reason.

**Next step.** The 3.5 codec is a self-contained addition (GCM per frame, no
CRC/HMAC), and it can be tested offline against a fake peer exactly like 3.4.
It still needs the local key; the protocol change does not remove that.

## EZVIZ cameras

**Identified path.** ISAPI over HTTP with digest auth already gives identity,
health, JPEG snapshots and the RTSP URL. PTZ, IR and motion-arm endpoints are the
same ISAPI surface and only need the camera verification code that is already
stored as the password.

**What Helios does now.** Local mode gives identity, snapshot and stream URL.
Cloud mode imports every camera from the EZVIZ account and then gives status,
still snapshots and PTZ; it does not expose live video or recordings. The
credential dialog asks for `admin` plus the camera verification code for local
RTSP and explains that this is not the EZVIZ app account password.

**Smart integrations are cloud-only.** Linking the camera to Alexa, Amazon or
Google Assistant does not expose a local API. Alexa can show the stream on an
Echo Show and Google Assistant can toggle motion alerts, but neither gives Helios
a control channel or credentials. Enable the camera's local server instead
(EZVIZ app > Settings > LAN Live View > camera > Local Server Settings > RTSP)
and use the verification code.

**Account mode is now implemented, opt-in.** Devices > **Import EZVIZ account**
logs in with the EZVIZ app email/password, handles a one-time MFA code, lists
every camera, stores one encrypted account credential and gives each imported
camera cloud status, still snapshots and PTZ. It uses the undocumented app API,
so EZVIZ can change it; it does not expose live video or local RTSP. The account
password is not the camera verification code, and a cloud login does not replace
the verification code for local ISAPI snapshots or RTSP.

**Stable cloud path.** EZVIZ publishes an official Open Platform (open.ys7.com)
with appKey/appSecret, device lists, live addresses and PTZ. That is the
supported cloud path for live video, but it is a developer app, not the consumer
login.

**Next step.** Validate the account import against the owner's cameras, then add
cloud live view only if the official Open Platform app credentials are available.
Local PTZ/IR still needs the verification code and the firmware's ISAPI surface.

## Tapo cameras

Tapo cameras use a different local API from Tapo plugs; KLAP control in this
repository covers plugs and bulbs only. Cameras would need their own adapter and
are not claimed.
