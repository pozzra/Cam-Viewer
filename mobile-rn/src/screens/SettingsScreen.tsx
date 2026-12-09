import React, { useState } from 'react';
import {
  Platform,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import type { DeviceCapabilities, DeviceIdentity } from '../types/protocol';

interface SettingsScreenProps {
  identity: DeviceIdentity;
  onSaveSettings: (nextIdentity: DeviceIdentity) => void;
}

/**
 * Signaling configuration, live capability switches, and iOS/Android OS permission
 * & sandboxing guidance screen.
 */
export const SettingsScreen: React.FC<SettingsScreenProps> = ({ identity, onSaveSettings }) => {
  const [wsUrl, setWsUrl] = useState(identity.signalingWsUrl);
  const [deviceName, setDeviceName] = useState(identity.deviceName);
  const [apiKey, setApiKey] = useState(identity.apiKey);
  const [caps, setCaps] = useState<DeviceCapabilities>({ ...identity.capabilities });

  /**
   * Saves updated server URL, device name, API key, and capability toggles.
   */
  const handleSave = () => {
    onSaveSettings({
      ...identity,
      signalingWsUrl: wsUrl.trim(),
      deviceName: deviceName.trim() || identity.deviceName,
      apiKey: apiKey.trim(),
      capabilities: caps,
    });
  };

  /**
   * Toggles an individual capability flag and immediately persists/syncs it.
   */
  const toggleCap = (key: keyof DeviceCapabilities) => {
    const updated = { ...caps, [key]: !caps[key] };
    setCaps(updated);
    onSaveSettings({
      ...identity,
      signalingWsUrl: wsUrl.trim(),
      deviceName: deviceName.trim() || identity.deviceName,
      apiKey: apiKey.trim(),
      capabilities: updated,
    });
  };

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content}>
      <View style={styles.card}>
        <Text style={styles.sectionTitle}>Signaling Server & Identity</Text>
        <Text style={styles.label}>WebSocket Signaling URL (ws:// or wss://)</Text>
        <TextInput
          style={styles.input}
          value={wsUrl}
          onChangeText={setWsUrl}
          autoCapitalize="none"
          placeholder="wss://signal.example.com:8443"
          placeholderTextColor="#94a3b8"
        />

        <Text style={styles.label}>Friendly Device Name</Text>
        <TextInput style={styles.input} value={deviceName} onChangeText={setDeviceName} />

        <Text style={styles.label}>Signaling API Key (for /api/turn-credentials)</Text>
        <TextInput
          style={styles.input}
          value={apiKey}
          onChangeText={setApiKey}
          secureTextEntry
          autoCapitalize="none"
        />

        <TouchableOpacity style={styles.primaryBtn} onPress={handleSave}>
          <Text style={styles.btnText}>Save & Reconnect</Text>
        </TouchableOpacity>
      </View>

      <View style={styles.card}>
        <Text style={styles.sectionTitle}>Live Capability Switches</Text>
        <View style={styles.switchRow}>
          <Text style={styles.label}>allow_file_transfer</Text>
          <Switch
            value={caps.allow_file_transfer}
            onValueChange={() => toggleCap('allow_file_transfer')}
          />
        </View>
        <View style={styles.switchRow}>
          <Text style={styles.label}>allow_clipboard_sync</Text>
          <Switch
            value={caps.allow_clipboard_sync}
            onValueChange={() => toggleCap('allow_clipboard_sync')}
          />
        </View>
        <View style={styles.switchRow}>
          <Text style={styles.label}>allow_screen_view (PC-to-Phone view)</Text>
          <Switch
            value={caps.allow_screen_view}
            onValueChange={() => toggleCap('allow_screen_view')}
          />
        </View>
      </View>

      <View style={styles.card}>
        <Text style={styles.sectionTitle}>
          Mobile OS Permissions & Sandboxing ({Platform.OS.toUpperCase()})
        </Text>
        {Platform.OS === 'android' ? (
          <Text style={styles.subtle}>
            • Android permissions required: CAMERA (QR scan), INTERNET, ACCESS_NETWORK_STATE,
            and READ_MEDIA_* / storage picker for file transfers.{'\n'}
            • Note on PC-to-Phone: Android forbids arbitrary silent background touch injection
            without an explicit user-enabled AccessibilityService. Therefore, PC-to-Phone workflows
            focus on file pushing/pulling, clipboard sharing, URL opening, and companion triggers.
          </Text>
        ) : (
          <Text style={styles.subtle}>
            • iOS permissions required: NSCameraUsageDescription (QR scan) and
            NSLocalNetworkUsageDescription (LAN WebRTC ICE).{'\n'}
            • Note on PC-to-Phone: iOS sandboxing strictly prohibits external apps from injecting
            system-wide touch events or capturing other apps silently without ReplayKit Broadcast.
            PC-to-Phone workflows support file transfer, clipboard sync, deep-link opening, and
            companion notifications.
          </Text>
        )}
      </View>
    </ScrollView>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0f172a' },
  content: { padding: 12, gap: 12 },
  card: { backgroundColor: '#1e293b', borderRadius: 10, padding: 12, gap: 8 },
  sectionTitle: { color: '#f8fafc', fontSize: 15, fontWeight: '700' },
  label: { color: '#cbd5e1', fontSize: 13 },
  subtle: { color: '#94a3b8', fontSize: 12, lineHeight: 18 },
  input: {
    backgroundColor: '#0f172a',
    color: '#f8fafc',
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderWidth: 1,
    borderColor: '#334155',
  },
  switchRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  primaryBtn: {
    backgroundColor: '#0284c7',
    borderRadius: 8,
    paddingVertical: 10,
    alignItems: 'center',
    marginTop: 4,
  },
  btnText: { color: '#ffffff', fontWeight: '700', fontSize: 13 },
});
