import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test } from 'node:test';
import { encodeUtf8, IncrementalSha256, sha256Text } from '../src/services/cryptoUtils';
import {
  BINARY_HEADER_BYTES,
  packBinaryChunkFrame,
  sanitizeFileName,
  unpackBinaryChunkFrame,
} from '../src/services/fileFraming';
import { normalizeTouchPoint, parseQrPairingPayload } from '../src/webrtc/inputHelpers';

test('pure-TS SHA-256 matches Node crypto across multi-block inputs', () => {
  const sample = 'Remote D2D SHA-256 verification payload '.repeat(25);
  const expected = crypto.createHash('sha256').update(sample, 'utf8').digest('hex');

  assert.equal(sha256Text(sample), expected);

  const bytes = encodeUtf8(sample);
  const inc = new IncrementalSha256();
  inc.update(bytes.subarray(0, 17));
  inc.update(bytes.subarray(17, 130));
  inc.update(bytes.subarray(130));
  assert.equal(inc.digestHex(), expected);
});

test('binary chunk frame roundtrip matches Python !36sI layout', () => {
  const fileId = '11111111-2222-3333-4444-555555555555';
  const payload = new Uint8Array([10, 20, 30, 40, 50]);
  const frame = packBinaryChunkFrame(fileId, 7, payload);

  assert.equal(frame.length, BINARY_HEADER_BYTES + 5);
  const unpacked = unpackBinaryChunkFrame(frame);
  assert.equal(unpacked.fileId, fileId);
  assert.equal(unpacked.chunkIndex, 7);
  assert.deepEqual(Array.from(unpacked.payload), [10, 20, 30, 40, 50]);
});

test('sanitizeFileName rejects path traversal attempts', () => {
  assert.throws(() => sanitizeFileName('../evil.sh'));
  assert.throws(() => sanitizeFileName('folder/file.txt'));
  assert.throws(() => sanitizeFileName('..\\secret.txt'));
  assert.equal(sanitizeFileName('photo.png'), 'photo.png');
});

test('normalizeTouchPoint clamps coordinates into [0, 1] and parseQrPairingPayload validates JSON', () => {
  assert.deepEqual(normalizeTouchPoint(-20, 1500, 1000, 1000), { x: 0, y: 1 });
  assert.deepEqual(normalizeTouchPoint(250, 500, 1000, 1000), { x: 0.25, y: 0.5 });

  assert.deepEqual(parseQrPairingPayload('482910'), { pairingCode: '482910' });
  const parsed = parseQrPairingPayload(
    JSON.stringify({
      type: 'remote-d2d-pair',
      code: '901234',
      hostDeviceId: 'win-123',
      hostDeviceName: 'Workstation',
    })
  );
  assert.deepEqual(parsed, {
    pairingCode: '901234',
    hostDeviceId: 'win-123',
    hostDeviceName: 'Workstation',
  });
  assert.equal(parseQrPairingPayload('invalid'), null);
});
