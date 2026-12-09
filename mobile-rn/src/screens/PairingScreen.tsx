import React, { useState } from 'react';
import {
  FlatList,
  Modal,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import QRCode from 'react-native-qrcode-svg';
import type {
  DeviceIdentity,
  IcePathType,
  IncomingPairPrompt,
  PeerDeviceInfo,
} from '../types/protocol';
import { parseQrPairingPayload } from '../webrtc/inputHelpers';

interface PairingScreenProps {
  identity: DeviceIdentity;
  signalingConnected: boolean;
  signalingDetail: string;
  sessionState: string;
  icePath: IcePathType;
  pairingCode: string;
  qrPayload: string;
  peers: PeerDeviceInfo[];
  incomingPair: IncomingPairPrompt | null;
  onRefreshPairingCode: () => void;
  onPairByCode: (code: string) => void;
  onPairPeer: (peerDeviceId: string) => void;
  onRespondPair: (approved: boolean) => void;
  onEndSession: () => void;
}

/**
 * Device discovery, 6-digit / QR pairing UI, online peer directory,
 * explicit host consent modal, and live ICE path indicator (`host`, `srflx`, `relay`).
 */
export const PairingScreen: React.FC<PairingScreenProps> = ({
  identity,
  signalingConnected,
  signalingDetail,
  sessionState,
  icePath,
  pairingCode,
  qrPayload,
  peers,
  incomingPair,
  onRefreshPairingCode,
  onPairByCode,
  onPairPeer,
  onRespondPair,
  onEndSession,
}) => {
  const [enteredCode, setEnteredCode] = useState('');
  const [qrInputModalVisible, setQrInputModalVisible] = useState(false);
  const [rawQrText, setRawQrText] = useState('');

  /**
   * Validates and submits either a 6-digit code or parsed QR payload.
   */
  const handleConnectCode = () => {
    const parsed = parseQrPairingPayload(enteredCode);
    if (parsed) {
      onPairByCode(parsed.pairingCode);
      setEnteredCode('');
    }
  };

  /**
   * Parses pasted/scanned QR JSON payload from a camera scanner bridge.
   */
  const handleApplyQrPayload = () => {
    const parsed = parseQrPairingPayload(rawQrText);
    if (parsed) {
      onPairByCode(parsed.pairingCode);
      setRawQrText('');
      setQrInputModalVisible(false);
    }
  };

  return (
    <View style={styles.container}>
      {/* Connection & ICE path status bar */}
      <View style={styles.statusCard}>
        <Text style={styles.title}>{identity.deviceName}</Text>
        <Text style={styles.subtle}>
          ID: {identity.deviceId} ({identity.platform})
        </Text>
        <View style={styles.badgeRow}>
          <View
            style={[
              styles.badge,
              { backgroundColor: signalingConnected ? '#166534' : '#991b1b' },
            ]}
          >
            <Text style={styles.badgeText}>Signaling: {signalingDetail}</Text>
          </View>
          <View style={[styles.badge, { backgroundColor: '#1e3a8a' }]}>
            <Text style={styles.badgeText}>ICE Path: {icePath}</Text>
          </View>
        </View>
        {sessionState === 'connected' && (
          <TouchableOpacity style={styles.dangerBtn} onPress={onEndSession}>
            <Text style={styles.btnText}>End Active Session</Text>
          </TouchableOpacity>
        )}
      </View>

      {/* Pair with Desktop Host via 6-Digit Code or QR */}
      <View style={styles.card}>
        <Text style={styles.sectionTitle}>Connect to Desktop or Peer</Text>
        <View style={styles.row}>
          <TextInput
            style={styles.input}
            value={enteredCode}
            onChangeText={setEnteredCode}
            placeholder="Enter 6-digit code"
            keyboardType="number-pad"
            maxLength={6}
            placeholderTextColor="#94a3b8"
          />
          <TouchableOpacity style={styles.primaryBtn} onPress={handleConnectCode}>
            <Text style={styles.btnText}>Pair</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.secondaryBtn}
            onPress={() => setQrInputModalVisible(true)}
          >
            <Text style={styles.btnText}>Scan QR</Text>
          </TouchableOpacity>
        </View>
      </View>

      {/* Share this phone's one-time code / QR for PC-to-Phone pairing */}
      <View style={styles.card}>
        <View style={styles.rowBetween}>
          <View>
            <Text style={styles.sectionTitle}>My One-Time Pairing Code</Text>
            <Text style={styles.bigCode}>{pairingCode || '------'}</Text>
            <TouchableOpacity style={styles.secondaryBtn} onPress={onRefreshPairingCode}>
              <Text style={styles.btnText}>Regenerate Code</Text>
            </TouchableOpacity>
          </View>
          {qrPayload ? (
            <View style={styles.qrWrapper}>
              <QRCode value={qrPayload} size={96} />
            </View>
          ) : null}
        </View>
      </View>

      {/* Online Devices List */}
      <View style={[styles.card, { flex: 1 }]}>
        <Text style={styles.sectionTitle}>Online Devices ({peers.length})</Text>
        <FlatList
          data={peers}
          keyExtractor={(item) => item.deviceId}
          ListEmptyComponent={
            <Text style={styles.subtle}>Waiting for other devices to register...</Text>
          }
          renderItem={({ item }) => (
            <View style={styles.peerRow}>
              <View>
                <Text style={styles.peerName}>
                  {item.deviceName} ({item.platform})
                </Text>
                <Text style={styles.subtle}>{item.deviceId}</Text>
              </View>
              <TouchableOpacity
                style={styles.primaryBtn}
                onPress={() => onPairPeer(item.deviceId)}
              >
                <Text style={styles.btnText}>Connect</Text>
              </TouchableOpacity>
            </View>
          )}
        />
      </View>

      {/* QR Payload Modal (integrates with VisionCamera/MLKit barcode callback) */}
      <Modal visible={qrInputModalVisible} transparent animationType="slide">
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.sectionTitle}>Scan or Paste QR Pairing Payload</Text>
            <Text style={styles.subtle}>
              Point camera scanner (or paste QR JSON payload from desktop agent) below:
            </Text>
            <TextInput
              style={[styles.input, { marginTop: 10, width: '100%' }]}
              value={rawQrText}
              onChangeText={setRawQrText}
              placeholder='{"type":"remote-d2d-pair","code":"123456"}'
              placeholderTextColor="#94a3b8"
            />
            <View style={[styles.row, { marginTop: 12, justifyContent: 'flex-end' }]}>
              <TouchableOpacity
                style={styles.secondaryBtn}
                onPress={() => setQrInputModalVisible(false)}
              >
                <Text style={styles.btnText}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.primaryBtn} onPress={handleApplyQrPayload}>
                <Text style={styles.btnText}>Redeem QR</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      {/* Explicit Host Consent Modal */}
      <Modal visible={incomingPair !== null} transparent animationType="fade">
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.sectionTitle}>Incoming Connection Request</Text>
            {incomingPair && (
              <>
                <Text style={styles.peerName}>
                  {incomingPair.requester.deviceName} ({incomingPair.requester.platform})
                </Text>
                <Text style={styles.subtle}>ID: {incomingPair.requester.deviceId}</Text>
                <Text style={[styles.subtle, { marginTop: 8 }]}>
                  Requested: {incomingPair.requestedCapabilities.join(', ')}
                </Text>
              </>
            )}
            <View style={[styles.row, { marginTop: 16, justifyContent: 'space-between' }]}>
              <TouchableOpacity
                style={styles.dangerBtn}
                onPress={() => onRespondPair(false)}
              >
                <Text style={styles.btnText}>Reject</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={styles.primaryBtn}
                onPress={() => onRespondPair(true)}
              >
                <Text style={styles.btnText}>Approve</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, padding: 12, backgroundColor: '#0f172a', gap: 10 },
  statusCard: { backgroundColor: '#1e293b', borderRadius: 10, padding: 12, gap: 6 },
  card: { backgroundColor: '#1e293b', borderRadius: 10, padding: 12, gap: 8 },
  title: { color: '#f8fafc', fontSize: 18, fontWeight: '700' },
  sectionTitle: { color: '#f8fafc', fontSize: 15, fontWeight: '600' },
  subtle: { color: '#94a3b8', fontSize: 12 },
  bigCode: { color: '#38bdf8', fontSize: 28, fontWeight: '800', letterSpacing: 4, marginVertical: 4 },
  badgeRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 4 },
  badge: { borderRadius: 6, paddingHorizontal: 8, paddingVertical: 4 },
  badgeText: { color: '#f8fafc', fontSize: 11, fontWeight: '600' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  input: {
    flex: 1,
    backgroundColor: '#0f172a',
    color: '#f8fafc',
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderWidth: 1,
    borderColor: '#334155',
  },
  primaryBtn: { backgroundColor: '#0284c7', borderRadius: 8, paddingHorizontal: 14, paddingVertical: 9 },
  secondaryBtn: { backgroundColor: '#475569', borderRadius: 8, paddingHorizontal: 12, paddingVertical: 9 },
  dangerBtn: { backgroundColor: '#dc2626', borderRadius: 8, paddingHorizontal: 14, paddingVertical: 9 },
  btnText: { color: '#ffffff', fontWeight: '600', fontSize: 13 },
  qrWrapper: { backgroundColor: '#ffffff', padding: 6, borderRadius: 8 },
  peerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderBottomColor: '#334155',
  },
  peerName: { color: '#e2e8f0', fontSize: 14, fontWeight: '600' },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.65)',
    justifyContent: 'center',
    padding: 20,
  },
  modalCard: { backgroundColor: '#1e293b', borderRadius: 12, padding: 16, gap: 6 },
});
