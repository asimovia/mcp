import type { KVNamespace } from "@cloudflare/workers-types";

export interface NonceRecord {
  amount: string;
  currency: string;
  recipient: string;
  expiresAt: number;
  consumed: boolean;
}

export interface NonceLedger {
  put(nonce: string, rec: NonceRecord): Promise<void>;
  get(nonce: string): Promise<NonceRecord | null>;
  markConsumed(nonce: string): Promise<void>;
  backend: "kv" | "memory";
}

class KVLedger implements NonceLedger {
  readonly backend = "kv" as const;
  constructor(private kv: KVNamespace) {}

  async put(nonce: string, rec: NonceRecord): Promise<void> {
    const ttl = Math.max(60, Math.ceil((rec.expiresAt - Date.now()) / 1000));
    await this.kv.put(nonce, JSON.stringify(rec), { expirationTtl: ttl });
  }
  async get(nonce: string): Promise<NonceRecord | null> {
    const raw = await this.kv.get(nonce);
    return raw ? (JSON.parse(raw) as NonceRecord) : null;
  }
  async markConsumed(nonce: string): Promise<void> {
    const cur = await this.get(nonce);
    if (!cur) return;
    await this.put(nonce, { ...cur, consumed: true });
  }
}

class MemoryLedger implements NonceLedger {
  readonly backend = "memory" as const;
  private store = new Map<string, NonceRecord>();

  async put(nonce: string, rec: NonceRecord): Promise<void> {
    this.store.set(nonce, rec);
  }
  async get(nonce: string): Promise<NonceRecord | null> {
    const rec = this.store.get(nonce);
    if (!rec) return null;
    if (rec.expiresAt < Date.now()) {
      this.store.delete(nonce);
      return null;
    }
    return rec;
  }
  async markConsumed(nonce: string): Promise<void> {
    const cur = this.store.get(nonce);
    if (!cur) return;
    this.store.set(nonce, { ...cur, consumed: true });
  }
}

let memorySingleton: MemoryLedger | undefined;

export function getLedger(kv?: KVNamespace): NonceLedger {
  if (kv) return new KVLedger(kv);
  if (!memorySingleton) memorySingleton = new MemoryLedger();
  return memorySingleton;
}
