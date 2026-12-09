"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.loadConfig = loadConfig;
const node_path_1 = __importDefault(require("node:path"));
const dotenv_1 = __importDefault(require("dotenv"));
// Load environment variables from `.env` in server directory or project root if present.
dotenv_1.default.config();
dotenv_1.default.config({ path: node_path_1.default.resolve(process.cwd(), '..', '.env') });
/**
 * Parses a boolean environment variable safely.
 *
 * @param value Raw environment string.
 * @param fallback Default value when unset.
 */
function parseBoolean(value, fallback) {
    if (value === undefined) {
        return fallback;
    }
    return value.trim().toLowerCase() === 'true';
}
/**
 * Parses a positive integer environment variable with fallback validation.
 *
 * @param value Raw environment string.
 * @param fallback Default numeric value.
 */
function parsePositiveInt(value, fallback) {
    if (!value) {
        return fallback;
    }
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}
/**
 * Loads and normalizes the server configuration from environment variables.
 *
 * @param overrides Optional partial overrides (useful for integration tests).
 */
function loadConfig(overrides = {}) {
    const config = {
        port: parsePositiveInt(process.env.PORT, 8443),
        host: process.env.HOST || '0.0.0.0',
        tlsEnabled: parseBoolean(process.env.TLS_ENABLED, false),
        tlsCertPath: process.env.TLS_CERT_PATH || '/app/certs/fullchain.pem',
        tlsKeyPath: process.env.TLS_KEY_PATH || '/app/certs/privkey.pem',
        signalingApiKey: process.env.SIGNALING_API_KEY || '',
        pairingCodeTtlSeconds: parsePositiveInt(process.env.PAIRING_CODE_TTL_SECONDS, 300),
        heartbeatTimeoutMs: parsePositiveInt(process.env.HEARTBEAT_TIMEOUT_MS, 45000),
        turnPublicHost: process.env.TURN_PUBLIC_HOST || '127.0.0.1',
        turnPort: parsePositiveInt(process.env.TURN_PORT, 3478),
        turnsPort: parsePositiveInt(process.env.TURNS_PORT, 443),
        turnSharedSecret: process.env.TURN_SHARED_SECRET || 'dev-insecure-turn-secret-change-me',
        turnCredentialTtlSeconds: parsePositiveInt(process.env.TURN_CREDENTIAL_TTL_SECONDS, 3600),
        corsOrigin: process.env.CORS_ORIGIN || '*',
        ...overrides,
    };
    return config;
}
//# sourceMappingURL=config.js.map