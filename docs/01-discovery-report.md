# Discovery report

**Generated:** 2026-11-19T08:43:44Z · **Subnet:** 192.168.0.0/24 · **Mode:** quick (evidence-seeded)
**Tool:** `node scripts/discover.js --timeout 7` (same engine as the Discovery view)
**Raw output:** [`discovery-report.generated.md`](discovery-report.generated.md)

> **Note (later same day):** the engine was extended with Echo/Alexa
> fingerprinting (port 4070, 49152, Amazon mDNS hostnames) and the raw report was
> regenerated. The table below is the earlier snapshot and therefore shows the
> Amazon hosts as unidentified web devices; see
> [`09-alexa-integration.md`](09-alexa-integration.md) for the current result and
> the probes that back it.

## Method

Four independent, unauthenticated sources are merged per host:

1. **SSDP/UPnP** — `M-SEARCH ssdp:all` to 239.255.255.250:1900, collecting
   `LOCATION`, `SERVER`, `ST`, `USN`.
2. **mDNS/DNS-SD** — PTR queries for `_googlecast`, `_airplay`, `_raop`, `_http`,
   `_androidtvremote2`, `_hap`, `_home-assistant`, `_printer`; A/AAAA/SRV/TXT records.
3. **ARP table** — MAC addresses and vendor hints from the local neighbour cache.
4. **TCP + HTTP** — a bounded port probe (20 ports, 12-way concurrency) and one
   `GET /` on the first open web port to read status, `Server`, `WWW-Authenticate`
   and the HTML title.

No login form is submitted, no password is guessed, no device is modified. Every
type/plugin suggestion is an inference with a confidence score, and is labelled
`verified: false`.

## Result

| Host | Name / evidence | Open ports | Inferred type | Confidence |
| --- | --- | --- | --- | --- |
| 192.168.0.1 | `skysr213` · gateway · title "Sky" | 53, 80, 443 | network (router) | 75% |
| 192.168.0.36 | `sky-llama-panel` · Sky fingerprint | 7000, 8009 | sky (monitor only) | 32% |
| 192.168.0.44 | `amazon-…` | 8009 | generic web | 15% |
| 192.168.0.65 | `amazon-…` | 8888 | generic web | 15% |
| 192.168.0.69 | `amazon-…` | 8888 | generic web | 15% |
| 192.168.0.79 | `HP84A93EE74134` · HP DeskJet 2600 series | 80, 443, 8080 | web | 18% |
| 192.168.0.103 | `Android-10` | 7000, 8009 | generic web | 15% |
| 192.168.0.140 | `amazon-…` | 8888 | generic web | 15% |
| 192.168.0.166 | `Xiaomi-TV-Box` · ADB port open | 5555, 8008, 8443, 9000 | androidtv | 30% |
| 192.168.0.237 | `amazon-…` | 8009 | generic web | 15% |
| 192.168.0.243 | (no reverse DNS) | 8888 | generic web | 15% |
| 192.168.0.249 | `echoshow-…` | 8888 | generic web | 15% |
| 192.168.0.252 | `amazon-…` | 8009 | generic web | 15% |

Totals: **20 candidates probed, 13 responsive, 25 mDNS records, 25 ARP entries,
0 SSDP responses** in 12.2 s. Scan completed with zero errors.

## Interpretation

- **Router** at `.1` is correctly identified by the gateway rule plus its admin
  banner. It is the highest-confidence host, as expected.
- **Sky equipment**: `.36` responds on 7000/8009. Its local capabilities were not
  verified — Sky exposes no documented local control API, so Helios offers
  monitoring and an embedded view only (see the Sky plugin's limitation text).
- **Android TV candidate** at `.166` has TCP 5555 open (ADB). It is labelled
  `androidtv` at 30% confidence specifically because port 5555 is evidence, not
  proof. Helios did **not** attempt to connect.
- **Amazon/Echo devices** expose 8009/8888 with no identifying banner. They are
  deliberately left as "generic web" rather than guessed.
- **No Home Assistant (8123), Frigate (5000), NAS (5001) or camera (554) was
  found** on this subnet. Those plugins are therefore unverified against reality;
  the final report says so.

## Issues found and fixed during this work

The first scan produced IPv6 addresses as hosts and probed **0 ports** when no
port list was supplied. Both were real defects:

- mDNS AAAA answers were being seeded as probe targets even though the prober,
  ARP table and HTTP fingerprint are IPv4-only → IPv6 entries removed at the seed
  and result stages.
- `discover()` relied on the caller for a port list → a 20-port default now
  applies, so a CLI scan collects the same evidence as the UI.

Both fixes are covered by the discovery test suite (CIDR capping, classification,
port parsing) and re-verified by the scan above.

## Recovery plan for this network

Discovery is read-only, so no rollback is required. Before adding devices:

1. Keep the generated report as the baseline.
2. Add devices one at a time from the Discovery view ("Add" pre-fills host, type
   and evidence).
3. Credentials are only requested when you probe/control; they are stored
   encrypted and never written to the report.
4. If a device behaves unexpectedly, remove it — the store snapshots before the
   removal, so Recovery → Restore returns the previous inventory.
