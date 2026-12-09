import RNFS from 'react-native-fs';
import type { TransferProgress } from '../types/protocol';
import { createUuidV4, IncrementalSha256, sha256Bytes } from './cryptoUtils';
import {
  BINARY_HEADER_BYTES,
  CHUNK_SIZE_BYTES,
  HIGH_WATER_MARK_BYTES,
  LOW_WATER_MARK_BYTES,
  packBinaryChunkFrame,
  sanitizeFileName,
  unpackBinaryChunkFrame,
} from './fileFraming';

export {
  BINARY_HEADER_BYTES,
  CHUNK_SIZE_BYTES,
  HIGH_WATER_MARK_BYTES,
  LOW_WATER_MARK_BYTES,
  packBinaryChunkFrame,
  sanitizeFileName,
  unpackBinaryChunkFrame,
};

export interface DataChannelLike {
  readyState: string;
  bufferedAmount: number;
  bufferedAmountLowThreshold?: number;
  send: (data: ArrayBuffer | Uint8Array | string) => void;
}

interface InboundFileState {
  fileId: string;
  fileName: string;
  destPath: string;
  tempPath: string;
  fileSize: number;
  expectedSha256: string;
  receivedBytes: number;
  startedAt: number;
  hasher: IncrementalSha256;
  chunksBase64Queue: Promise<void>;
}

/**
 * Encodes a `Uint8Array` chunk to base64 for RNFS streaming disk writes.
 */
function uint8ToBase64(bytes: Uint8Array): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let output = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const triplet = (b0 << 16) | (b1 << 8) | b2;
    output += chars[(triplet >> 18) & 0x3f];
    output += chars[(triplet >> 12) & 0x3f];
    output += i + 1 < bytes.length ? chars[(triplet >> 6) & 0x3f] : '=';
    output += i + 2 < bytes.length ? chars[triplet & 0x3f] : '=';
  }
  return output;
}

/**
 * Decodes a base64 string returned by RNFS into raw `Uint8Array` bytes.
 */
function base64ToUint8(b64: string): Uint8Array {
  const clean = b64.replace(/[^A-Za-z0-9+/=]/g, '');
  const pad = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  const byteLen = (clean.length * 3) / 4 - pad;
  const out = new Uint8Array(byteLen);
  const lookup = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

  let p = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = lookup.indexOf(clean[i]);
    const c1 = lookup.indexOf(clean[i + 1]);
    const c2 = clean[i + 2] === '=' ? 0 : lookup.indexOf(clean[i + 2]);
    const c3 = clean[i + 3] === '=' ? 0 : lookup.indexOf(clean[i + 3]);
    const triplet = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (p < byteLen) out[p++] = (triplet >> 16) & 0xff;
    if (p < byteLen) out[p++] = (triplet >> 8) & 0xff;
    if (p < byteLen) out[p++] = triplet & 0xff;
  }
  return out;
}

/**
 * Manages 32 KB chunked file sending/receiving over WebRTC `file-transfer` with
 * SHA-256 checksum verification, backpressure pausing, progress metrics, and cancellation.
 */
export class MobileFileTransferService {
  private readonly inbound = new Map<string, InboundFileState>();
  private readonly cancelledIds = new Set<string>();
  private readonly ackResolvers = new Map<string, (ack: Record<string, unknown>) => void>();
  private bufferDrainResolvers: Array<() => void> = [];

  constructor(
    private readonly sendControl: (msg: Record<string, unknown>) => void,
    private readonly onProgress: (progress: TransferProgress) => void
  ) {}

  /**
   * Resumes any outbound sender waiting on `bufferedamountlow`.
   */
  public notifyBufferedAmountLow(): void {
    const waiters = this.bufferDrainResolvers;
    this.bufferDrainResolvers = [];
    for (const resolve of waiters) {
      resolve();
    }
  }

  /**
   * Cancels an active send or receive transfer and notifies the remote peer.
   */
  public cancelTransfer(fileId: string): void {
    this.cancelledIds.add(fileId);
    const activeInbound = this.inbound.get(fileId);
    if (activeInbound) {
      this.inbound.delete(fileId);
      void RNFS.unlink(activeInbound.tempPath).catch(() => {});
      this.onProgress({
        fileId,
        fileName: activeInbound.fileName,
        direction: 'receive',
        bytesTransferred: activeInbound.receivedBytes,
        totalBytes: activeInbound.fileSize,
        percent: 0,
        bytesPerSec: 0,
        status: 'cancelled',
      });
    }
    this.sendControl({ type: 'file-cancel', fileId });
  }

  /**
   * Streams a local mobile file (by URI/path) in 32 KB chunks with backpressure control.
   */
  public async sendFileFromUri(
    fileUri: string,
    fileName: string,
    dataChannel: DataChannelLike
  ): Promise<string> {
    const normalizedPath = fileUri.replace(/^file:\/\//, '');
    const stat = await RNFS.stat(normalizedPath);
    const fileSize = Number(stat.size);
    const b64All = await RNFS.readFile(normalizedPath, 'base64');
    const allBytes = base64ToUint8(b64All);
    return this.sendBytes(fileName, allBytes, dataChannel, fileSize);
  }

  /**
   * Streams an in-memory byte buffer in 32 KB chunks with SHA-256 verification and backpressure.
   */
  public async sendBytes(
    fileName: string,
    bytes: Uint8Array,
    dataChannel: DataChannelLike,
    declaredSize: number = bytes.length
  ): Promise<string> {
    const safeName = sanitizeFileName(fileName);
    const fileId = createUuidV4();
    const sha256 = sha256Bytes(bytes);
    const totalChunks = bytes.length > 0 ? Math.ceil(bytes.length / CHUNK_SIZE_BYTES) : 0;

    if (typeof dataChannel.bufferedAmountLowThreshold === 'number' || 'bufferedAmountLowThreshold' in dataChannel) {
      dataChannel.bufferedAmountLowThreshold = LOW_WATER_MARK_BYTES;
    }

    const ackPromise = new Promise<Record<string, unknown>>((resolve) => {
      this.ackResolvers.set(fileId, resolve);
    });

    this.sendControl({
      type: 'file-manifest',
      fileId,
      fileName: safeName,
      fileSize: declaredSize,
      totalChunks,
      sha256,
    });

    const startedAt = Date.now();
    let offset = 0;
    let chunkIndex = 0;

    while (offset < bytes.length) {
      if (this.cancelledIds.has(fileId)) {
        this.onProgress({
          fileId,
          fileName: safeName,
          direction: 'send',
          bytesTransferred: offset,
          totalBytes: bytes.length,
          percent: 0,
          bytesPerSec: 0,
          status: 'cancelled',
        });
        return fileId;
      }

      if (dataChannel.bufferedAmount > HIGH_WATER_MARK_BYTES) {
        await this.waitForLowBuffer(dataChannel);
      }

      const end = Math.min(offset + CHUNK_SIZE_BYTES, bytes.length);
      const slice = bytes.subarray(offset, end);
      const frame = packBinaryChunkFrame(fileId, chunkIndex, slice);
      dataChannel.send(frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength));

      offset = end;
      chunkIndex += 1;

      const elapsedSec = Math.max((Date.now() - startedAt) / 1000, 0.001);
      this.onProgress({
        fileId,
        fileName: safeName,
        direction: 'send',
        bytesTransferred: offset,
        totalBytes: bytes.length,
        percent: bytes.length > 0 ? (offset / bytes.length) * 100 : 100,
        bytesPerSec: offset / elapsedSec,
        status: 'in_progress',
      });
    }

    this.sendControl({ type: 'file-complete', fileId, sha256 });
    const ack = await ackPromise;
    if (!ack.ok) {
      throw new Error(String(ack.error || 'Peer rejected file checksum'));
    }

    const totalSec = Math.max((Date.now() - startedAt) / 1000, 0.001);
    this.onProgress({
      fileId,
      fileName: safeName,
      direction: 'send',
      bytesTransferred: bytes.length,
      totalBytes: bytes.length,
      percent: 100,
      bytesPerSec: bytes.length / totalSec,
      status: 'completed',
    });

    return fileId;
  }

  /**
   * Handles incoming JSON file control messages (`file-manifest`, `file-complete`, `file-ack`, `file-cancel`).
   */
  public async handleControlMessage(msg: Record<string, unknown>): Promise<void> {
    const type = String(msg.type || '');
    const fileId = String(msg.fileId || '');

    if (type === 'file-manifest') {
      let safeName: string;
      try {
        safeName = sanitizeFileName(String(msg.fileName || ''));
      } catch (err) {
        this.sendControl({
          type: 'file-ack',
          fileId,
          ok: false,
          error: err instanceof Error ? err.message : 'Unsafe filename',
        });
        return;
      }

      const rootDir = `${RNFS.DocumentDirectoryPath}/RemoteD2D`;
      await RNFS.mkdir(rootDir);
      const destPath = `${rootDir}/${safeName}`;
      const tempPath = `${rootDir}/.${safeName}.${fileId.slice(0, 8)}.part`;
      await RNFS.writeFile(tempPath, '', 'base64');

      this.inbound.set(fileId, {
        fileId,
        fileName: safeName,
        destPath,
        tempPath,
        fileSize: Number(msg.fileSize || 0),
        expectedSha256: String(msg.sha256 || '').toLowerCase(),
        receivedBytes: 0,
        startedAt: Date.now(),
        hasher: new IncrementalSha256(),
        chunksBase64Queue: Promise.resolve(),
      });
      return;
    }

    if (type === 'file-cancel') {
      const entry = this.inbound.get(fileId);
      if (entry) {
        this.inbound.delete(fileId);
        await RNFS.unlink(entry.tempPath).catch(() => {});
      }
      return;
    }

    if (type === 'file-complete') {
      const entry = this.inbound.get(fileId);
      if (!entry) {
        return;
      }
      this.inbound.delete(fileId);
      await entry.chunksBase64Queue;

      const actualSha256 = entry.hasher.digestHex().toLowerCase();
      if (actualSha256 !== entry.expectedSha256) {
        await RNFS.unlink(entry.tempPath).catch(() => {});
        const err = `SHA-256 mismatch (expected ${entry.expectedSha256.slice(0, 12)}, got ${actualSha256.slice(0, 12)})`;
        this.sendControl({ type: 'file-ack', fileId, ok: false, error: err });
        this.onProgress({
          fileId,
          fileName: entry.fileName,
          direction: 'receive',
          bytesTransferred: entry.receivedBytes,
          totalBytes: entry.fileSize,
          percent: 0,
          bytesPerSec: 0,
          status: 'error',
          detail: err,
        });
        return;
      }

      await RNFS.moveFile(entry.tempPath, entry.destPath);
      const elapsed = Math.max((Date.now() - entry.startedAt) / 1000, 0.001);
      this.sendControl({ type: 'file-ack', fileId, ok: true, savedPath: entry.destPath });
      this.onProgress({
        fileId,
        fileName: entry.fileName,
        direction: 'receive',
        bytesTransferred: entry.receivedBytes,
        totalBytes: entry.fileSize,
        percent: 100,
        bytesPerSec: entry.receivedBytes / elapsed,
        status: 'completed',
        detail: entry.destPath,
      });
      return;
    }

    if (type === 'file-ack') {
      const resolver = this.ackResolvers.get(fileId);
      if (resolver) {
        this.ackResolvers.delete(fileId);
        resolver(msg);
      }
    }
  }

  /**
   * Appends a received 32 KB binary chunk to the temp file and updates SHA-256 progress.
   */
  public handleBinaryChunk(rawBuffer: ArrayBuffer | Uint8Array): void {
    const bytes = rawBuffer instanceof Uint8Array ? rawBuffer : new Uint8Array(rawBuffer);
    const { fileId, payload } = unpackBinaryChunkFrame(bytes);
    if (this.cancelledIds.has(fileId)) {
      return;
    }
    const entry = this.inbound.get(fileId);
    if (!entry) {
      return;
    }

    entry.hasher.update(payload);
    entry.receivedBytes += payload.length;
    const chunkB64 = uint8ToBase64(payload);
    entry.chunksBase64Queue = entry.chunksBase64Queue.then(() =>
      RNFS.appendFile(entry.tempPath, chunkB64, 'base64')
    );

    const elapsed = Math.max((Date.now() - entry.startedAt) / 1000, 0.001);
    this.onProgress({
      fileId,
      fileName: entry.fileName,
      direction: 'receive',
      bytesTransferred: entry.receivedBytes,
      totalBytes: entry.fileSize,
      percent: entry.fileSize > 0 ? Math.min((entry.receivedBytes / entry.fileSize) * 100, 100) : 100,
      bytesPerSec: entry.receivedBytes / elapsed,
      status: 'in_progress',
    });
  }

  /**
   * Pauses outbound sending until `bufferedamountlow` fires or buffer drains below watermark.
   */
  private waitForLowBuffer(dataChannel: DataChannelLike): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (dataChannel.bufferedAmount <= HIGH_WATER_MARK_BYTES) {
          resolve();
        } else {
          void this.waitForLowBuffer(dataChannel).then(resolve);
        }
      }, 150);

      this.bufferDrainResolvers.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}
