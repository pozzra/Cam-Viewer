import crypto from 'node:crypto';
import type { ServerConfig } from './config.js';
import type { TurnCredentialsResponse } from './types.js';

/**
 * Generates time-limited HMAC-SHA1 TURN credentials compatible with coturn's
 * `use-auth-secret` (REST API ephemeral credential specification).
 *
 * Format:
 *   username   = "<unixExpiryTimestamp>:<deviceId>"
 *   credential = base64(HMAC-SHA1(sharedSecret, username))
 *
 * @param config Server configuration containing TURN host, ports, secret, and TTL.
 * @param deviceId Requesting device identifier embedded in the ephemeral username.
 * @param nowSeconds Optional epoch timestamp in seconds (injected for deterministic tests).
 */
export function generateTurnCredentials(
  config: ServerConfig,
  deviceId: string,
  nowSeconds: number = Math.floor(Date.now() / 1000)
): TurnCredentialsResponse {
  // Sanitize deviceId so colons cannot alter coturn's `<timestamp>:<id>` parsing.
  const safeDeviceId = deviceId.replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 64) || 'anonymous';
  const ttl = config.turnCredentialTtlSeconds;
  const expiresAt = nowSeconds + ttl;
  const username = `${expiresAt}:${safeDeviceId}`;

  // coturn validates the password by recomputing HMAC-SHA1 over `username`
  // using the shared static-auth-secret and checking base64 equality.
  const credential = crypto
    .createHmac('sha1', config.turnSharedSecret)
    .update(username)
    .digest('base64');

  const host = config.turnPublicHost;
  const uris = [
    `stun:${host}:${config.turnPort}`,
    `turn:${host}:${config.turnPort}?transport=udp`,
    `turn:${host}:${config.turnPort}?transport=tcp`,
    `turns:${host}:${config.turnsPort}?transport=tcp`,
  ];

  return {
    username,
    credential,
    ttl,
    expiresAt,
    uris,
  };
}
