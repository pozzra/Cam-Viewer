/**
 * Shared signaling, WebRTC DataChannel, file transfer, and remote-control
 * protocol types for the React Native mobile client.
 */

export type DevicePlatform = 'windows' | 'macos' | 'linux' | 'android' | 'ios';

export type IcePathType = 'host' | 'srflx' | 'prflx' | 'relay' | 'disconnected' | 'unknown';

export interface DeviceCapabilities {
  allow_screen_view: boolean;
  allow_remote_input: boolean;
  allow_file_transfer: boolean;
  allow_clipboard_sync: boolean;
}

export interface DeviceIdentity {
  deviceId: string;
  deviceName: string;
  platform: 'android' | 'ios';
  signalingWsUrl: string;
  apiKey: string;
  capabilities: DeviceCapabilities;
}

export interface PeerDeviceInfo {
  deviceId: string;
  deviceName: string;
  platform: DevicePlatform;
  capabilities: DeviceCapabilities;
  online: boolean;
  lastSeenAt: number;
}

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

export interface SignalingEnvelope<TPayload = Record<string, unknown>> {
  fromDeviceId: string;
  toDeviceId: string;
  sessionId: string;
  type: SignalingMessageType;
  payload: TPayload;
}

export interface TurnCredentials {
  username: string;
  credential: string;
  ttl: number;
  expiresAt: number;
  uris: string[];
}

export interface DisplayDescriptor {
  index: number;
  name: string;
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface TransferProgress {
  fileId: string;
  fileName: string;
  direction: 'send' | 'receive';
  bytesTransferred: number;
  totalBytes: number;
  percent: number;
  bytesPerSec: number;
  status: 'in_progress' | 'completed' | 'cancelled' | 'error';
  detail?: string;
}

export interface IncomingPairPrompt {
  sessionId: string;
  requester: PeerDeviceInfo;
  requestedCapabilities: string[];
}

export interface CompanionActionEvent {
  id: string;
  action: string;
  data: Record<string, unknown>;
  receivedAt: number;
}
