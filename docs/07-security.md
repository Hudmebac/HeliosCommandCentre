# Security model

## Principles

1. **Local only.** No Helios cloud, no telemetry, no updater, no listening socket.
2. **Least privilege.** Renderer is sandboxed; only the main process touches disks,
   credentials and the network.
3. **No plaintext secrets.** Encryption or refusal — never a fallback file.
4. **Explicit authority.** Privileged actions need a role, and destructive device
   actions need a fresh, single-use confirmation token.
5. **Evidence.** Every privileged action is audited; diagnostics report measured
   state, not reassurance.

## Controls in place

| Threat | Control | Where |
| --- | --- | --- |
| Renderer compromise | `contextIsolation`, `sandbox`, `nodeIntegration:false`, no remote content in the app origin | `window.js` |
| XSS / injected script | CSP `default-src 'self'`, `script-src 'self'`, `connect-src 'self'`, `object-src 'none'`, `base-uri 'none'` | `index.html`, `main.js` |
| Arbitrary IPC | fixed channel allow-list, no generic invoke, sender origin must be `app://helios/` | `preload.js`, `ipc.js` |
| Credential theft at rest | `safeStorage` (DPAPI) blobs; UI never receives values; audit redaction | `secrets.js` |
| Accidental destructive action | capability flag → token mint → token consume (120 s, one use) | `ipc.js` |
| Wrong-user operation | viewer < operator < owner; optional scrypt-hashed local PIN | `authz.js` |
| Hidden remote access | no HTTP server, no inbound sockets, no auto-update channel | whole app |
| Malicious web embed | per-host partition, sandboxed guest, no preload, HTTP(S) only, metadata IP blocked, popups denied | `main.js`, `window.js` |
| Unverified code execution | user plugins off by default, owner-gated, SHA-256 recorded, explicit risk warning | `plugins/registry.js` |
| Log leakage | recursive redaction of password/secret/token/cookie/pin keys | `audit.js` |
| Oversized responses | 4 MB cap, timeouts on every request and plugin call | `http.js`, `registry.js` |
| State corruption | atomic temp+rename writes, validation, preserved corrupt copy | `store.js` |

## Role model

| Permission | viewer | operator | owner |
| --- | --- | --- | --- |
| Read app, dashboards, telemetry | ✓ | ✓ | ✓ |
| Write dashboards / widgets / templates | | ✓ | ✓ |
| Control devices, configure devices | | ✓ | ✓ |
| Destructive device commands | | ✓ | ✓ |
| Read audit trail | | ✓ | ✓ |
| Write credentials | | | ✓ |
| Install / enable user plugins | | | ✓ |
| Reset configuration, restore backups | | | ✓ |

Without a PIN, the local session is **owner** (single-user desktop assumption).
Setting a PIN locks the app on launch; it opens as **viewer** until the PIN is
entered. The PIN is stored as `scrypt(pin, salt)` and compared with
`timingSafeEqual`.

## Credential lifecycle

1. User enters username/password or token.
2. Main encrypts with `safeStorage.encryptString` (DPAPI on Windows).
3. Only `{id, label, scheme, timestamps}` is returned; the ciphertext stays in
   `data/secrets.json` (`0600`, best effort on Windows).
4. Plugins decrypt on demand inside the main process.
5. Removing a device removes its credential.
6. Backups **exclude** the vault by design.

If `safeStorage.isEncryptionAvailable()` is false, `set()` throws
`ENOENCRYPTION`; the UI reports that credentials cannot be stored. This is
verified by `tests/secrets.test.js`.

## Destructive-action gate

```
renderer: devices.command(deviceId, 'power-off')
main:     capability.destructive? yes → no token → { needsConfirmation, prompt }
renderer: modal → confirm → app.confirm.create('device-command', `${id}:power-off`)
main:     token minted (120 s, bound to kind+target)
renderer: devices.command(..., token)
main:     token consumed → plugin.command() → audit record
```

A token cannot be reused, cannot be used for another device/command, and expires.
`androidtv.reboot`, `lgwebos.power-off` and the reset-config flow use it.

## Network behaviour

- Outbound only: HTTP(S), MQTT, WebSocket, SSDP multicast, mDNS multicast, TCP probes.
- Discovery is read-only: no login attempts, no writes, no SNMP sets, no UPnP actions.
- Scans are bounded (254 hosts, 20 ports by default, 30 s timeout cap) so they
  cannot accidentally become a flood.
- Cloud metadata address `169.254.169.254` is refused for embeds and actions.

## What Helios deliberately does not do

- No root/Jailbreak assumptions, no bootloader unlock, no firmware flashing.
- No credential guessing or default-password sweeps.
- No hidden shell, no remote agent, no background service.
- No generic "run command" IPC surface for plugins or the AI.
- No auto-install of applications or platform tools (`adb` must already exist).

## Residual risks

1. **User plugins run with main-process privileges.** Hashing tells you *what*
   you loaded, not that it is safe. Enabling is an explicit owner decision.
2. **A compromised Windows account** can read `data/`. DPAPI ties decryption to
   that account; it does not defend against the account owner.
3. **Self-signed TLS** is opt-in (`allowSelfSigned`) and documented; enabling it
   for a public host would weaken transport integrity.
4. **Embedded device UIs** run on their own origin but remain third-party code;
   Helios cannot patch a vulnerable router admin page.
5. **The AI endpoint** receives the context you send (device names/state). Keep it
   local, or accept that the configured server sees that context.

## Verification

- `tests/secrets.test.js` — encryption required, plaintext never written, values
  never listed.
- `tests/authz.test.js` — role matrix, PIN hashing/lockout behaviour.
- `tests/audit.test.js` — redaction across nested detail objects.
- `tests/store.test.js` — invalid state refused, corrupt file preserved.
- Smoke test — DPAPI available at runtime, renderer console clean, preload exposes
  exactly the named API (23 keys).
