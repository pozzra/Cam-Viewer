import Clipboard from '@react-native-clipboard/clipboard';
import { sha256Text } from './cryptoUtils';

/**
 * Shared text clipboard synchronizer using SHA-256 content-hash deduplication
 * to prevent infinite echo loops between mobile and desktop peers.
 */
export class MobileClipboardSync {
  private lastSyncedHash = '';
  private pollTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly sendClipboard: (text: string, sha256: string) => void,
    private readonly isEnabled: () => boolean,
    private readonly onLocalOrRemoteChange?: (text: string, source: 'local' | 'remote') => void
  ) {}

  /**
   * Starts periodic clipboard polling while a WebRTC session is active.
   */
  public start(pollMs: number = 1200): void {
    if (this.pollTimer) {
      return;
    }
    this.pollTimer = setInterval(() => {
      void this.pollOnce();
    }, pollMs);
  }

  /**
   * Stops clipboard polling cleanly when the session ends.
   */
  public stop(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /**
   * Reads the mobile clipboard and pushes changes only when the SHA-256 hash changed.
   */
  public async pollOnce(): Promise<void> {
    if (!this.isEnabled()) {
      return;
    }
    try {
      const current = await Clipboard.getString();
      if (!current) {
        return;
      }
      const digest = sha256Text(current);
      if (digest !== this.lastSyncedHash) {
        this.lastSyncedHash = digest;
        this.sendClipboard(current, digest);
        this.onLocalOrRemoteChange?.(current, 'local');
      }
    } catch {
      // Clipboard access can be restricted by iOS 16+ paste banners if app is backgrounded.
    }
  }

  /**
   * Applies incoming clipboard text from the remote peer if its hash is unseen.
   */
  public applyRemoteClipboard(text: string, remoteHash?: string): boolean {
    if (!this.isEnabled()) {
      return false;
    }
    const digest = remoteHash || sha256Text(text);
    if (digest === this.lastSyncedHash) {
      return false;
    }
    this.lastSyncedHash = digest;
    Clipboard.setString(text);
    this.onLocalOrRemoteChange?.(text, 'remote');
    return true;
  }

  /**
   * Manually pushes user-entered text to both the local clipboard and remote peer.
   */
  public pushText(text: string): void {
    if (!this.isEnabled() || !text) {
      return;
    }
    const digest = sha256Text(text);
    this.lastSyncedHash = digest;
    Clipboard.setString(text);
    this.sendClipboard(text, digest);
    this.onLocalOrRemoteChange?.(text, 'local');
  }
}
