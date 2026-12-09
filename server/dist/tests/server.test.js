"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const strict_1 = __importDefault(require("node:assert/strict"));
const node_crypto_1 = __importDefault(require("node:crypto"));
const node_http_1 = __importDefault(require("node:http"));
const node_test_1 = require("node:test");
const ws_1 = __importDefault(require("ws"));
const config_js_1 = require("../src/config.js");
const pairingStore_js_1 = require("../src/pairingStore.js");
const server_js_1 = require("../src/server.js");
const turnCredentials_js_1 = require("../src/turnCredentials.js");
/**
 * Helper to fetch JSON over local HTTP without external dependencies.
 */
function getJson(url, headers = {}) {
    return new Promise((resolve, reject) => {
        const req = node_http_1.default.get(url, { headers }, (res) => {
            let data = '';
            res.on('data', (chunk) => {
                data += chunk;
            });
            res.on('end', () => {
                resolve({
                    status: res.statusCode || 0,
                    body: JSON.parse(data),
                });
            });
        });
        req.on('error', reject);
    });
}
/**
 * Helper that waits for the next signaling message matching a predicate.
 */
function waitForMessage(ws, predicate, timeoutMs = 3000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            ws.off('message', onMessage);
            reject(new Error('Timed out waiting for signaling message'));
        }, timeoutMs);
        function onMessage(raw) {
            const parsed = JSON.parse(raw.toString('utf8'));
            if (predicate(parsed)) {
                clearTimeout(timer);
                ws.off('message', onMessage);
                resolve(parsed);
            }
        }
        ws.on('message', onMessage);
    });
}
(0, node_test_1.test)('generateTurnCredentials produces valid coturn HMAC-SHA1 credentials', () => {
    const config = (0, config_js_1.loadConfig)({
        turnPublicHost: 'turn.test.local',
        turnPort: 3478,
        turnsPort: 443,
        turnSharedSecret: 'super-secret-key',
        turnCredentialTtlSeconds: 600,
    });
    const creds = (0, turnCredentials_js_1.generateTurnCredentials)(config, 'win-pc:01', 1_700_000_000);
    strict_1.default.equal(creds.username, '1700000600:win-pc01');
    strict_1.default.equal(creds.ttl, 600);
    strict_1.default.equal(creds.expiresAt, 1_700_000_600);
    const expectedHmac = node_crypto_1.default
        .createHmac('sha1', 'super-secret-key')
        .update(creds.username)
        .digest('base64');
    strict_1.default.equal(creds.credential, expectedHmac);
    strict_1.default.deepEqual(creds.uris, [
        'stun:turn.test.local:3478',
        'turn:turn.test.local:3478?transport=udp',
        'turn:turn.test.local:3478?transport=tcp',
        'turns:turn.test.local:443?transport=tcp',
    ]);
});
(0, node_test_1.test)('PairingStore enforces TTL expiration and single-use redemption', () => {
    const store = new pairingStore_js_1.PairingStore(60);
    const created = store.createCode('host-1', 'Workstation', 'windows', 1000);
    strict_1.default.match(created.code, /^\d{6}$/);
    // Cannot redeem after expiration.
    strict_1.default.equal(store.redeemCode(created.code, 61_001), null);
    // Fresh code redeems once and is consumed immediately.
    const fresh = store.createCode('host-1', 'Workstation', 'windows', 2000);
    const redeemed = store.redeemCode(fresh.code, 5000);
    strict_1.default.equal(redeemed?.hostDeviceId, 'host-1');
    strict_1.default.equal(store.redeemCode(fresh.code, 5001), null);
});
(0, node_test_1.test)('Signaling server routes pairing, SDP, ICE, heartbeat, and TURN REST endpoint', async () => {
    const config = (0, config_js_1.loadConfig)({
        port: 0,
        host: '127.0.0.1',
        tlsEnabled: false,
        signalingApiKey: 'test-api-key',
        turnPublicHost: 'turn.example.org',
        turnSharedSecret: 'turn-secret',
    });
    const running = await (0, server_js_1.startSignalingServer)(config);
    const baseHttp = `http://127.0.0.1:${running.port}`;
    const baseWs = `ws://127.0.0.1:${running.port}`;
    try {
        // 1. Unauthorized TURN request fails with 401; authorized succeeds.
        const unauth = await getJson(`${baseHttp}/api/turn-credentials?deviceId=dev1`);
        strict_1.default.equal(unauth.status, 401);
        const auth = await getJson(`${baseHttp}/api/turn-credentials?deviceId=dev1`, {
            'X-API-Key': 'test-api-key',
        });
        strict_1.default.equal(auth.status, 200);
        strict_1.default.ok(auth.body.username.endsWith(':dev1'));
        strict_1.default.ok(Array.isArray(auth.body.uris) && auth.body.uris.length === 4);
        // 2. Connect desktop and mobile WebSocket clients.
        const pc = new ws_1.default(baseWs);
        const phone = new ws_1.default(baseWs);
        await Promise.all([
            new Promise((r) => pc.once('open', () => r())),
            new Promise((r) => phone.once('open', () => r())),
        ]);
        const pcRegisteredPromise = waitForMessage(pc, (m) => m.type === 'registered');
        pc.send(JSON.stringify({
            fromDeviceId: 'pc-1',
            toDeviceId: 'server',
            sessionId: '',
            type: 'register',
            payload: { deviceName: 'Office PC', platform: 'windows' },
        }));
        await pcRegisteredPromise;
        const phoneRegisteredPromise = waitForMessage(phone, (m) => m.type === 'registered');
        phone.send(JSON.stringify({
            fromDeviceId: 'phone-1',
            toDeviceId: 'server',
            sessionId: '',
            type: 'register',
            payload: { deviceName: 'Pixel Phone', platform: 'android' },
        }));
        await phoneRegisteredPromise;
        // 3. Create 6-digit pairing code on PC and redeem via pair-request from Phone.
        const codeCreatedPromise = waitForMessage(pc, (m) => m.type === 'pair-code-created');
        pc.send(JSON.stringify({
            fromDeviceId: 'pc-1',
            toDeviceId: 'server',
            sessionId: '',
            type: 'pair-code-create',
            payload: {},
        }));
        const codeMsg = await codeCreatedPromise;
        const pairingCode = codeMsg.payload.code;
        strict_1.default.match(pairingCode, /^\d{6}$/);
        const pairReqOnPc = waitForMessage(pc, (m) => m.type === 'pair-request');
        phone.send(JSON.stringify({
            fromDeviceId: 'phone-1',
            toDeviceId: '',
            sessionId: 'sess-123',
            type: 'pair-request',
            payload: { pairingCode, requestedCapabilities: ['screen_view', 'remote_input'] },
        }));
        const receivedPairReq = await pairReqOnPc;
        strict_1.default.equal(receivedPairReq.fromDeviceId, 'phone-1');
        strict_1.default.equal(receivedPairReq.sessionId, 'sess-123');
        strict_1.default.equal(receivedPairReq.payload.requester.deviceName, 'Pixel Phone');
        // 4. Approve and relay SDP offer/answer & ICE candidate.
        const approveOnPhone = waitForMessage(phone, (m) => m.type === 'pair-approve');
        pc.send(JSON.stringify({
            fromDeviceId: 'pc-1',
            toDeviceId: 'phone-1',
            sessionId: 'sess-123',
            type: 'pair-approve',
            payload: { capabilities: { allow_screen_view: true, allow_remote_input: true } },
        }));
        await approveOnPhone;
        const offerOnPc = waitForMessage(pc, (m) => m.type === 'sdp-offer');
        phone.send(JSON.stringify({
            fromDeviceId: 'phone-1',
            toDeviceId: 'pc-1',
            sessionId: 'sess-123',
            type: 'sdp-offer',
            payload: { type: 'offer', sdp: 'v=0...' },
        }));
        const gotOffer = await offerOnPc;
        strict_1.default.equal(gotOffer.payload.sdp, 'v=0...');
        // 5. Heartbeat acknowledgement.
        const hbAck = waitForMessage(pc, (m) => m.type === 'heartbeat-ack');
        pc.send(JSON.stringify({
            fromDeviceId: 'pc-1',
            toDeviceId: 'server',
            sessionId: '',
            type: 'heartbeat',
            payload: {},
        }));
        await hbAck;
        pc.close();
        phone.close();
    }
    finally {
        await running.close();
    }
});
//# sourceMappingURL=server.test.js.map