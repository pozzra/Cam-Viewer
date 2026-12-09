/**
 * Pure coordinate normalization and gesture helper functions shared by the
 * RemoteControlScreen trackpad and unit tests.
 */

export interface NormalizedPoint {
  x: number;
  y: number;
}

/**
 * Clamps a numeric value into `[0.0, 1.0]`.
 */
export function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.min(1, Math.max(0, value));
}

/**
 * Converts local touch coordinates inside a video/trackpad container of size
 * `(width, height)` into normalized `[0.0, 1.0]` screen coordinates.
 */
export function normalizeTouchPoint(
  locationX: number,
  locationY: number,
  width: number,
  height: number
): NormalizedPoint {
  const safeW = Math.max(width, 1);
  const safeH = Math.max(height, 1);
  return {
    x: clamp01(locationX / safeW),
    y: clamp01(locationY / safeH),
  };
}

/**
 * Parses a scanned QR pairing payload JSON string (or raw 6-digit code).
 */
export function parseQrPairingPayload(rawText: string): {
  pairingCode: string;
  hostDeviceId?: string;
  hostDeviceName?: string;
} | null {
  const trimmed = rawText.trim();
  if (/^\d{6}$/.test(trimmed)) {
    return { pairingCode: trimmed };
  }
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (parsed.type === 'remote-d2d-pair' && typeof parsed.code === 'string' && /^\d{6}$/.test(parsed.code)) {
      return {
        pairingCode: parsed.code,
        hostDeviceId: typeof parsed.hostDeviceId === 'string' ? parsed.hostDeviceId : undefined,
        hostDeviceName: typeof parsed.hostDeviceName === 'string' ? parsed.hostDeviceName : undefined,
      };
    }
  } catch {
    // Not JSON.
  }
  return null;
}
