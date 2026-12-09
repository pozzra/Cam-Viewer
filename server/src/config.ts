import path from 'node:path';
import dotenv from 'dotenv';

// Load environment variables from `.env` in server directory or project root if present.
dotenv.config();
dotenv.config({ path: path.resolve(process.cwd(), '..', '.env') });

/**
 * Runtime configuration for the signaling server and TURN credential generator.
 */
export interface ServerConfig {
  /** TCP port for HTTP/HTTPS + WebSocket server. */
  port: number;
  /** Bind address (0.0.0.0 for container/network listening). */
  host: string;
  /** Whether to terminate TLS directly inside Node.js using cert/key files. */
  tlsEnabled: boolean;
  /** Path to PEM certificate chain when TLS is enabled. */
  tlsCertPath: string;
  /** Path to PEM private key when TLS is enabled. */
  tlsKeyPath: string;
  /** Optional API key required on `/api/turn-credentials` (recommended in production). */
  signalingApiKey: string;
  /** Lifetime of 6-digit pairing codes in seconds. */
  pairingCodeTtlSeconds: number;
  /** Maximum silence before a device is pruned as offline (ms). */
  heartbeatTimeoutMs: number;
  /** Public hostname or IP of the coturn server. */
  turnPublicHost: string;
  /** Standard STUN/TURN UDP & TCP listening port on coturn. */
  turnPort: number;
  /** TURNS (TURN over TLS) fallback port on coturn (typically 443). */
  turnsPort: number;
  /** Shared HMAC-SHA1 secret matching coturn's `--static-auth-secret`. */
  turnSharedSecret: string;
  /** Validity window in seconds for generated ephemeral TURN credentials. */
  turnCredentialTtlSeconds: number;
  /** Allowed CORS origin header value. */
  corsOrigin: string;
}

/**
 * Parses a boolean environment variable safely.
 *
 * @param value Raw environment string.
 * @param fallback Default value when unset.
 */
function parseBoolean(value: string | undefined, fallback: boolean): boolean {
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
function parsePositiveInt(value: string | undefined, fallback: number): number {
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
export function loadConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  const config: ServerConfig = {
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
