import {
  MediaStream,
  RTCIceCandidate,
  RTCPeerConnection,
  RTCSessionDescription,
} from 'react-native-webrtc';
import { MobileClipboardSync } from '../services/clipboardSync';
import { MobileFileTransferService, type DataChannelLike } from '../services/fileTransferService';
import type { MobileSignalingClient } from '../services/signalingClient';
import { buildIceServersFromTurn, fetchTurnCredentials } from '../services/turnService';
import type {
  CompanionActionEvent,
  DeviceIdentity,
  DisplayDescriptor,
  IcePathType,
  TransferProgress,
} from '../types/protocol';
import { createUuidV4 } from '../services/cryptoUtils';

export interface PeerManagerEvents {
  onSessionStateChange: (state: 'idle' | 'connecting' | 'connected' | 'disconnected', detail: string) => void;
  onIcePathChange: (path: IcePathType) => void;
  onRemoteStream: (stream: MediaStream | null) => void;
  onDisplaysUpdate: (displays: DisplayDescriptor[], activeIndex: number) => void;
  onTransferProgress: (progress: TransferProgress) => void;
  onClipboardUpdate: (text: string, source: 'local' | 'remote') => void;
  onCompanionAction: (event: CompanionActionEvent) => void;
}

/**
 * Coordinates the `react-native-webrtc` `RTCPeerConnection`, dynamic TURN
 * credentials, three dedicated DataChannels (`control-reliable`, `input-realtime`,
 * `file-transfer`), remote video stream, and live ICE path inspection.
 */
export class MobileWebRTCPeerManager {
  private pc: RTCPeerConnection | null = null;
  private controlChannel: any = null;
  private inputChannel: any = null;
  private fileChannel: any = null;

  private sessionId = '';
  private peerDeviceId = '';
  private icePath: IcePathType = 'disconnected';
  private statsTimer: ReturnType<typeof setInterval> | null = null;

  public readonly fileService: MobileFileTransferService;
  public readonly clipboardSync: MobileClipboardSync;

  constructor(
    private identity: DeviceIdentity,
    private readonly signaling: MobileSignalingClient,
    private readonly events: PeerManagerEvents
  ) {
    this.fileService = new MobileFileTransferService(
      (msg) => this.sendControlJson(msg),
      (progress) => this.events.onTransferProgress(progress)
    );
    this.clipboardSync = new MobileClipboardSync(
      (text, sha256) => this.sendControlJson({ type: 'clipboard-sync', text, sha256 }),
      () => this.identity.capabilities.allow_clipboard_sync,
      (text, source) => this.events.onClipboardUpdate(text, source)
    );
  }

  /**
   * Updates stored identity/capabilities reference when settings change.
   */
  public updateIdentity(next: DeviceIdentity): void {
    this.identity = next;
  }

  /**
   * Initiates a WebRTC session as the offerer (creates all 3 DataChannels + SDP offer).
   */
  public async startSessionAsOfferer(sessionId: string, peerDeviceId: string): Promise<void> {
    await this.closeSession(false);
    this.sessionId = sessionId;
    this.peerDeviceId = peerDeviceId;

    await this.createPeerConnection();
    if (!this.pc) {
      return;
    }

    // Request receive-only video transceiver so desktop can stream its screen track.
    this.pc.addTransceiver('video', { direction: 'recvonly' });

    this.controlChannel = this.pc.createDataChannel('control-reliable', { ordered: true });
    this.wireControlChannel(this.controlChannel);

    this.inputChannel = this.pc.createDataChannel('input-realtime', {
      ordered: false,
      maxRetransmits: 0,
    });
    this.wireInputChannel(this.inputChannel);

    this.fileChannel = this.pc.createDataChannel('file-transfer', { ordered: true });
    this.wireFileChannel(this.fileChannel);

    const offer = await this.pc.createOffer({});
    await this.pc.setLocalDescription(offer);

    this.signaling.sendEnvelope('sdp-offer', peerDeviceId, sessionId, {
      type: offer.type,
      sdp: offer.sdp,
    });
    this.events.onSessionStateChange('connecting', `Negotiating with ${peerDeviceId}...`);
  }

  /**
   * Accepts an incoming `sdp-offer` (e.g. PC-to-Phone workflow) and returns an `sdp-answer`.
   */
  public async handleSdpOffer(
    sessionId: string,
    fromDeviceId: string,
    payload: Record<string, unknown>
  ): Promise<void> {
    await this.closeSession(false);
    this.sessionId = sessionId;
    this.peerDeviceId = fromDeviceId;

    await this.createPeerConnection();
    if (!this.pc) {
      return;
    }

    const offerDesc = new RTCSessionDescription({
      type: String(payload.type || 'offer'),
      sdp: String(payload.sdp || ''),
    });
    await this.pc.setRemoteDescription(offerDesc);

    const answer = await this.pc.createAnswer();
    await this.pc.setLocalDescription(answer);

    this.signaling.sendEnvelope('sdp-answer', fromDeviceId, sessionId, {
      type: answer.type,
      sdp: answer.sdp,
    });
    this.events.onSessionStateChange('connecting', `Answering ${fromDeviceId}...`);
  }

  /**
   * Applies the remote peer's `sdp-answer`.
   */
  public async handleSdpAnswer(payload: Record<string, unknown>): Promise<void> {
    if (!this.pc) {
      return;
    }
    const answerDesc = new RTCSessionDescription({
      type: String(payload.type || 'answer'),
      sdp: String(payload.sdp || ''),
    });
    await this.pc.setRemoteDescription(answerDesc);
  }

  /**
   * Adds a trickle ICE candidate received over WebSocket signaling.
   */
  public async handleIceCandidate(payload: Record<string, unknown>): Promise<void> {
    if (!this.pc || !payload.candidate) {
      return;
    }
    try {
      await this.pc.addIceCandidate(
        new RTCIceCandidate({
          candidate: String(payload.candidate),
          sdpMid: payload.sdpMid !== undefined ? String(payload.sdpMid) : undefined,
          sdpMLineIndex:
            typeof payload.sdpMLineIndex === 'number' ? payload.sdpMLineIndex : undefined,
        })
      );
    } catch {
      // Ignore late/stale ICE candidates.
    }
  }

  /**
   * Tears down the WebRTC peer connection, timers, and clipboard polling cleanly.
   */
  public async closeSession(notifyPeer: boolean = true): Promise<void> {
    if (notifyPeer && this.peerDeviceId && this.sessionId) {
      try {
        this.signaling.sendEnvelope('session-end', this.peerDeviceId, this.sessionId, {
          reason: 'Ended by mobile client',
        });
      } catch {
        // Ignore if signaling is disconnected.
      }
    }

    this.clipboardSync.stop();
    if (this.statsTimer) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }

    if (this.pc) {
      try {
        this.pc.close();
      } catch {
        // Ignore close error.
      }
      this.pc = null;
    }

    this.controlChannel = null;
    this.inputChannel = null;
    this.fileChannel = null;
    this.sessionId = '';
    this.peerDeviceId = '';
    this.icePath = 'disconnected';
    this.events.onRemoteStream(null);
    this.events.onIcePathChange('disconnected');
    this.events.onSessionStateChange('idle', 'Disconnected');
  }

  /**
   * Sends a reliable JSON RPC command over `control-reliable`.
   */
  public sendControlJson(msg: Record<string, unknown>): void {
    if (this.controlChannel && this.controlChannel.readyState === 'open') {
      this.controlChannel.send(JSON.stringify(msg));
    }
  }

  /**
   * Sends a low-latency pointer, gesture, scroll, or key event over `input-realtime`.
   */
  public sendRealtimeInput(event: Record<string, unknown>): void {
    if (this.inputChannel && this.inputChannel.readyState === 'open') {
      this.inputChannel.send(JSON.stringify(event));
    }
  }

  /**
   * Sends a high-level presentation/media RPC command (`media_play_pause`, `slide_next`, etc.).
   */
  public sendRpcCommand(action: string, params: Record<string, unknown> = {}): void {
    this.sendControlJson({ type: 'rpc-command', action, params });
  }

  /**
   * Switches the active remote desktop monitor index.
   */
  public selectRemoteDisplay(displayIndex: number): void {
    this.sendControlJson({ type: 'select-display', displayIndex });
  }

  /**
   * Streams a local file to the paired peer over the `file-transfer` DataChannel.
   */
  public async sendFile(fileUri: string, fileName: string): Promise<string> {
    if (!this.identity.capabilities.allow_file_transfer) {
      throw new Error('File transfer capability is turned off in Settings');
    }
    if (!this.fileChannel || this.fileChannel.readyState !== 'open') {
      throw new Error('file-transfer DataChannel is not open');
    }
    return this.fileService.sendFileFromUri(fileUri, fileName, this.fileChannel as DataChannelLike);
  }

  /**
   * Fetches fresh STUN + TURN credentials from `/api/turn-credentials` and
   * initializes a new `RTCPeerConnection`.
   */
  private async createPeerConnection(): Promise<void> {
    let creds = null;
    try {
      creds = await fetchTurnCredentials(
        this.identity.signalingWsUrl,
        this.identity.deviceId,
        this.identity.apiKey
      );
    } catch {
      // Fallback to STUN-only if credential endpoint is temporarily unreachable.
      creds = null;
    }

    const iceServers = buildIceServersFromTurn(creds);
    const pc = new RTCPeerConnection({ iceServers } as any);
    this.pc = pc;

    (pc as any).onicecandidate = (event: any) => {
      if (event?.candidate && this.peerDeviceId) {
        this.signaling.sendEnvelope('ice-candidate', this.peerDeviceId, this.sessionId, {
          candidate: event.candidate.candidate,
          sdpMid: event.candidate.sdpMid,
          sdpMLineIndex: event.candidate.sdpMLineIndex,
        });
      }
    };

    (pc as any).ontrack = (event: any) => {
      const stream: MediaStream | undefined = event?.streams?.[0];
      if (stream) {
        this.events.onRemoteStream(stream);
      }
    };

    (pc as any).ondatachannel = (event: any) => {
      const channel = event?.channel;
      if (!channel) {
        return;
      }
      if (channel.label === 'control-reliable') {
        this.controlChannel = channel;
        this.wireControlChannel(channel);
      } else if (channel.label === 'input-realtime') {
        this.inputChannel = channel;
        this.wireInputChannel(channel);
      } else if (channel.label === 'file-transfer') {
        this.fileChannel = channel;
        this.wireFileChannel(channel);
      }
    };

    (pc as any).oniceconnectionstatechange = () => {
      const state = pc.iceConnectionState;
      if (state === 'connected' || state === 'completed') {
        this.events.onSessionStateChange('connected', `Connected to ${this.peerDeviceId}`);
        this.clipboardSync.start();
        this.startIceStatsPolling();
      } else if (state === 'failed' || state === 'closed') {
        this.events.onSessionStateChange('disconnected', `ICE ${state}`);
        void this.closeSession(false);
      }
    };
  }

  /**
   * Attaches handlers to the reliable control JSON channel.
   */
  private wireControlChannel(channel: any): void {
    channel.onmessage = (event: any) => {
      try {
        const msg = JSON.parse(String(event.data)) as Record<string, unknown>;
        const type = String(msg.type || '');

        if (type.startsWith('file-')) {
          if (this.identity.capabilities.allow_file_transfer) {
            void this.fileService.handleControlMessage(msg);
          }
          return;
        }

        if (type === 'clipboard-sync') {
          this.clipboardSync.applyRemoteClipboard(
            String(msg.text || ''),
            typeof msg.sha256 === 'string' ? msg.sha256 : undefined
          );
          return;
        }

        if (type === 'host-info' && Array.isArray(msg.displays)) {
          this.events.onDisplaysUpdate(
            msg.displays as DisplayDescriptor[],
            Number(msg.activeDisplay || 1)
          );
          return;
        }

        if (type === 'companion-action') {
          this.events.onCompanionAction({
            id: createUuidV4(),
            action: String(msg.action || 'unknown'),
            data: (msg.data as Record<string, unknown>) || {},
            receivedAt: Date.now(),
          });
        }
      } catch {
        // Ignore malformed control payload.
      }
    };
  }

  /**
   * Attaches handlers to `input-realtime` (mobile mostly sends on this channel).
   */
  private wireInputChannel(_channel: any): void {
    // Mobile acts as remote controller; OS sandboxing prevents cross-app input injection on iOS/Android.
  }

  /**
   * Attaches binary chunk and `bufferedamountlow` backpressure handlers to `file-transfer`.
   */
  private wireFileChannel(channel: any): void {
    channel.binaryType = 'arraybuffer';
    channel.onbufferedamountlow = () => {
      this.fileService.notifyBufferedAmountLow();
    };
    channel.onmessage = (event: any) => {
      if (!this.identity.capabilities.allow_file_transfer) {
        return;
      }
      if (event.data instanceof ArrayBuffer || ArrayBuffer.isView(event.data)) {
        const buffer = event.data instanceof ArrayBuffer ? event.data : event.data.buffer;
        this.fileService.handleBinaryChunk(buffer);
      }
    };
  }

  /**
   * Polls `pc.getStats()` every 3 seconds to surface `host` vs `srflx` vs `relay` in the UI.
   */
  private startIceStatsPolling(): void {
    if (this.statsTimer) {
      clearInterval(this.statsTimer);
    }
    this.statsTimer = setInterval(async () => {
      if (!this.pc) {
        return;
      }
      try {
        const stats: Map<string, any> = await (this.pc as any).getStats();
        let selectedPair: any = null;
        stats.forEach((stat: any) => {
          if (stat.type === 'candidate-pair' && stat.state === 'succeeded') {
            if (stat.nominated || !selectedPair) {
              selectedPair = stat;
            }
          }
        });
        if (selectedPair) {
          const local = stats.get(selectedPair.localCandidateId);
          const remote = stats.get(selectedPair.remoteCandidateId);
          const localType = String(local?.candidateType || 'unknown');
          const remoteType = String(remote?.candidateType || 'unknown');
          const path = (
            localType === 'relay' || remoteType === 'relay' ? 'relay' : localType
          ) as IcePathType;
          if (path !== this.icePath) {
            this.icePath = path;
            this.events.onIcePathChange(path);
          }
        }
      } catch {
        // Ignore transient getStats failures.
      }
    }, 3000);
  }
}
