"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.PairingStore = void 0;
const node_crypto_1 = __importDefault(require("node:crypto"));
/**
 * In-memory manager for 6-digit one-time pairing codes and QR payloads.
 * Codes automatically expire after the configured TTL and are invalidated
 * immediately once redeemed to prevent replay attacks.
 */
class PairingStore {
    codes = new Map();
    ttlMs;
    /**
     * @param ttlSeconds Time-to-live for each generated 6-digit pairing code.
     */
    constructor(ttlSeconds) {
        this.ttlMs = ttlSeconds * 1000;
    }
    /**
     * Issues a cryptographically random 6-digit pairing code for a host device,
     * replacing any previously active code issued by the same device.
     *
     * @param hostDeviceId Host device persistent ID.
     * @param hostDeviceName Host friendly name.
     * @param hostPlatform Host OS tag.
     * @param nowMs Current epoch time in ms (injectable for testing).
     */
    createCode(hostDeviceId, hostDeviceName, hostPlatform, nowMs = Date.now()) {
        this.pruneExpired(nowMs);
        // Ensure at most one active code per host device to avoid stale dangling codes.
        for (const [existingCode, record] of this.codes.entries()) {
            if (record.hostDeviceId === hostDeviceId) {
                this.codes.delete(existingCode);
            }
        }
        let code = '';
        for (let attempt = 0; attempt < 20; attempt++) {
            const candidate = node_crypto_1.default.randomInt(100000, 1000000).toString();
            if (!this.codes.has(candidate)) {
                code = candidate;
                break;
            }
        }
        if (!code) {
            throw new Error('Unable to allocate unique 6-digit pairing code');
        }
        const record = {
            code,
            hostDeviceId,
            hostDeviceName,
            hostPlatform,
            createdAt: nowMs,
            expiresAt: nowMs + this.ttlMs,
        };
        this.codes.set(code, record);
        return record;
    }
    /**
     * Redeems and consumes a 6-digit pairing code if valid and unexpired.
     * One-time consumption guarantees a code cannot be reused after pairing starts.
     *
     * @param code 6-digit numeric string supplied by the joining peer.
     * @param nowMs Current epoch time in ms (injectable for testing).
     */
    redeemCode(code, nowMs = Date.now()) {
        this.pruneExpired(nowMs);
        const normalized = code.trim();
        const record = this.codes.get(normalized);
        if (!record) {
            return null;
        }
        if (record.expiresAt <= nowMs) {
            this.codes.delete(normalized);
            return null;
        }
        // Consume immediately (one-time use).
        this.codes.delete(normalized);
        return record;
    }
    /**
     * Revokes any active pairing codes owned by a disconnecting device.
     *
     * @param hostDeviceId Disconnected device ID.
     */
    revokeForDevice(hostDeviceId) {
        for (const [code, record] of this.codes.entries()) {
            if (record.hostDeviceId === hostDeviceId) {
                this.codes.delete(code);
            }
        }
    }
    /**
     * Removes all expired pairing codes from memory.
     *
     * @param nowMs Current epoch time in ms.
     */
    pruneExpired(nowMs = Date.now()) {
        let removed = 0;
        for (const [code, record] of this.codes.entries()) {
            if (record.expiresAt <= nowMs) {
                this.codes.delete(code);
                removed++;
            }
        }
        return removed;
    }
}
exports.PairingStore = PairingStore;
//# sourceMappingURL=pairingStore.js.map