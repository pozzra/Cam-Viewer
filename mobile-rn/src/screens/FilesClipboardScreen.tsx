import React, { useState } from 'react';
import {
  FlatList,
  Linking,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import DocumentPicker from 'react-native-document-picker';
import type { CompanionActionEvent, TransferProgress } from '../types/protocol';

interface FilesClipboardScreenProps {
  clipboardText: string;
  transfers: TransferProgress[];
  companionEvents: CompanionActionEvent[];
  onPushClipboard: (text: string) => void;
  onSendPickedFile: (uri: string, fileName: string) => Promise<void>;
  onCancelTransfer: (fileId: string) => void;
}

/**
 * File picker/receiver (32 KB chunked transfers with progress % & speed),
 * hash-deduplicated shared clipboard editor, and PC-to-Phone companion action log.
 */
export const FilesClipboardScreen: React.FC<FilesClipboardScreenProps> = ({
  clipboardText,
  transfers,
  companionEvents,
  onPushClipboard,
  onSendPickedFile,
  onCancelTransfer,
}) => {
  const [draftClip, setDraftClip] = useState(clipboardText);
  const [pickerError, setPickerError] = useState('');

  /**
   * Opens the native Android/iOS document picker and streams the selected file.
   */
  const handlePickAndSend = async () => {
    setPickerError('');
    try {
      const picked = await DocumentPicker.pickSingle({
        type: [DocumentPicker.types.allFiles],
        copyTo: 'cachesDirectory',
      });
      const uri = picked.fileCopyUri || picked.uri;
      await onSendPickedFile(uri, picked.name || 'shared-file.bin');
    } catch (err) {
      if (!DocumentPicker.isCancel(err)) {
        setPickerError(err instanceof Error ? err.message : 'File send failed');
      }
    }
  };

  return (
    <View style={styles.container}>
      {/* Shared Clipboard */}
      <View style={styles.card}>
        <Text style={styles.sectionTitle}>Shared Clipboard (SHA-256 Deduplicated)</Text>
        <Text style={styles.subtle}>Latest synced: {clipboardText || '(empty)'}</Text>
        <View style={styles.row}>
          <TextInput
            style={styles.input}
            value={draftClip}
            onChangeText={setDraftClip}
            placeholder="Paste or type text to sync to peer..."
            placeholderTextColor="#94a3b8"
          />
          <TouchableOpacity
            style={styles.primaryBtn}
            onPress={() => {
              onPushClipboard(draftClip);
            }}
          >
            <Text style={styles.btnText}>Push</Text>
          </TouchableOpacity>
        </View>
      </View>

      {/* Chunked File Transfer */}
      <View style={[styles.card, { flex: 1 }]}>
        <View style={styles.rowBetween}>
          <Text style={styles.sectionTitle}>32 KB Chunked File Transfers</Text>
          <TouchableOpacity style={styles.primaryBtn} onPress={handlePickAndSend}>
            <Text style={styles.btnText}>Pick & Send File</Text>
          </TouchableOpacity>
        </View>
        {pickerError ? <Text style={styles.errorText}>{pickerError}</Text> : null}

        <FlatList
          data={transfers}
          keyExtractor={(item) => item.fileId}
          ListEmptyComponent={
            <Text style={styles.subtle}>No active or recent file transfers.</Text>
          }
          renderItem={({ item }) => {
            const speedKb = (item.bytesPerSec / 1024).toFixed(1);
            return (
              <View style={styles.transferRow}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.itemTitle}>
                    [{item.direction.toUpperCase()}] {item.fileName}
                  </Text>
                  <Text style={styles.subtle}>
                    {item.status} • {item.percent.toFixed(0)}% • {speedKb} KB/s
                  </Text>
                  {item.detail ? <Text style={styles.subtle}>{item.detail}</Text> : null}
                </View>
                {item.status === 'in_progress' && (
                  <TouchableOpacity
                    style={styles.dangerBtn}
                    onPress={() => onCancelTransfer(item.fileId)}
                  >
                    <Text style={styles.btnText}>Cancel</Text>
                  </TouchableOpacity>
                )}
              </View>
            );
          }}
        />
      </View>

      {/* PC-to-Phone Companion Actions */}
      <View style={styles.card}>
        <Text style={styles.sectionTitle}>PC-to-Phone Companion Actions</Text>
        <Text style={styles.subtle}>
          Sandbox-safe actions pushed from desktop (open links, notifications, app triggers).
        </Text>
        {companionEvents.slice(0, 3).map((ev) => (
          <View key={ev.id} style={styles.companionRow}>
            <Text style={styles.itemTitle}>
              {ev.action}: {JSON.stringify(ev.data)}
            </Text>
            {ev.action === 'open-url' && typeof ev.data.url === 'string' && (
              <TouchableOpacity
                style={styles.primaryBtn}
                onPress={() => void Linking.openURL(String(ev.data.url))}
              >
                <Text style={styles.btnText}>Open</Text>
              </TouchableOpacity>
            )}
          </View>
        ))}
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0f172a', padding: 12, gap: 10 },
  card: { backgroundColor: '#1e293b', borderRadius: 10, padding: 12, gap: 8 },
  sectionTitle: { color: '#f8fafc', fontSize: 15, fontWeight: '700' },
  subtle: { color: '#94a3b8', fontSize: 12 },
  errorText: { color: '#f87171', fontSize: 12 },
  row: { flexDirection: 'row', gap: 8, alignItems: 'center' },
  rowBetween: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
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
  primaryBtn: { backgroundColor: '#0284c7', borderRadius: 8, paddingHorizontal: 12, paddingVertical: 8 },
  dangerBtn: { backgroundColor: '#dc2626', borderRadius: 8, paddingHorizontal: 10, paddingVertical: 6 },
  btnText: { color: '#ffffff', fontSize: 12, fontWeight: '600' },
  transferRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderBottomColor: '#334155',
    gap: 8,
  },
  companionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 6,
  },
  itemTitle: { color: '#e2e8f0', fontSize: 13, fontWeight: '600' },
});
