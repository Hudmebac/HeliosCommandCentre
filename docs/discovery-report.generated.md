# Helios discovery report

- Generated: 2026-11-19T17:06:46.716Z
- Subnet: 192.168.0.0/24
- Scan mode: quick (evidence-seeded hosts)
- Candidates probed: 48
- Responsive hosts: 25
- SSDP responses: 16
- mDNS records: 24
- ARP entries: 54

> Every classification is an unverified inference from open ports and banners. Helios does not attempt authentication during discovery.

## Hosts

### 192.168.0.1 — skysr213.Home

- Suggested type: **network** via plugin `router` (confidence 0.75)
- Evidence: default gateway address; network equipment fingerprint
- MAC: c8-96-5a-90-26-40
- Open ports: 53, 80, 443
- HTTP: 200 — Sky (server: Xfinity Broadband Router Server)
- Alternatives: sky (0.45), streaming (0.1)
- Verified: no — classification is inferred, not authenticated

### 192.168.0.36 — sky-llama-panel-d452ee7f1086

- Suggested type: **sky** via plugin `sky` (confidence 0.45)
- Evidence: Sky fingerprint
- MAC: d4-52-ee-7f-10-87
- Open ports: 7000, 8009
- Alternatives: streaming (0.1)
- Verified: no — classification is inferred, not authenticated

### 192.168.0.38 — wlan0-563.Home

- Suggested type: **light** via plugin `tuya` (confidence 0.4)
- Evidence: port 6668 (Tuya LAN control)
- MAC: f8-17-2d-bc-06-7c
- Open ports: 6668
- Verified: no — classification is inferred, not authenticated

### 192.168.0.44 — amazon-46ddb668d.Home

- Suggested type: **alexa** via plugin `alexa` (confidence 0.85)
- Evidence: port 4070 (Alexa local endpoint; not unique to Echo); Amazon device hostname; Amazon network adapter (MAC OUI)
- MAC: 6c-56-97-24-14-49 (Amazon)
- Open ports: 4070, 8009
- Verified: no — classification is inferred, not authenticated

### 192.168.0.59 — amazon-bd8532352.Home

- Suggested type: **alexa** via plugin `alexa` (confidence 0.6)
- Evidence: port 4070 (Alexa local endpoint; not unique to Echo); Amazon device hostname
- MAC: f0-81-73-31-5b-69
- Open ports: 4070
- Verified: no — classification is inferred, not authenticated

### 192.168.0.61 — ESP_0CE822.Home

- Suggested type: **light** via plugin `tuya` (confidence 0.4)
- Evidence: port 6668 (Tuya LAN control)
- MAC: b4-e6-2d-0c-e8-22
- Open ports: 6668
- Verified: no — classification is inferred, not authenticated

### 192.168.0.65 — amazon-84e002462.Home

- Suggested type: **alexa** via plugin `alexa` (confidence 0.6)
- Evidence: port 4070 (Alexa local endpoint; not unique to Echo); Amazon device hostname
- MAC: 74-ec-b2-e5-6e-92
- Open ports: 4070, 8888
- Verified: no — classification is inferred, not authenticated

### 192.168.0.69 — amazon-83f8e2ed7.Home

- Suggested type: **alexa** via plugin `alexa` (confidence 0.6)
- Evidence: port 4070 (Alexa local endpoint; not unique to Echo); Amazon device hostname
- MAC: 20-a1-71-31-61-07
- Open ports: 4070, 8888
- Verified: no — classification is inferred, not authenticated

### 192.168.0.79 — HP84A93EE74134

- Suggested type: **web** via plugin `webapp` (confidence 0.18)
- Evidence: HTTP interface with no stronger fingerprint
- MAC: 84-a9-3e-e7-41-34
- Open ports: 80, 443, 8080
- HTTP: 200 (server: HP HTTP Server; HP DeskJet 2600 series - V1N06B; Serial Number: CN914793JP06Q7; Built:Mon Sep 05, 2022 09:48:04AM {TJP1F)
- Verified: no — classification is inferred, not authenticated

### 192.168.0.98 — TY_WR.Home

- Suggested type: **light** via plugin `tuya` (confidence 0.4)
- Evidence: port 6668 (Tuya LAN control)
- MAC: d4-a6-51-da-ad-76
- Open ports: 6668
- Verified: no — classification is inferred, not authenticated

### 192.168.0.104 — TY_WR-527.Home

- Suggested type: **light** via plugin `tuya` (confidence 0.4)
- Evidence: port 6668 (Tuya LAN control)
- MAC: 68-57-2d-91-db-1a
- Open ports: 6668
- Verified: no — classification is inferred, not authenticated

### 192.168.0.107 — IPCamera.Home

- Suggested type: **camera** via plugin `camera` (confidence 0.81)
- Evidence: RTSP/stream port open; camera/NVR fingerprint
- MAC: d8-3a-36-75-dd-09
- Open ports: 80, 443, 554
- HTTP: 200
- Verified: no — classification is inferred, not authenticated

### 192.168.0.140 — amazon-d5979c62f.Home

- Suggested type: **alexa** via plugin `alexa` (confidence 0.6)
- Evidence: port 4070 (Alexa local endpoint; not unique to Echo); Amazon device hostname
- MAC: 74-ec-b2-ee-3d-7b
- Open ports: 4070, 8888
- Verified: no — classification is inferred, not authenticated

### 192.168.0.144 — amazon-425a81907.Home

- Suggested type: **alexa** via plugin `alexa` (confidence 0.6)
- Evidence: port 4070 (Alexa local endpoint; not unique to Echo); Amazon device hostname
- MAC: f0-81-73-31-39-68
- Open ports: 4070
- Verified: no — classification is inferred, not authenticated

### 192.168.0.145 — TY_WR-562.Home

- Suggested type: **light** via plugin `tuya` (confidence 0.4)
- Evidence: port 6668 (Tuya LAN control)
- MAC: 84-e3-42-05-6d-ba
- Open ports: 6668
- Verified: no — classification is inferred, not authenticated

### 192.168.0.166 — a432c42f-5409-b8c8-e2f8-1d74ba0754ae

- Suggested type: **generic** via plugin `webapp` (confidence 0.15)
- Evidence: reachable host with no recognised fingerprint
- MAC: 9c-9d-07-75-81-9a
- Verified: no — classification is inferred, not authenticated

### 192.168.0.172 — ESP_646806.Home

- Suggested type: **light** via plugin `tuya` (confidence 0.4)
- Evidence: port 6668 (Tuya LAN control)
- MAC: 5c-cf-7f-64-68-06
- Open ports: 6668
- Verified: no — classification is inferred, not authenticated

### 192.168.0.193 — L530.Home

- Suggested type: **web** via plugin `webapp` (confidence 0.18)
- Evidence: HTTP interface with no stronger fingerprint
- MAC: 5c-a6-e6-f0-d5-4c
- Open ports: 80
- HTTP: 200 (server: SHIP 2.0)
- Verified: no — classification is inferred, not authenticated

### 192.168.0.204 — wlan0-564.Home

- Suggested type: **light** via plugin `tuya` (confidence 0.4)
- Evidence: port 6668 (Tuya LAN control)
- MAC: f8-17-2d-bb-ff-d4
- Open ports: 6668
- Verified: no — classification is inferred, not authenticated

### 192.168.0.206

- Suggested type: **light** via plugin `tuya` (confidence 0.4)
- Evidence: port 6668 (Tuya LAN control)
- MAC: d4-a6-51-da-24-d5
- Open ports: 6668
- Verified: no — classification is inferred, not authenticated

### 192.168.0.237 — amazon-56f85181d.Home

- Suggested type: **alexa** via plugin `alexa` (confidence 0.85)
- Evidence: port 4070 (Alexa local endpoint; not unique to Echo); Amazon device hostname; Amazon network adapter (MAC OUI)
- MAC: 6c-56-97-ed-0c-2b (Amazon)
- Open ports: 4070, 8009
- Verified: no — classification is inferred, not authenticated

### 192.168.0.243

- Suggested type: **alexa** via plugin `alexa` (confidence 0.6)
- Evidence: port 4070 (Alexa local endpoint; not unique to Echo); Amazon network adapter (MAC OUI)
- MAC: 68-37-e9-66-1d-42 (Amazon)
- Open ports: 4070, 8888
- Verified: no — classification is inferred, not authenticated

### 192.168.0.249 — echoshow-396ebb7a95d6107c.Home

- Suggested type: **alexa** via plugin `alexa` (confidence 0.35)
- Evidence: port 4070 (Alexa local endpoint; not unique to Echo)
- MAC: 64-cd-c2-a9-b6-39
- Open ports: 4070, 8888
- Verified: no — classification is inferred, not authenticated

### 192.168.0.252 — amazon-a3b12d219.Home

- Suggested type: **alexa** via plugin `alexa` (confidence 0.6)
- Evidence: port 4070 (Alexa local endpoint; not unique to Echo); Amazon device hostname
- MAC: fc-49-2d-f4-99-2e
- Open ports: 4070
- Verified: no — classification is inferred, not authenticated

### 192.168.0.253 — GivEnergy_E8FDF8EE55D4.Home

- Suggested type: **web** via plugin `webapp` (confidence 0.18)
- Evidence: HTTP interface with no stronger fingerprint
- MAC: e8-fd-f8-ee-55-d5
- Open ports: 80
- HTTP: 401 — 401 Unauthorized (server: HTTPD)
- Verified: no — classification is inferred, not authenticated
