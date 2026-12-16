// Generic pool primitives: `osbox lease -- <cmd...>` and `osbox exec -- <remote-cmd...>`.
// Any orchestrator or agent can pool sandboxes without osbox knowing anything about the caller.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { cmdSsh, cmdUp } from "./sandbox.ts";
import { type Config, type SlotNumber, slotNameOf } from "./schema.ts";
import { type HeldLease, poolLockPath, tryAcquireLease } from "./store.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OSBOX_BIN = path.resolve(__dirname, "../bin/osbox");

export interface ClaimedSlot {
  slot: SlotNumber;
  dedicated: boolean;
  lease: HeldLease | null;
}

export function claimPoolSlot(config: Config): ClaimedSlot {
  for (let i = 1; i <= config.OSBOX_MAX_POOL; i++) {
    const slot = i as SlotNumber;
    const lease = tryAcquireLease(poolLockPath(config.OSBOX_CACHE_DIR, config.OSBOX_HOST_PREFIX, slot));
    if (lease) return { slot, dedicated: true, lease };
  }
  // Every pool slot is held by a live process: overflow onto slot 1 so the caller can queue or share.
  return { slot: 1, dedicated: false, lease: null };
}

export function leaseEnvOf(config: Config, claimed: ClaimedSlot): Record<string, string> {
  return {
    OSBOX_HOST: slotNameOf(config.OSBOX_HOST_PREFIX, claimed.slot),
    OSBOX_SLOT: String(claimed.slot),
    OSBOX_POOL: config.OSBOX_HOST_PREFIX,
    OSBOX_WAKE: `${OSBOX_BIN} up ${claimed.slot}`,
    OSBOX_DEDICATED: claimed.dedicated ? "1" : "0",
  };
}

function attachReleaseSignals(release: () => void): () => void {
  const onSigint = () => {
    release();
    process.exit(130);
  };
  const onSigterm = () => {
    release();
    process.exit(143);
  };
  process.on("exit", release);
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  return () => {
    process.off("exit", release);
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
  };
}

/** Claims a pool slot, runs `argv` with OSBOX_* env vars set, and releases the lease on exit. */
export function cmdLease(config: Config, argv: string[]): number {
  const claimed = claimPoolSlot(config);
  const release = () => claimed.lease?.release();
  const detach = attachReleaseSignals(release);
  try {
    const [bin, ...args] = argv;
    if (!bin) return 2;
    const res = spawnSync(bin, args, {
      stdio: "inherit",
      env: { ...process.env, ...leaseEnvOf(config, claimed) },
    });
    return res.status ?? 1;
  } finally {
    detach();
    release();
  }
}

const shq = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;

/** Claims a pool slot, wakes/creates it, runs `argv` remotely over SSH (preserving argv boundaries), and releases the lease. */
export async function cmdExec(config: Config, argv: string[]): Promise<number> {
  const claimed = claimPoolSlot(config);
  const release = () => claimed.lease?.release();
  const detach = attachReleaseSignals(release);
  try {
    await cmdUp(config, claimed.slot);
    return cmdSsh(config, claimed.slot, [argv.map(shq).join(" ")]);
  } finally {
    detach();
    release();
  }
}
