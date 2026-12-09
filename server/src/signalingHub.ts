import crypto from 'node:crypto';
import WebSocket from 'ws';
import { PairingStore } from './pairingStore.js';
import type {
  ConnectedDevice,
  DeviceCapabilities,
  DevicePlatform,
  PublicDeviceInfo,
  SignalingEnvelope,
  SignalingMessageType,
} from './types.js';

const VALID_PLATFORMS = new Set<DevicePlatform>([
  'windows',
  'macos',
  'linux',
  'android',
  'ios',
]);

const RELAYABLE_TYPES = new Set<SignalingMessageType>([
  'pair-approve',
  'pair-reject',
  'sdp-offer',
  'sdp-answer',
  'ice-candidate',
  'session-end',
]);

const DEFAULT_CAPABILITIES: DeviceCapabilities = {
  allow_screen_view: true,
  allow_remote_input: false,
  allow_file_transfer: true,
  allow_clipboard_sync: true,
};

/**
 * Coordinates WebSocket device registration, presence heartbeats, one-time
 * 6-digit pairing codes, and point-to-point signaling relay for WebRTC.
 */
export class SignalingHub {
  private readonly devices = new Map<string, ConnectedDevice>();
  private readonly socketToDeviceId = new Map<WebSocket, string>();
  private readonly pairingStore: PairingStore;
  private readonly heartbeatTimeoutMs: number;
  private cleanupTimer: NodeJS.Timeout | null = null;

  /**
   * @param pairingCodeTtlSeconds TTL for 6-digit pairing codes.
   * @param heartbeatTimeoutMs Silence threshold before marking a peer offline.
   */
  constructor(pairingCodeTtlSeconds: number, heartbeatTimeoutMs: number) {
    this.pairingStore = new PairingStore(pairingCodeTtlSeconds);
    this.heartbeatTimeoutMs = heartbeatTimeoutMs;
  }

  /**
   * Starts the background sweep timer that prunes expired pairing codes
   * and stale connections that stopped sending 15-second heartbeats.
   */
  public start(): void {
    if (this.cleanupTimer) {
      return;
    }
    this.cleanupTimer = setInterval(() => {
      this.pruneStaleDevices();
      this.pairingStore.pruneExpired();
    }, 10_000);
    // Allow process exit even if timer exists during shutdown.
    this.cleanupTimer.unref();
  }

  /**
   * Stops the sweep timer and closes all active WebSocket connections cleanly.
   */
  public stop(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    for (const device of this.devices.values()) {
      try {
        device.socket.close(1001, 'Server shutting down');
      } catch {
        // Ignore socket close errors during teardown.
      }
    }
    this.devices.clear();
    this.socketToDeviceId.clear();
  }

  /**
   * Attaches message and lifecycle listeners to a newly accepted WebSocket client.
   *
   * @param socket Raw WebSocket client instance.
   */
  public handleConnection(socket: WebSocket): void {
    socket.on('message', (rawData) => {
      this.onRawMessage(socket, rawData);
    });

    socket.on('close', () => {
      this.unregisterSocket(socket);
    });

    socket.on('error', () => {
      this.unregisterSocket(socket);
    });
  }

  /**
   * Returns a snapshot list of all currently online devices for REST or WS queries.
   */
  public listOnlineDevices(): PublicDeviceInfo[] {
    const result: PublicDeviceInfo[] = [];
    for (const device of this.devices.values()) {
      result.push(this.toPublicInfo(device));
    }
    return result;
  }

  /**
   * Parses and dispatches an incoming JSON signaling frame.
   *
   * @param socket Sender WebSocket.
   * @param rawData Raw WebSocket payload buffer/string.
   */
  private onRawMessage(socket: WebSocket, rawData: WebSocket.RawData): void {
    let message: SignalingEnvelope<Record<string, unknown>>;
    try {
      const text = typeof rawData === 'string' ? rawData : rawData.toString('utf8');
      message = JSON.parse(text) as SignalingEnvelope<Record<string, unknown>>;
    } catch {
      this.sendError(socket, '', 'INVALID_JSON', 'Malformed JSON signaling frame');
      return;
    }

    if (!message || typeof message.type !== 'string') {
      this.sendError(socket, '', 'INVALID_FRAME', 'Missing signaling message type');
      return;
    }

    if (message.type === 'register') {
      this.handleRegister(socket, message);
      return;
    }

    const authenticatedDeviceId = this.socketToDeviceId.get(socket);
    if (!authenticatedDeviceId) {
      this.sendError(socket, message.sessionId || '', 'UNREGISTERED', 'Device must send register first');
      return;
    }

    // Prevent sender spoofing by enforcing the socket's authenticated deviceId.
    if (message.fromDeviceId && message.fromDeviceId !== authenticatedDeviceId) {
      this.sendError(socket, message.sessionId || '', 'SPOOFED_SENDER', 'fromDeviceId does not match registered device');
      return;
    }
    message.fromDeviceId = authenticatedDeviceId;

    switch (message.type) {
      case 'heartbeat':
        this.handleHeartbeat(socket, authenticatedDeviceId, message);
        break;
      case 'pair-code-create':
        this.handlePairCodeCreate(socket, authenticatedDeviceId, message.sessionId || '');
        break;
      case 'pair-request':
        this.handlePairRequest(socket, authenticatedDeviceId, message);
        break;
      default:
        if (RELAYABLE_TYPES.has(message.type)) {
          this.forwardToPeer(socket, message);
        } else {
          this.sendError(socket, message.sessionId || '', 'UNKNOWN_TYPE', `Unsupported message type: ${message.type}`);
        }
    }
  }

  /**
   * Registers or refreshes a device connection in the active directory.
   *
   * @param socket Client WebSocket.
   * @param message Registration envelope containing deviceName, platform, and capabilities.
   */
  private handleRegister(socket: WebSocket, message: SignalingEnvelope<Record<string, unknown>>): void {
    const deviceId = typeof message.fromDeviceId === 'string' ? message.fromDeviceId.trim() : '';
    if (!deviceId || deviceId.length > 128) {
      this.sendError(socket, message.sessionId || '', 'INVALID_DEVICE_ID', 'Valid fromDeviceId is required');
      return;
    }

    const payload = message.payload || {};
    const rawPlatform = typeof payload.platform === 'string' ? payload.platform.toLowerCase() : 'linux';
    const platform: DevicePlatform = VALID_PLATFORMS.has(rawPlatform as DevicePlatform)
      ? (rawPlatform as DevicePlatform)
      : 'linux';
    const deviceName =
      typeof payload.deviceName === 'string' && payload.deviceName.trim()
        ? payload.deviceName.trim().slice(0, 64)
        : `Device-${deviceId.slice(0, 6)}`;

    const capabilities = this.normalizeCapabilities(payload.capabilities);

    // Replace stale socket if the same deviceId reconnects before old socket closes.
    const previous = this.devices.get(deviceId);
    if (previous && previous.socket !== socket) {
      this.socketToDeviceId.delete(previous.socket);
      try {
        previous.socket.close(1000, 'Replaced by newer connection');
      } catch {
        // Ignore close failure.
      }
    }

    const now = Date.now();
    const record: ConnectedDevice = {
      deviceId,
      deviceName,
      platform,
      capabilities,
      socket,
      connectedAt: now,
      lastHeartbeatAt: now,
    };

    this.devices.set(deviceId, record);
    this.socketToDeviceId.set(socket, deviceId);

    this.sendEnvelope(socket, {
      fromDeviceId: 'server',
      toDeviceId: deviceId,
      sessionId: message.sessionId || '',
      type: 'registered',
      payload: {
        device: this.toPublicInfo(record),
        peers: this.listOnlineDevices().filter((peer) => peer.deviceId !== deviceId),
      },
    });

    this.broadcastPeersUpdate();
  }

  /**
   * Updates the device's heartbeat timestamp and optionally syncs updated capability flags.
   *
   * @param socket Client WebSocket.
   * @param deviceId Authenticated device ID.
   * @param message Heartbeat signaling message.
   */
  private handleHeartbeat(
    socket: WebSocket,
    deviceId: string,
    message: SignalingEnvelope<Record<string, unknown>>
  ): void {
    const device = this.devices.get(deviceId);
    if (!device) {
      return;
    }

    device.lastHeartbeatAt = Date.now();
    if (message.payload && typeof message.payload.capabilities === 'object' && message.payload.capabilities !== null) {
      device.capabilities = this.normalizeCapabilities(message.payload.capabilities);
      this.broadcastPeersUpdate();
    }

    this.sendEnvelope(socket, {
      fromDeviceId: 'server',
      toDeviceId: deviceId,
      sessionId: message.sessionId || '',
      type: 'heartbeat-ack',
      payload: { serverTime: device.lastHeartbeatAt },
    });
  }

  /**
   * Generates a 6-digit one-time pairing code and QR payload for the requesting host.
   *
   * @param socket Host WebSocket.
   * @param deviceId Host device ID.
   * @param sessionId Correlation session ID.
   */
  private handlePairCodeCreate(socket: WebSocket, deviceId: string, sessionId: string): void {
    const device = this.devices.get(deviceId);
    if (!device) {
      return;
    }

    const record = this.pairingStore.createCode(device.deviceId, device.deviceName, device.platform);
    const qrPayload = JSON.stringify({
      v: 1,
      type: 'remote-d2d-pair',
      code: record.code,
      hostDeviceId: record.hostDeviceId,
      hostDeviceName: record.hostDeviceName,
      hostPlatform: record.hostPlatform,
      expiresAt: record.expiresAt,
    });

    this.sendEnvelope(socket, {
      fromDeviceId: 'server',
      toDeviceId: deviceId,
      sessionId,
      type: 'pair-code-created',
      payload: {
        code: record.code,
        expiresAt: record.expiresAt,
        qrPayload,
      },
    });
  }

  /**
   * Handles incoming pairing requests addressed either by `toDeviceId` or by a
   * one-time 6-digit `pairingCode` inside `payload`.
   *
   * @param socket Requester WebSocket.
   * @param requesterId Authenticated requester device ID.
   * @param message Pair-request signaling envelope.
   */
  private handlePairRequest(
    socket: WebSocket,
    requesterId: string,
    message: SignalingEnvelope<Record<string, unknown>>
  ): void {
    const requester = this.devices.get(requesterId);
    if (!requester) {
      return;
    }

    const payload = message.payload || {};
    let targetDeviceId = typeof message.toDeviceId === 'string' ? message.toDeviceId.trim() : '';
    const pairingCode = typeof payload.pairingCode === 'string' ? payload.pairingCode.trim() : '';

    if (pairingCode) {
      const redeemed = this.pairingStore.redeemCode(pairingCode);
      if (!redeemed) {
        this.sendError(socket, message.sessionId || '', 'INVALID_PAIRING_CODE', 'Pairing code is invalid or expired');
        return;
      }
      targetDeviceId = redeemed.hostDeviceId;
    }

    if (!targetDeviceId || targetDeviceId === requesterId) {
      this.sendError(socket, message.sessionId || '', 'INVALID_TARGET', 'Valid target device is required');
      return;
    }

    const target = this.devices.get(targetDeviceId);
    if (!target || target.socket.readyState !== WebSocket.OPEN) {
      this.sendError(socket, message.sessionId || '', 'PEER_OFFLINE', `Target device ${targetDeviceId} is offline`);
      return;
    }

    const sessionId = message.sessionId || crypto.randomUUID();
    const enrichedEnvelope: SignalingEnvelope<Record<string, unknown>> = {
      fromDeviceId: requesterId,
      toDeviceId: targetDeviceId,
      sessionId,
      type: 'pair-request',
      payload: {
        ...payload,
        requester: this.toPublicInfo(requester),
        pairedViaCode: Boolean(pairingCode),
      },
    };

    this.sendEnvelope(target.socket, enrichedEnvelope);
  }

  /**
   * Forwards point-to-point signaling messages (`pair-approve`, `pair-reject`,
   * `sdp-offer`, `sdp-answer`, `ice-candidate`, `session-end`) to `toDeviceId`.
   *
   * @param senderSocket Sender WebSocket (for error feedback if target is offline).
   * @param message Canonical signaling envelope.
   */
  private forwardToPeer(
    senderSocket: WebSocket,
    message: SignalingEnvelope<Record<string, unknown>>
  ): void {
    const targetId = typeof message.toDeviceId === 'string' ? message.toDeviceId.trim() : '';
    if (!targetId) {
      this.sendError(senderSocket, message.sessionId || '', 'MISSING_TARGET', 'toDeviceId is required');
      return;
    }

    const target = this.devices.get(targetId);
    if (!target || target.socket.readyState !== WebSocket.OPEN) {
      this.sendError(senderSocket, message.sessionId || '', 'PEER_OFFLINE', `Peer ${targetId} is not connected`);
      return;
    }

    this.sendEnvelope(target.socket, message);
  }

  /**
   * Removes a closed or errored socket and notifies remaining online peers.
   *
   * @param socket Disconnected WebSocket.
   */
  private unregisterSocket(socket: WebSocket): void {
    const deviceId = this.socketToDeviceId.get(socket);
    if (!deviceId) {
      return;
    }
    this.socketToDeviceId.delete(socket);

    const existing = this.devices.get(deviceId);
    if (existing && existing.socket === socket) {
      this.devices.delete(deviceId);
      this.pairingStore.revokeForDevice(deviceId);
      this.broadcastPeersUpdate();
    }
  }

  /**
   * Disconnects and removes any device that missed heartbeats beyond `heartbeatTimeoutMs`.
   *
   * @param nowMs Current epoch timestamp in ms.
   */
  public pruneStaleDevices(nowMs: number = Date.now()): string[] {
    const pruned: string[] = [];
    for (const [deviceId, device] of this.devices.entries()) {
      if (nowMs - device.lastHeartbeatAt > this.heartbeatTimeoutMs) {
        pruned.push(deviceId);
        this.devices.delete(deviceId);
        this.socketToDeviceId.delete(device.socket);
        this.pairingStore.revokeForDevice(deviceId);
        try {
          device.socket.close(4000, 'Heartbeat timeout');
        } catch {
          // Ignore close error on already dead socket.
        }
      }
    }
    if (pruned.length > 0) {
      this.broadcastPeersUpdate();
    }
    return pruned;
  }

  /**
   * Broadcasts the latest online peer list to every connected device.
   */
  private broadcastPeersUpdate(): void {
    const allPeers = this.listOnlineDevices();
    for (const device of this.devices.values()) {
      if (device.socket.readyState !== WebSocket.OPEN) {
        continue;
      }
      this.sendEnvelope(device.socket, {
        fromDeviceId: 'server',
        toDeviceId: device.deviceId,
        sessionId: '',
        type: 'peers-update',
        payload: {
          peers: allPeers.filter((peer) => peer.deviceId !== device.deviceId),
        },
      });
    }
  }

  /**
   * Normalizes untrusted capability flags into a strict boolean structure.
   *
   * @param rawCapabilities Untrusted payload field.
   */
  private normalizeCapabilities(rawCapabilities: unknown): DeviceCapabilities {
    if (!rawCapabilities || typeof rawCapabilities !== 'object') {
      return { ...DEFAULT_CAPABILITIES };
    }
    const caps = rawCapabilities as Record<string, unknown>;
    return {
      allow_screen_view: typeof caps.allow_screen_view === 'boolean' ? caps.allow_screen_view : true,
      allow_remote_input: typeof caps.allow_remote_input === 'boolean' ? caps.allow_remote_input : false,
      allow_file_transfer: typeof caps.allow_file_transfer === 'boolean' ? caps.allow_file_transfer : true,
      allow_clipboard_sync: typeof caps.allow_clipboard_sync === 'boolean' ? caps.allow_clipboard_sync : true,
    };
  }

  /**
   * Converts an internal device record into a public-safe descriptor.
   *
   * @param device Connected device record.
   */
  private toPublicInfo(device: ConnectedDevice): PublicDeviceInfo {
    return {
      deviceId: device.deviceId,
      deviceName: device.deviceName,
      platform: device.platform,
      capabilities: { ...device.capabilities },
      online: true,
      lastSeenAt: device.lastHeartbeatAt,
    };
  }

  /**
   * Serializes and transmits a signaling envelope if the WebSocket is open.
   *
   * @param socket Recipient WebSocket.
   * @param envelope Signaling envelope.
   */
  private sendEnvelope(socket: WebSocket, envelope: SignalingEnvelope<unknown>): void {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(envelope));
    }
  }

  /**
   * Sends a structured error envelope back to a client socket.
   *
   * @param socket Recipient WebSocket.
   * @param sessionId Associated session identifier.
   * @param code Machine-readable error code.
   * @param message Human-readable error explanation.
   */
  private sendError(socket: WebSocket, sessionId: string, code: string, message: string): void {
    const deviceId = this.socketToDeviceId.get(socket) || '';
    this.sendEnvelope(socket, {
      fromDeviceId: 'server',
      toDeviceId: deviceId,
      sessionId,
      type: 'error',
      payload: { code, message },
    });
  }
}
