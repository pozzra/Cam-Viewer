import type WebSocket from 'ws';

/**
 * Supported endpoint operating system platforms.
 */
export type DevicePlatform = 'windows' | 'macos' | 'linux' | 'android' | 'ios';

/**
 * Capability flags advertised by a device and enforced by the host.
 */
export interface DeviceCapabilities {
  allow_screen_view: boolean;
  allow_remote_input: boolean;
  allow_file_transfer: boolean;
  allow_clipboard_sync: boolean;
}

/**
 * Standard signaling message types exchanged over WebSocket.
 */
export type SignalingMessageType =
  | 'register'
  | 'registered'
  | 'peers-update'
  | 'pair-code-create'
  | 'pair-code-created'
  | 'pair-request'
  | 'pair-approve'
  | 'pair-reject'
  | 'sdp-offer'
  | 'sdp-answer'
  | 'ice-candidate'
  | 'session-end'
  | 'heartbeat'
  | 'heartbeat-ack'
  | 'error';

/**
 * Canonical signaling envelope shared across server, Python desktop agent,
 * and React Native mobile client.
 */
export interface SignalingEnvelope<TPayload = Record<string, unknown>> {
  fromDeviceId: string;
  toDeviceId: string;
  sessionId: string;
  type: SignalingMessageType;
  payload: TPayload;
}

/**
 * Online device record maintained in memory by the signaling hub.
 */
export interface ConnectedDevice {
  deviceId: string;
  deviceName: string;
  platform: DevicePlatform;
  capabilities: DeviceCapabilities;
  socket: WebSocket;
  connectedAt: number;
  lastHeartbeatAt: number;
}

/**
 * Public-safe projection of a connected device sent to peers.
 */
export interface PublicDeviceInfo {
  deviceId: string;
  deviceName: string;
  platform: DevicePlatform;
  capabilities: DeviceCapabilities;
  online: boolean;
  lastSeenAt: number;
}

/**
 * Active one-time 6-digit pairing code record.
 */
export interface PairingCodeRecord {
  code: string;
  hostDeviceId: string;
  hostDeviceName: string;
  hostPlatform: DevicePlatform;
  createdAt: number;
  expiresAt: number;
}

/**
 * Response body returned by `GET /api/turn-credentials`.
 */
export interface TurnCredentialsResponse {
  username: string;
  credential: string;
  ttl: number;
  expiresAt: number;
  uris: string[];
}
