/**
 * Pure-TypeScript SHA-256 and UTF-8 helpers that work deterministically across
 * React Native Hermes/JSC and Node.js without native crypto polyfills.
 */

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/**
 * Incremental SHA-256 hasher supporting streaming binary chunks without loading
 * entire multi-megabyte files into memory at once.
 */
export class IncrementalSha256 {
  private readonly state = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  private readonly buffer = new Uint8Array(64);
  private bufferLen = 0;
  private totalBytes = 0;

  /**
   * Feeds a binary byte slice into the SHA-256 compression pipeline.
   */
  public update(chunk: Uint8Array): this {
    let offset = 0;
    this.totalBytes += chunk.length;

    while (offset < chunk.length) {
      const space = 64 - this.bufferLen;
      const toCopy = Math.min(space, chunk.length - offset);
      this.buffer.set(chunk.subarray(offset, offset + toCopy), this.bufferLen);
      this.bufferLen += toCopy;
      offset += toCopy;

      if (this.bufferLen === 64) {
        this.compress(this.buffer);
        this.bufferLen = 0;
      }
    }
    return this;
  }

  /**
   * Finalizes padding and returns the lowercase 64-character hex digest.
   */
  public digestHex(): string {
    const bitLen = this.totalBytes * 8;
    const padLen = this.bufferLen < 56 ? 56 - this.bufferLen : 120 - this.bufferLen;
    const padding = new Uint8Array(padLen + 8);
    padding[0] = 0x80;

    // Encode 64-bit big-endian bit length.
    const high = Math.floor(bitLen / 0x100000000);
    const low = bitLen >>> 0;
    const view = new DataView(padding.buffer);
    view.setUint32(padLen, high, false);
    view.setUint32(padLen + 4, low, false);

    this.update(padding);

    let hex = '';
    for (let i = 0; i < this.state.length; i++) {
      hex += this.state[i].toString(16).padStart(8, '0');
    }
    return hex;
  }

  /**
   * Executes one 64-round SHA-256 block compression on a 64-byte block.
   */
  private compress(block: Uint8Array): void {
    const w = new Uint32Array(64);
    const view = new DataView(block.buffer, block.byteOffset, 64);
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let [a, b, c, d, e, f, g, h] = this.state;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    this.state[0] = (this.state[0] + a) >>> 0;
    this.state[1] = (this.state[1] + b) >>> 0;
    this.state[2] = (this.state[2] + c) >>> 0;
    this.state[3] = (this.state[3] + d) >>> 0;
    this.state[4] = (this.state[4] + e) >>> 0;
    this.state[5] = (this.state[5] + f) >>> 0;
    this.state[6] = (this.state[6] + g) >>> 0;
    this.state[7] = (this.state[7] + h) >>> 0;
  }
}

/**
 * Right-rotates a 32-bit unsigned integer by `bits`.
 */
function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

/**
 * Encodes a JavaScript string to UTF-8 bytes safely on Hermes/JSC/Node.
 */
export function encodeUtf8(text: string): Uint8Array {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text);
  }
  const encoded = unescape(encodeURIComponent(text));
  const bytes = new Uint8Array(encoded.length);
  for (let i = 0; i < encoded.length; i++) {
    bytes[i] = encoded.charCodeAt(i);
  }
  return bytes;
}

/**
 * Computes a lowercase hex SHA-256 hash of a UTF-8 string (for clipboard dedup).
 */
export function sha256Text(text: string): string {
  return new IncrementalSha256().update(encodeUtf8(text)).digestHex();
}

/**
 * Computes a lowercase hex SHA-256 hash of a binary buffer.
 */
export function sha256Bytes(bytes: Uint8Array): string {
  return new IncrementalSha256().update(bytes).digestHex();
}

/**
 * Generates an RFC 4122-like UUID v4 identifier without external dependencies.
 */
export function createUuidV4(): string {
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
