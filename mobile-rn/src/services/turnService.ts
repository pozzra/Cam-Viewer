import type { TurnCredentials } from '../types/protocol';
import { deriveHttpBaseUrl } from './deviceIdentity';

/**
 * Fetches ephemeral HMAC-SHA1 TURN/STUN credentials from `GET /api/turn-credentials`
 * prior to instantiating an `RTCPeerConnection`.
 *
 * Falls back to public Google STUN if the credential endpoint is unreachable so
 * LAN / simple-NAT sessions can still attempt connectivity.
 */
export async function fetchTurnCredentials(
  signalingWsUrl: string,
  deviceId: string,
  apiKey: string = ''
): Promise<TurnCredentials> {
  const httpBase = deriveHttpBaseUrl(signalingWsUrl);
  const url = `${httpBase}/api/turn-credentials?deviceId=${encodeURIComponent(deviceId)}`;
  const headers: Record<string, string> = {};
  if (apiKey) {
    headers['X-API-Key'] = apiKey;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 8000);

  try {
    const response = await fetch(url, { headers, signal: controller.signal });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} from /api/turn-credentials`);
    }
    const data = (await response.json()) as TurnCredentials;
    return data;
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Converts a `TurnCredentials` response into WebRTC `RTCIceServer[]` configuration.
 */
export function buildIceServersFromTurn(creds: TurnCredentials | null): Array<{
  urls: string | string[];
  username?: string;
  credential?: string;
}> {
  if (!creds || !Array.isArray(creds.uris) || creds.uris.length === 0) {
    return [{ urls: 'stun:stun.l.google.com:19302' }];
  }
  return [
    {
      urls: creds.uris,
      username: creds.username,
      credential: creds.credential,
    },
  ];
}
