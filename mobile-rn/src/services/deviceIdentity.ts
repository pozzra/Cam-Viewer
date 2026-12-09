import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';
import type { DeviceCapabilities, DeviceIdentity } from '../types/protocol';
import { createUuidV4 } from './cryptoUtils';

const STORAGE_KEY = 'remote_d2d.device_identity.v1';

const DEFAULT_CAPABILITIES: DeviceCapabilities = {
  allow_screen_view: false, // Mobile OS sandboxing restricts background unrestricted screen capture
  allow_remote_input: false, // Mobile OS sandboxing forbids arbitrary cross-app touch injection
  allow_file_transfer: true,
  allow_clipboard_sync: true,
};

/**
 * Loads the persisted mobile device identity (`deviceId`, friendly name, `platform`,
 * signaling URL, and capability switches) from AsyncStorage, generating one on first run.
 */
export async function loadOrCreateDeviceIdentity(): Promise<DeviceIdentity> {
  const platformTag: 'android' | 'ios' = Platform.OS === 'ios' ? 'ios' : 'android';

  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<DeviceIdentity>;
      if (parsed.deviceId) {
        return {
          deviceId: parsed.deviceId,
          deviceName: parsed.deviceName || (platformTag === 'ios' ? 'iPhone' : 'Android Phone'),
          platform: platformTag,
          signalingWsUrl: parsed.signalingWsUrl || 'ws://10.0.2.2:8443',
          apiKey: parsed.apiKey || '',
          capabilities: {
            ...DEFAULT_CAPABILITIES,
            ...(parsed.capabilities || {}),
          },
        };
      }
    }
  } catch {
    // Fall through to creating a fresh identity if storage read fails.
  }

  const created: DeviceIdentity = {
    deviceId: `${platformTag}-${createUuidV4().slice(0, 12)}`,
    deviceName: platformTag === 'ios' ? 'iPhone Mobile' : 'Android Mobile',
    platform: platformTag,
    // 10.0.2.2 maps to host loopback in the Android emulator; change to LAN/domain in Settings.
    signalingWsUrl: platformTag === 'android' ? 'ws://10.0.2.2:8443' : 'ws://127.0.0.1:8443',
    apiKey: '',
    capabilities: { ...DEFAULT_CAPABILITIES },
  };

  await saveDeviceIdentity(created);
  return created;
}

/**
 * Persists updated device identity and settings to AsyncStorage.
 */
export async function saveDeviceIdentity(identity: DeviceIdentity): Promise<void> {
  await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(identity));
}

/**
 * Converts a WebSocket signaling URL (`ws://` or `wss://`) into its HTTP(S) origin
 * for calling REST endpoints such as `/api/turn-credentials`.
 */
export function deriveHttpBaseUrl(wsUrl: string): string {
  const trimmed = wsUrl.trim().replace(/\/+$/, '');
  if (trimmed.startsWith('wss://')) {
    return 'https://' + trimmed.slice('wss://'.length);
  }
  if (trimmed.startsWith('ws://')) {
    return 'http://' + trimmed.slice('ws://'.length);
  }
  return trimmed;
}
