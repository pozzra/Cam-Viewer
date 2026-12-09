import type { DeviceIdentity, SignalingEnvelope, SignalingMessageType } from '../types/protocol';

const HEARTBEAT_INTERVAL_MS = 15_000;

export interface SignalingClientCallbacks {
  onMessage: (envelope: SignalingEnvelope<Record<string, unknown>>) => void;
  onConnectionChange: (connected: boolean, detail: string) => void;
}

/**
 * WebSocket signaling client for React Native with 15-second heartbeat pings,
 * exponential backoff reconnection, and canonical message envelopes.
 */
export class MobileSignalingClient {
  private identity: DeviceIdentity;
  private readonly callbacks: SignalingClientCallbacks;
  private socket: WebSocket | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = true;
  private backoffMs = 1000;

  /**
   * @param identity Persistent mobile device identity and server URL.
   * @param callbacks Lifecycle and message handlers.
   */
  constructor(identity: DeviceIdentity, callbacks: SignalingClientCallbacks) {
    this.identity = identity;
    this.callbacks = callbacks;
  }

  /**
   * Updates identity/URL configuration and restarts the socket connection.
   */
  public updateIdentity(nextIdentity: DeviceIdentity): void {
    this.identity = nextIdentity;
    if (!this.stopped) {
      this.disconnect();
      this.connect();
    }
  }

  /**
   * Opens the WebSocket signaling connection and begins automatic reconnection.
   */
  public connect(): void {
    this.stopped = false;
    this.openSocket();
  }

  /**
   * Closes the WebSocket cleanly and stops all heartbeat/reconnect timers.
   */
  public disconnect(): void {
    this.stopped = true;
    this.clearTimers();
    if (this.socket) {
      try {
        this.socket.close(1000, 'Client disconnect');
      } catch {
        // Ignore close error.
      }
      this.socket = null;
    }
    this.callbacks.onConnectionChange(false, 'Disconnected');
  }

  /**
   * Sends a canonical `{ fromDeviceId, toDeviceId, sessionId, type, payload }` frame.
   */
  public sendEnvelope(
    type: SignalingMessageType,
    toDeviceId: string,
    sessionId: string = '',
    payload: Record<string, unknown> = {}
  ): void {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      throw new Error('Signaling WebSocket is not connected');
    }
    const envelope: SignalingEnvelope<Record<string, unknown>> = {
      fromDeviceId: this.identity.deviceId,
      toDeviceId,
      sessionId,
      type,
      payload,
    };
    this.socket.send(JSON.stringify(envelope));
  }

  /**
   * Requests a one-time 6-digit pairing code and QR payload from the signaling server.
   */
  public requestPairingCode(): void {
    this.sendEnvelope('pair-code-create', 'server');
  }

  /**
   * Initiates a pairing request using either a target `deviceId` or a 6-digit `pairingCode`.
   */
  public sendPairRequest(
    sessionId: string,
    options: { toDeviceId?: string; pairingCode?: string; requestedCapabilities?: string[] }
  ): void {
    const payload: Record<string, unknown> = {
      requestedCapabilities: options.requestedCapabilities || [
        'screen_view',
        'remote_input',
        'file_transfer',
        'clipboard_sync',
      ],
    };
    if (options.pairingCode) {
      payload.pairingCode = options.pairingCode.trim();
    }
    this.sendEnvelope('pair-request', options.toDeviceId || '', sessionId, payload);
  }

  /**
   * Sends explicit host approval or rejection for an incoming pairing request.
   */
  public sendPairDecision(toDeviceId: string, sessionId: string, approved: boolean, reason = ''): void {
    if (approved) {
      this.sendEnvelope('pair-approve', toDeviceId, sessionId, {
        capabilities: this.identity.capabilities,
      });
    } else {
      this.sendEnvelope('pair-reject', toDeviceId, sessionId, {
        reason: reason || 'Rejected by mobile user',
      });
    }
  }

  /**
   * Pushes updated capability flags immediately via a heartbeat frame.
   */
  public syncCapabilities(): void {
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.sendEnvelope('heartbeat', 'server', '', {
        capabilities: this.identity.capabilities,
      });
    }
  }

  /**
   * Instantiates the underlying WebSocket and wires open/message/close/error handlers.
   */
  private openSocket(): void {
    if (this.stopped) {
      return;
    }
    this.clearTimers();

    const ws = new WebSocket(this.identity.signalingWsUrl);
    this.socket = ws;
    this.callbacks.onConnectionChange(false, `Connecting to ${this.identity.signalingWsUrl}...`);

    ws.onopen = () => {
      this.backoffMs = 1000;
      this.callbacks.onConnectionChange(true, 'Connected');

      this.sendEnvelope('register', 'server', '', {
        deviceName: this.identity.deviceName,
        platform: this.identity.platform,
        capabilities: this.identity.capabilities,
      });

      this.heartbeatTimer = setInterval(() => {
        try {
          this.sendEnvelope('heartbeat', 'server', '', {
            capabilities: this.identity.capabilities,
          });
        } catch {
          // Socket close handler triggers reconnect.
        }
      }, HEARTBEAT_INTERVAL_MS);
    };

    ws.onmessage = (event) => {
      try {
        const parsed = JSON.parse(String(event.data)) as SignalingEnvelope<Record<string, unknown>>;
        this.callbacks.onMessage(parsed);
      } catch {
        // Ignore malformed frame.
      }
    };

    ws.onerror = () => {
      this.callbacks.onConnectionChange(false, 'WebSocket error');
    };

    ws.onclose = () => {
      this.clearTimers();
      this.socket = null;
      if (this.stopped) {
        return;
      }
      const delay = this.backoffMs;
      this.backoffMs = Math.min(this.backoffMs * 2, 30_000);
      this.callbacks.onConnectionChange(false, `Disconnected. Reconnecting in ${Math.round(delay / 1000)}s`);
      this.reconnectTimer = setTimeout(() => this.openSocket(), delay);
    };
  }

  /**
   * Clears heartbeat and reconnect timers safely.
   */
  private clearTimers(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}
