"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.startSignalingServer = startSignalingServer;
const node_fs_1 = __importDefault(require("node:fs"));
const node_http_1 = __importDefault(require("node:http"));
const node_https_1 = __importDefault(require("node:https"));
const node_url_1 = require("node:url");
const ws_1 = require("ws");
const signalingHub_js_1 = require("./signalingHub.js");
const turnCredentials_js_1 = require("./turnCredentials.js");
/**
 * Sends a JSON HTTP response with consistent security and CORS headers.
 *
 * @param res HTTP server response.
 * @param statusCode HTTP status code.
 * @param body Serializable payload.
 * @param corsOrigin Configured CORS origin header.
 */
function sendJson(res, statusCode, body, corsOrigin) {
    const payload = JSON.stringify(body);
    res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': corsOrigin,
        'Access-Control-Allow-Methods': 'GET, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key',
    });
    res.end(payload);
}
/**
 * Validates optional API key authentication on REST endpoints using either
 * `Authorization: Bearer <key>` or `X-API-Key: <key>`.
 *
 * @param req Incoming HTTP request.
 * @param expectedKey Configured `SIGNALING_API_KEY` (empty string disables auth).
 */
function isAuthorizedRequest(req, expectedKey) {
    if (!expectedKey) {
        return true;
    }
    const apiKeyHeader = req.headers['x-api-key'];
    if (typeof apiKeyHeader === 'string' && apiKeyHeader === expectedKey) {
        return true;
    }
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
        const token = authHeader.slice('Bearer '.length).trim();
        return token === expectedKey;
    }
    return false;
}
/**
 * Creates, configures, and starts the HTTP/HTTPS + WebSocket signaling server.
 *
 * Exposed endpoints:
 *   - `GET /health`
 *   - `GET /api/turn-credentials?deviceId=<id>`
 *   - `GET /api/devices`
 *   - `WS /ws` (or root `/`) for WebSocket signaling
 *
 * @param config Loaded server configuration.
 */
async function startSignalingServer(config) {
    const hub = new signalingHub_js_1.SignalingHub(config.pairingCodeTtlSeconds, config.heartbeatTimeoutMs);
    hub.start();
    const requestListener = (req, res) => {
        if (req.method === 'OPTIONS') {
            res.writeHead(204, {
                'Access-Control-Allow-Origin': config.corsOrigin,
                'Access-Control-Allow-Methods': 'GET, OPTIONS',
                'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key',
            });
            res.end();
            return;
        }
        const requestUrl = new node_url_1.URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
        if (req.method === 'GET' && requestUrl.pathname === '/health') {
            sendJson(res, 200, {
                status: 'ok',
                onlineDevices: hub.listOnlineDevices().length,
                tlsEnabled: config.tlsEnabled,
                timestamp: Date.now(),
            }, config.corsOrigin);
            return;
        }
        if (req.method === 'GET' && requestUrl.pathname === '/api/turn-credentials') {
            if (!isAuthorizedRequest(req, config.signalingApiKey)) {
                sendJson(res, 401, { error: 'Unauthorized TURN credential request' }, config.corsOrigin);
                return;
            }
            const deviceId = requestUrl.searchParams.get('deviceId') || 'anonymous';
            const credentials = (0, turnCredentials_js_1.generateTurnCredentials)(config, deviceId);
            sendJson(res, 200, credentials, config.corsOrigin);
            return;
        }
        if (req.method === 'GET' && requestUrl.pathname === '/api/devices') {
            if (!isAuthorizedRequest(req, config.signalingApiKey)) {
                sendJson(res, 401, { error: 'Unauthorized device directory request' }, config.corsOrigin);
                return;
            }
            sendJson(res, 200, { devices: hub.listOnlineDevices() }, config.corsOrigin);
            return;
        }
        sendJson(res, 404, { error: 'Not Found' }, config.corsOrigin);
    };
    let httpServer;
    if (config.tlsEnabled) {
        const cert = node_fs_1.default.readFileSync(config.tlsCertPath);
        const key = node_fs_1.default.readFileSync(config.tlsKeyPath);
        httpServer = node_https_1.default.createServer({ cert, key }, requestListener);
    }
    else {
        httpServer = node_http_1.default.createServer(requestListener);
    }
    const wss = new ws_1.WebSocketServer({
        server: httpServer,
        maxPayload: 256 * 1024, // 256 KB max signaling frame (SDPs + ICE candidates)
    });
    wss.on('connection', (socket) => {
        hub.handleConnection(socket);
    });
    await new Promise((resolve, reject) => {
        httpServer.once('error', reject);
        httpServer.listen(config.port, config.host, () => {
            httpServer.removeListener('error', reject);
            resolve();
        });
    });
    const address = httpServer.address();
    const boundPort = address ? address.port : config.port;
    const close = async () => {
        hub.stop();
        await new Promise((resolve) => {
            wss.close(() => {
                httpServer.close(() => resolve());
            });
        });
    };
    return {
        httpServer,
        wss,
        hub,
        port: boundPort,
        close,
    };
}
//# sourceMappingURL=server.js.map