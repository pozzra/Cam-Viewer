# Remote Device-to-Device (D2D) Application

Production-ready cross-platform Remote Device-to-Device suite connecting a **Python 3.11+ desktop agent** (Windows/macOS/Linux) and a **React Native (TypeScript) mobile app** (Android/iOS) through a **Node.js + TypeScript WebSocket signaling server**, **time-limited HMAC-SHA1 TURN credentials**, and **WebRTC (`STUN` + self-hosted `coturn` `TURN`/`TURNS`)** for **PC-to-PC**, **Phone-to-PC**, and **PC-to-Phone** workflows.

---

## 1. Project Directory Structure

```text
remote-d2d/
├── .env.example
├── docker-compose.yml
├── README.md
├── coturn/
│   └── turnserver.conf
├── server/
│   ├── Dockerfile
│   ├── package.json
│   ├── tsconfig.json
│   ├── src/
│   │   ├── config.ts
│   │   ├── index.ts
│   │   ├── pairingStore.ts
│   │   ├── server.ts
│   │   ├── signalingHub.ts
│   │   ├── turnCredentials.ts
│   │   └── types.ts
│   └── tests/
│       └── server.test.ts
├── desktop-agent-python/
│   ├── requirements.txt
│   ├── main.py
│   ├── signaling.py
│   ├── webrtc_peer.py
│   ├── screen_capture.py
│   ├── input_controller.py
│   ├── file_clipboard.py
│   └── tests/
│       └── test_agent.py
└── mobile-rn/
    ├── App.tsx
    ├── package.json
    ├── tsconfig.json
    ├── src/
    │   ├── types/
    │   │   └── protocol.ts
    │   ├── services/
    │   │   ├── clipboardSync.ts
    │   │   ├── cryptoUtils.ts
    │   │   ├── deviceIdentity.ts
    │   │   ├── fileFraming.ts
    │   │   ├── fileTransferService.ts
    │   │   ├── signalingClient.ts
    │   │   └── turnService.ts
    │   ├── webrtc/
    │   │   ├── inputHelpers.ts
    │   │   └── peerManager.ts
    │   └── screens/
    │       ├── FilesClipboardScreen.tsx
    │       ├── PairingScreen.tsx
    │       ├── RemoteControlScreen.tsx
    │       └── SettingsScreen.tsx
    └── tests/
        └── protocol.test.ts
```

---

## 2. Architecture & Protocols

```mermaid
flowchart LR
  Mobile["Mobile App (React Native + WebRTC)"] <-->|WSS Signaling + /api/turn-credentials| Server["Signaling Server (Node.js + TS + ws)"]
  Desktop["Desktop Agent (Python 3.11 + aiortc)"] <-->|WSS Signaling + /api/turn-credentials| Server
  Mobile <-->|WebRTC P2P or TURN Relay: Video + 3 DataChannels| Coturn["coturn (STUN/TURN 3478 + TURNS 443)"]
  Desktop <-->|WebRTC P2P or TURN Relay: Video + 3 DataChannels| Coturn
```

- **Signaling Envelope:** `{ fromDeviceId, toDeviceId, sessionId, type, payload }` supporting `register`, `pair-code-create`, `pair-request`, `pair-approve`, `pair-reject`, `sdp-offer`, `sdp-answer`, `ice-candidate`, `session-end`, and `heartbeat` (every 15s, stale timeout 45s).
- **Ephemeral TURN Credentials:** `GET /api/turn-credentials?deviceId=<id>` issues `username = "<expiry>:<deviceId>"` and `credential = base64(HMAC-SHA1(TURN_SHARED_SECRET, username))`.
- **Dedicated `RTCDataChannel`s:**
  1. `control-reliable` (`ordered: true`): JSON RPC commands, display selection, clipboard sync (`sha256` deduplicated), file manifests/acks, PC-to-Phone companion actions.
  2. `input-realtime` (`ordered: false, maxRetransmits: 0`): Normalized `[0.0, 1.0]` pointer moves, taps, right-clicks, drags, scrolls, and key events.
  3. `file-transfer` (`ordered: true`): 32 KB binary chunks (`!36sI` 40-byte header + payload) with backpressure pausing above 1 MB `bufferedAmount` and SHA-256 verification.

---

## 3. Setup Instructions

### A. Signaling Server + `coturn` (Docker)
1. Copy `.env.example` to `.env` and fill in `TURN_PUBLIC_HOST`, `TURN_SHARED_SECRET` (`openssl rand -hex 32`), and `SIGNALING_API_KEY`.
2. Place TLS certificates (`fullchain.pem` and `privkey.pem`) in `./certs/` (for `WSS` and `TURNS` on port `443`). For local LAN HTTP/WS testing, set `TLS_ENABLED=false`.
3. Open firewall ports:
   - `8443/tcp` (Signaling WSS + REST)
   - `3478/udp`, `3478/tcp` (STUN + TURN)
   - `443/tcp` (TURNS TLS fallback)
   - `49152-65535/udp` (coturn relay media ports)
4. Start infrastructure:
   ```bash
   docker compose up -d --build
   ```
5. Or run the signaling server standalone locally:
   ```bash
   cd server
   npm install
   npm run build
   TLS_ENABLED=false npm start
   ```

### B. Python Desktop Agent (`desktop-agent-python/`)
1. Create a Python 3.11+ virtual environment and install dependencies:
   ```bash
   cd desktop-agent-python
   python -m venv .venv
   # Windows PowerShell: .venv\Scripts\Activate.ps1
   # macOS/Linux: source .venv/bin/activate
   pip install -r requirements.txt
   ```
2. Run the GUI agent:
   ```bash
   python main.py --ws-url ws://127.0.0.1:8443
   ```
   *(Pass `--insecure` only if testing against a self-signed TLS certificate.)*
3. **OS Permissions:**
   - **macOS:** Grant **Screen Recording** and **Accessibility** to Terminal/Python in *System Settings → Privacy & Security*, then restart the agent.
   - **Windows:** Works immediately for desktop apps; run as Administrator only if controlling elevated/UAC prompts.
   - **Linux:** Use an X11 session for `mss` + `pynput` XTest (`XDG_SESSION_TYPE=x11`).

### C. React Native Mobile App (`mobile-rn/`)
1. Initialize/install inside a React Native 0.76+ workspace (or copy `App.tsx`, `src/`, and `package.json` into a freshly generated `npx @react-native-community/cli init RemoteD2D` project):
   ```bash
   cd mobile-rn
   npm install
   # iOS only:
   cd ios && pod install && cd ..
   ```
2. Required native permissions:
   - **Android (`AndroidManifest.xml`):** `INTERNET`, `ACCESS_NETWORK_STATE`, `CAMERA` (QR scan).
   - **iOS (`Info.plist`):** `NSCameraUsageDescription`, `NSLocalNetworkUsageDescription`.
3. Run:
   ```bash
   npm run android   # or: npm run ios
   ```
   In **Settings**, point Signaling URL to `ws://<LAN_IP>:8443` (or `wss://your-domain:8443`) and save.

---

## 4. Step-by-Step Run & Verification Checklist

### Phase 1: Automated Unit/Integration Tests
1. **Signaling Server & TURN Credentials:**
   ```bash
   cd server && npm test
   ```
   Verifies HMAC-SHA1 TURN credentials, pairing code TTL/one-time consumption, WebSocket registration, pairing relay, SDP/ICE forwarding, and heartbeats.
2. **Python Desktop Agent Modules:**
   ```bash
   cd desktop-agent-python && python -m unittest discover -s tests -v
   ```
   Verifies `../` path traversal rejection, 32 KB chunk framing, end-to-end SHA-256 file verification, clipboard hash deduplication, and multi-monitor coordinate scaling.
3. **Mobile Protocol & Framing Tests:**
   ```bash
   cd mobile-rn && npm test
   ```

### Phase 2: LAN Connection Test (Expect `host` ICE Path)
1. Start the signaling server with `TLS_ENABLED=false` on a LAN workstation (`192.168.x.x:8443`).
2. Launch `python main.py --ws-url ws://192.168.x.x:8443` on PC #1. Confirm status shows `Connected` and a 6-digit pairing code + QR appear.
3. Launch the React Native app on a phone on the same Wi-Fi (or a second Python agent on PC #2).
4. Enter the 6-digit pairing code (or scan the QR payload).
5. On PC #1, verify the **Incoming Remote Session Request** modal displays the requester's name, platform, and requested capabilities; click **Approve**.
6. Verify both UIs show **ICE Path: `host`** (direct LAN P2P).
7. Toggle `allow_remote_input` ON on PC #1, test touch-to-pointer clicks, two-finger right-click, two-finger scroll, display switch, and media/slide RPC buttons.
8. Send a >5 MB file both directions and verify SHA-256 completion + progress % + speed. Copy text on PC and verify it appears on mobile without bouncing back.
9. Test **PC-to-Phone**: click **Push URL to Phone** and **Send Notification to Phone** on the desktop GUI and verify the companion action arrives on the mobile **Files & Clip** tab.

### Phase 3: Cross-Network Connection Test (Expect `srflx` or `relay` ICE Path)
1. Deploy `docker compose up -d` on a cloud VM with a public IP (`TURN_PUBLIC_HOST`) and valid TLS certs.
2. Connect the Python agent from home/office Wi-Fi (`wss://your-domain:8443`) and the mobile app over **cellular 4G/5G** (Wi-Fi disabled).
3. Pair via 6-digit code and approve the session.
4. Check the **ICE Path** badge in both UIs:
   - Symmetric/cone NAT hole-punching succeeds → shows **`srflx`** (direct P2P via STUN).
   - Strict/carrier-grade NAT or firewall blocks UDP P2P → automatically falls back to coturn **`relay`** (UDP 3478 or TURNS TLS on 443).
5. Verify screen streaming, normalized touch input, 32 KB chunked file transfer with backpressure, and clipboard sync all succeed over the `relay` path.
#   C a m - V i e w e r  
 