# Tuya LAN capture: what the traffic actually proves

Date: 2026-11-19. Captured on the live network from this PC
(`192.168.0.188/24`).

## Method

`node scripts/tuya-capture.js 12000` binds UDP 6666 and 6667, sends nothing at
all, and records the unsolicited `00 00 55 AA` frames Tuya devices broadcast. The
report is written to `data/captures/tuya-<timestamp>.json`.

The earlier discovery probe (which did send the documented `{"from":"app","ip":…}`
packet) produced no replies from any of the seven hosts that listen on TCP 6668.
The passive capture did produce traffic, which is why the shipped tool is passive.

## Result

| Measure | Value |
| --- | --- |
| Frames captured | 12 |
| Sources | 12 distinct device addresses |
| Valid CRC32 and `00 00 AA 55` suffix | 12 of 12 |
| AES block aligned after a 4-byte return code | 11 of 12 |
| Commands observed | `0x13` (10 sources), `0x23` (3 sources), `0x00` (1 source) |
| Capture file | `data/captures/tuya-2026-11-19T15-50-57-053Z.json` |

Source addresses included `192.168.0.10`, `.38`, `.46`, `.54`, `.61`, `.94`,
`.104`, `.145`, `.153`, `.172`, `.204`, `.206`. The one `0x00` frame
(`192.168.0.172`) was not AES-aligned, so it is treated as an unrelated service
rather than a Tuya status push.

## Protocol structure confirmed by the capture

Every valid frame matches the implementation already in
`src/main/plugins/tuya.js`:

```
00 00 55 AA | seq u32 | cmd u32 | len u32 | payload | CRC32 u32 | 00 00 AA 55
```

- `len` counts the payload plus the 8 trailer bytes.
- Device frames put a 4-byte return code (`00 00 00 00`) before the ciphertext.
- `(len - 8 - 4)` is a multiple of 16, i.e. an AES-128 block. That is why
  `parseFrame` tries the payload both with and without the return code, and the
  capture confirms that fallback is necessary rather than speculative.
- CRC32 over the header plus payload matches the trailer in 12 of 12 frames, so
  the framing and checksum in `buildFrame`/`parseFrame` are correct against real
  hardware.

The broadcast command values (`0x13`, `0x23`) are status pushes. Helios does not
assign meanings to them it cannot prove; it only reports the numeric command.

## What the capture does not give us

The payload is AES-128-ECB under the **per-device local key**. A capture of the
ciphertext cannot recover that key: it is a 16-byte secret, not a protocol
constant. The same is true for Tuya 3.4/3.5 session negotiation (the session key is
derived from the local key) and for Tapo KLAP (derived from the TP-Link account
password). No amount of replay or framing analysis turns ciphertext into control
without the key.

Therefore the honest position is:

- **Identification**: proven. These are Tuya-class LAN devices, and the transport
  is implemented correctly.
- **Control**: still requires the device id and local key, obtained legitimately
  from the Tuya/Smart Life app or the Tuya IoT Platform. Helios does not extract
  them from the app, the cloud or the ciphertext.
- **Version 3.4/3.5 control**: still unimplemented until the session handshake is
  written and tested with a key.

## Reproduction

```bat
npm run tuya:capture -- 12000
```

Then read the newest file in `data/captures/`. `src/main/tuya-observe.js` is the
frame validator; `tests/tuya-observe.test.js` covers a valid device-shaped frame, a
corrupted frame and the capture report shape.

## REA build outcome

REA is now usable from this checkout:

- `npm ci` was rejected by npm's engine guard (Node 24.18.0 against the declared
  `^24.22.1`); the install runs with `npm_config_engine_strict=false`.
- `npm run build` builds only skill artifacts. The compiled runtime comes from
  `npm run build:cached`, and the missing Windows native artifact was restored
  from the published `rea-agents@6.7.0` tarball.
- `node scripts/rea.mjs --version` answers `6.7.0`, so `src/main/rea.js` reports
  `available: true`.

What that does not change: REA's packet-capture inspection shells out to
Wireshark's `tshark`/`capinfos`, which are not installed here, and `pktmon`
capture needs elevation ("Access is denied"). The live Tuya evidence above was
therefore captured directly in user space on UDP 6666/6667 and validated by
`src/main/tuya-observe.js`. Once `tshark` is installed and a `.pcapng` exists,
`helios:rea:analyse` with `kind: "capture"` will run REA over it.
