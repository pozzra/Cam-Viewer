import { createUuidV4, encodeUtf8 } from './cryptoUtils';

export const CHUNK_SIZE_BYTES = 32 * 1024; // 32 KB binary chunks
export const HIGH_WATER_MARK_BYTES = 1 * 1024 * 1024; // Pause when bufferedAmount > 1 MB
export const LOW_WATER_MARK_BYTES = 256 * 1024; // Resume threshold (256 KB)
export const BINARY_HEADER_BYTES = 40; // 36-byte ASCII UUID + 4-byte uint32 BE chunkIndex

/**
 * Validates an incoming untrusted filename to prevent `../` path traversal
 * and illegal filesystem characters before writing into the app sandbox.
 */
export function sanitizeFileName(rawName: string): string {
  if (!rawName || rawName.includes('\0')) {
    throw new Error('Invalid empty or null-byte filename');
  }
  if (rawName.includes('..') || rawName.includes('/') || rawName.includes('\\')) {
    throw new Error(`Rejected unsafe filename with path traversal or separator: ${rawName}`);
  }
  const cleaned = rawName.replace(/[<>:"|?*]/g, '_').replace(/^\.+/, '').trim();
  if (!cleaned) {
    throw new Error('Filename is empty after sanitization');
  }
  return cleaned;
}

/**
 * Packs a binary file chunk frame compatible with the Python agent's `!36sI` struct:
 * 36-byte ASCII space-padded `fileId` + 4-byte big-endian uint32 `chunkIndex` + payload.
 */
export function packBinaryChunkFrame(
  fileId: string,
  chunkIndex: number,
  payload: Uint8Array
): Uint8Array {
  const frame = new Uint8Array(BINARY_HEADER_BYTES + payload.length);
  const idBytes = encodeUtf8(fileId.slice(0, 36).padEnd(36, ' '));
  frame.set(idBytes.subarray(0, 36), 0);

  const view = new DataView(frame.buffer, frame.byteOffset, BINARY_HEADER_BYTES);
  view.setUint32(36, chunkIndex >>> 0, false);
  frame.set(payload, BINARY_HEADER_BYTES);
  return frame;
}

/**
 * Unpacks a 40-byte header + binary chunk payload received over `file-transfer`.
 */
export function unpackBinaryChunkFrame(frame: Uint8Array): {
  fileId: string;
  chunkIndex: number;
  payload: Uint8Array;
} {
  if (frame.length < BINARY_HEADER_BYTES) {
    throw new Error('Truncated binary file chunk frame');
  }
  let rawId = '';
  for (let i = 0; i < 36; i++) {
    rawId += String.fromCharCode(frame[i]);
  }
  const view = new DataView(frame.buffer, frame.byteOffset, BINARY_HEADER_BYTES);
  const chunkIndex = view.getUint32(36, false);
  return {
    fileId: rawId.trim(),
    chunkIndex,
    payload: frame.subarray(BINARY_HEADER_BYTES),
  };
}

export { createUuidV4 };
