import type { ApnsEnvironment, Category, Platform } from "./types";

export interface DeviceRecord {
  deviceId: string;
  platform: Platform;
  token: string;
  appId: string;
  apnsEnvironment: ApnsEnvironment | null;
  sendKeyHash: string;
  manageKeyHash: string;
  mutedCategories: Category[];
  createdAt: Date;
  updatedAt: Date;
}

export interface PushRelayStore {
  create(record: DeviceRecord): Promise<void>;
  get(deviceId: string): Promise<DeviceRecord | undefined>;
  updateToken(deviceId: string, token: string, apnsEnvironment?: ApnsEnvironment): Promise<void>;
  setMutedCategories(deviceId: string, muted: Category[]): Promise<void>;
  delete(deviceId: string): Promise<void>;
  deleteIfToken(deviceId: string, token: string): Promise<boolean>;
}

export function createMemoryStore(options: { now?: () => number } = {}): PushRelayStore {
  const now = options.now ?? Date.now;
  const records = new Map<string, DeviceRecord>();
  return {
    async create(record) {
      if (records.has(record.deviceId)) throw new Error("device already exists");
      records.set(record.deviceId, { ...record });
    },
    async get(deviceId) {
      const record = records.get(deviceId);
      return record && { ...record, mutedCategories: [...record.mutedCategories] };
    },
    async updateToken(deviceId, token, apnsEnvironment) {
      const record = records.get(deviceId);
      if (!record) return;
      record.token = token;
      if (apnsEnvironment) record.apnsEnvironment = apnsEnvironment;
      record.updatedAt = new Date(now());
    },
    async setMutedCategories(deviceId, muted) {
      const record = records.get(deviceId);
      if (!record) return;
      record.mutedCategories = [...muted];
      record.updatedAt = new Date(now());
    },
    async delete(deviceId) {
      records.delete(deviceId);
    },
    async deleteIfToken(deviceId, token) {
      if (records.get(deviceId)?.token !== token) return false;
      return records.delete(deviceId);
    },
  };
}

export type RateLimitResult = { allowed: true } | { allowed: false; retryAfterSeconds: number };

export interface RateLimiter {
  hit(key: string, limit: number, windowMs: number): Promise<RateLimitResult>;
}

export function createMemoryRateLimiter(options: { now?: () => number } = {}): RateLimiter {
  const now = options.now ?? Date.now;
  const windows = new Map<string, { resetAt: number; count: number }>();
  return {
    async hit(key, limit, windowMs) {
      const t = now();
      if (windows.size > 10_000) {
        for (const [k, w] of windows) if (w.resetAt <= t) windows.delete(k);
      }
      let window = windows.get(key);
      if (!window || window.resetAt <= t) {
        window = { resetAt: t + windowMs, count: 0 };
        windows.set(key, window);
      }
      if (window.count >= limit) {
        return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((window.resetAt - t) / 1000)) };
      }
      window.count++;
      return { allowed: true };
    },
  };
}
