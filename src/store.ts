// Atomic on-disk state and nonce-safe process leases (no bare PID files, no partial writes).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import * as v from "valibot";

import { LeaseSchema, type Lease, type SlotNumber, type SlotState, SlotStateSchema, slotNameOf } from "./schema.ts";

export function writeAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, filePath);
}

export function readJson<T>(filePath: string, schema: v.GenericSchema<unknown, T>): T | null {
  let text: string;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
  try {
    const parsed = v.safeParse(schema, JSON.parse(text));
    return parsed.success ? parsed.output : null;
  } catch {
    return null;
  }
}

export function statePathOf(cacheDir: string, name: string): string {
  return path.join(cacheDir, `${name}.json`);
}

export function readSlotState(cacheDir: string, name: string): SlotState | null {
  return readJson(statePathOf(cacheDir, name), SlotStateSchema);
}

export function writeSlotState(cacheDir: string, name: string, state: SlotState): void {
  writeAtomic(statePathOf(cacheDir, name), JSON.stringify(state, null, 2) + "\n");
}

export function removeSlotState(cacheDir: string, name: string): void {
  try {
    fs.unlinkSync(statePathOf(cacheDir, name));
  } catch {}
}

export function listCachedSlots(cacheDir: string, prefix: string): SlotNumber[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(cacheDir);
  } catch {
    return [];
  }
  const re = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-(\\d+)\\.json$`);
  const slots: SlotNumber[] = [];
  for (const file of entries) {
    const m = re.exec(file);
    if (!m?.[1]) continue;
    const n = Number(m[1]);
    if (Number.isInteger(n) && n >= 1 && n <= 32) slots.push(n);
  }
  return slots.sort((a, b) => a - b);
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface HeldLease {
  readonly path: string;
  readonly lease: Lease;
  release(): void;
}

/**
 * Tries to acquire an exclusive, nonce-checked lease at `lockPath`.
 * Reaps a stale lease if its holder PID is dead or the file is corrupt.
 * Returns null if held by a live process.
 */
export function tryAcquireLease(lockPath: string, pid: number = process.pid): HeldLease | null {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const lease: Lease = {
    pid,
    startedAt: Date.now(),
    nonce: crypto.randomBytes(8).toString("hex"),
  };
  const payload = JSON.stringify(lease) + "\n";

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeSync(fd, payload);
      } finally {
        fs.closeSync(fd);
      }
      let released = false;
      return {
        path: lockPath,
        lease,
        release() {
          if (released) return;
          released = true;
          // Only unlink if the file still carries our nonce (never clobber another holder).
          const current = readJson(lockPath, LeaseSchema);
          if (current?.nonce === lease.nonce) {
            try {
              fs.unlinkSync(lockPath);
            } catch {}
          }
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const existing = readJson(lockPath, LeaseSchema);
      if (existing && pidAlive(existing.pid)) return null;
      // Dead PID or corrupt lease file: reap and retry once.
      try {
        fs.unlinkSync(lockPath);
      } catch {}
    }
  }
  return null;
}

/** Waits up to `timeoutMs` for an exclusive lease, runs `fn`, and always releases it. */
export async function withLease<T>(lockPath: string, timeoutMs: number, fn: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const held = tryAcquireLease(lockPath);
    if (held) {
      try {
        return await fn();
      } finally {
        held.release();
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for lock ${lockPath}`);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}

export function poolLockPath(cacheDir: string, prefix: string, slot: SlotNumber): string {
  return path.join(cacheDir, "locks", `${slotNameOf(prefix, slot)}.pool.lock`);
}

export function upLockPath(cacheDir: string, prefix: string, slot: SlotNumber): string {
  return path.join(cacheDir, "locks", `${slotNameOf(prefix, slot)}.up.lock`);
}
