import React, { useEffect, useRef, useState } from 'react';
import { SafeAreaView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import type { MediaStream } from 'react-native-webrtc';
import { FilesClipboardScreen } from './src/screens/FilesClipboardScreen';
import { PairingScreen } from './src/screens/PairingScreen';
import { RemoteControlScreen } from './src/screens/RemoteControlScreen';
import { SettingsScreen } from './src/screens/SettingsScreen';
import { createUuidV4 } from './src/services/cryptoUtils';
import { loadOrCreateDeviceIdentity, saveDeviceIdentity } from './src/services/deviceIdentity';
import { MobileSignalingClient } from './src/services/signalingClient';
import type {
  CompanionActionEvent,
  DeviceIdentity,
  DisplayDescriptor,
  IcePathType,
  IncomingPairPrompt,
  PeerDeviceInfo,
  SignalingEnvelope,
  TransferProgress,
} from './src/types/protocol';
import { MobileWebRTCPeerManager } from './src/webrtc/peerManager';

type TabKey = 'pair' | 'remote' | 'files' | 'settings';

/**
 * Root React Native component orchestrating persistent identity, WebSocket signaling,
 * WebRTC peer connections, and the four-tab mobile UX.
 */
export default function App(): React.JSX.Element {
  const [activeTab, setActiveTab] = useState<TabKey>('pair');
  const [identity, setIdentity] = useState<DeviceIdentity | null>(null);
  const [signalingConnected, setSignalingConnected] = useState(false);
  const [signalingDetail, setSignalingDetail] = useState('Initializing...');
  const [sessionState, setSessionState] = useState<'idle' | 'connecting' | 'connected' | 'disconnected'>('idle');
  const [icePath, setIcePath] = useState<IcePathType>('disconnected');
  const [pairingCode, setPairingCode] = useState('');
  const [qrPayload, setQrPayload] = useState('');
  const [peers, setPeers] = useState<PeerDeviceInfo[]>([]);
  const [incomingPair, setIncomingPair] = useState<IncomingPairPrompt | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [displays, setDisplays] = useState<DisplayDescriptor[]>([]);
  const [activeDisplay, setActiveDisplay] = useState(1);
  const [transfers, setTransfers] = useState<TransferProgress[]>([]);
  const [clipboardText, setClipboardText] = useState('');
  const [companionEvents, setCompanionEvents] = useState<CompanionActionEvent[]>([]);

  const signalingRef = useRef<MobileSignalingClient | null>(null);
  const peerRef = useRef<MobileWebRTCPeerManager | null>(null);

  useEffect(() => {
    let mounted = true;

    async function bootstrap() {
      const loaded = await loadOrCreateDeviceIdentity();
      if (!mounted) {
        return;
      }
      setIdentity(loaded);

      const signaling = new MobileSignalingClient(loaded, {
        onConnectionChange: (connected, detail) => {
          setSignalingConnected(connected);
          setSignalingDetail(detail);
        },
        onMessage: (envelope) => handleSignalingMessage(envelope),
      });

      const peer = new MobileWebRTCPeerManager(loaded, signaling, {
        onSessionStateChange: (state, _detail) => {
          setSessionState(state);
          if (state === 'connected') {
            setActiveTab('remote');
          }
        },
        onIcePathChange: (path) => setIcePath(path),
        onRemoteStream: (stream) => setRemoteStream(stream),
        onDisplaysUpdate: (list, idx) => {
          setDisplays(list);
          setActiveDisplay(idx);
        },
        onTransferProgress: (progress) => {
          setTransfers((prev) => {
            const idx = prev.findIndex((t) => t.fileId === progress.fileId);
            if (idx === -1) {
              return [progress, ...prev];
            }
            const next = [...prev];
            next[idx] = progress;
            return next;
          });
        },
        onClipboardUpdate: (text) => setClipboardText(text),
        onCompanionAction: (event) => setCompanionEvents((prev) => [event, ...prev]),
      });

      signalingRef.current = signaling;
      peerRef.current = peer;
      signaling.connect();
    }

    /**
     * Routes canonical signaling envelopes between the WebSocket client and WebRTC manager.
     */
    function handleSignalingMessage(msg: SignalingEnvelope<Record<string, unknown>>) {
      const peer = peerRef.current;
      const signaling = signalingRef.current;
      if (!peer || !signaling) {
        return;
      }

      switch (msg.type) {
        case 'registered': {
          const onlinePeers = Array.isArray(msg.payload.peers)
            ? (msg.payload.peers as PeerDeviceInfo[])
            : [];
          setPeers(onlinePeers);
          signaling.requestPairingCode();
          break;
        }
        case 'peers-update': {
          const onlinePeers = Array.isArray(msg.payload.peers)
            ? (msg.payload.peers as PeerDeviceInfo[])
            : [];
          setPeers(onlinePeers);
          break;
        }
        case 'pair-code-created': {
          setPairingCode(String(msg.payload.code || ''));
          setQrPayload(String(msg.payload.qrPayload || ''));
          break;
        }
        case 'pair-request': {
          const requester = (msg.payload.requester as PeerDeviceInfo) || {
            deviceId: msg.fromDeviceId,
            deviceName: msg.fromDeviceId,
            platform: 'windows',
            capabilities: {
              allow_screen_view: false,
              allow_remote_input: false,
              allow_file_transfer: true,
              allow_clipboard_sync: true,
            },
            online: true,
            lastSeenAt: Date.now(),
          };
          const requestedCapabilities = Array.isArray(msg.payload.requestedCapabilities)
            ? (msg.payload.requestedCapabilities as string[])
            : [];
          setIncomingPair({
            sessionId: msg.sessionId,
            requester,
            requestedCapabilities,
          });
          break;
        }
        case 'pair-approve': {
          void peer.startSessionAsOfferer(msg.sessionId, msg.fromDeviceId);
          break;
        }
        case 'pair-reject': {
          setSessionState('disconnected');
          break;
        }
        case 'sdp-offer': {
          void peer.handleSdpOffer(msg.sessionId, msg.fromDeviceId, msg.payload);
          break;
        }
        case 'sdp-answer': {
          void peer.handleSdpAnswer(msg.payload);
          break;
        }
        case 'ice-candidate': {
          void peer.handleIceCandidate(msg.payload);
          break;
        }
        case 'session-end': {
          void peer.closeSession(false);
          break;
        }
        default:
          break;
      }
    }

    void bootstrap();

    return () => {
      mounted = false;
      void peerRef.current?.closeSession(true);
      signalingRef.current?.disconnect();
    };
  }, []);

  if (!identity) {
    return (
      <SafeAreaView style={styles.root}>
        <Text style={styles.loading}>Loading Remote D2D...</Text>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.root}>
      {/* Active Screen */}
      <View style={styles.screenWrap}>
        {activeTab === 'pair' && (
          <PairingScreen
            identity={identity}
            signalingConnected={signalingConnected}
            signalingDetail={signalingDetail}
            sessionState={sessionState}
            icePath={icePath}
            pairingCode={pairingCode}
            qrPayload={qrPayload}
            peers={peers}
            incomingPair={incomingPair}
            onRefreshPairingCode={() => signalingRef.current?.requestPairingCode()}
            onPairByCode={(code) =>
              signalingRef.current?.sendPairRequest(createUuidV4(), { pairingCode: code })
            }
            onPairPeer={(peerId) =>
              signalingRef.current?.sendPairRequest(createUuidV4(), { toDeviceId: peerId })
            }
            onRespondPair={(approved) => {
              if (!incomingPair) {
                return;
              }
              signalingRef.current?.sendPairDecision(
                incomingPair.requester.deviceId,
                incomingPair.sessionId,
                approved
              );
              setIncomingPair(null);
            }}
            onEndSession={() => void peerRef.current?.closeSession(true)}
          />
        )}

        {activeTab === 'remote' && (
          <RemoteControlScreen
            remoteStream={remoteStream}
            icePath={icePath}
            displays={displays}
            activeDisplay={activeDisplay}
            onSelectDisplay={(idx) => {
              setActiveDisplay(idx);
              peerRef.current?.selectRemoteDisplay(idx);
            }}
            onSendRealtimeInput={(ev) => peerRef.current?.sendRealtimeInput(ev)}
            onSendRpcCommand={(action, params) => peerRef.current?.sendRpcCommand(action, params)}
          />
        )}

        {activeTab === 'files' && (
          <FilesClipboardScreen
            clipboardText={clipboardText}
            transfers={transfers}
            companionEvents={companionEvents}
            onPushClipboard={(txt) => peerRef.current?.clipboardSync.pushText(txt)}
            onSendPickedFile={async (uri, name) => {
              await peerRef.current?.sendFile(uri, name);
            }}
            onCancelTransfer={(fileId) => peerRef.current?.fileService.cancelTransfer(fileId)}
          />
        )}

        {activeTab === 'settings' && (
          <SettingsScreen
            identity={identity}
            onSaveSettings={(next) => {
              setIdentity(next);
              void saveDeviceIdentity(next);
              peerRef.current?.updateIdentity(next);
              if (next.signalingWsUrl !== identity.signalingWsUrl || next.deviceName !== identity.deviceName) {
                signalingRef.current?.updateIdentity(next);
              } else {
                signalingRef.current?.syncCapabilities();
              }
            }}
          />
        )}
      </View>

      {/* Bottom Tab Navigation */}
      <View style={styles.tabBar}>
        {(
          [
            ['pair', 'Pair'],
            ['remote', 'Remote'],
            ['files', 'Files & Clip'],
            ['settings', 'Settings'],
          ] as Array<[TabKey, string]>
        ).map(([key, label]) => (
          <TouchableOpacity
            key={key}
            style={[styles.tabBtn, activeTab === key && styles.tabBtnActive]}
            onPress={() => setActiveTab(key)}
          >
            <Text style={styles.tabText}>{label}</Text>
          </TouchableOpacity>
        ))}
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#0f172a' },
  loading: { color: '#f8fafc', padding: 20, fontSize: 16 },
  screenWrap: { flex: 1 },
  tabBar: {
    flexDirection: 'row',
    backgroundColor: '#1e293b',
    borderTopWidth: 1,
    borderTopColor: '#334155',
  },
  tabBtn: { flex: 1, paddingVertical: 12, alignItems: 'center' },
  tabBtnActive: { borderTopWidth: 2, borderTopColor: '#38bdf8', backgroundColor: '#0f172a' },
  tabText: { color: '#f8fafc', fontSize: 12, fontWeight: '600' },
});
