// Generic pool primitives: `osbox lease -- <cmd...>` and `osbox exec -- <remote-cmd...>`.
// Any orchestrator or agent can pool sandboxes without osbox knowing anything about the caller.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { logEvent, shortArgv } from "./events.ts";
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

/** Claims a slot for `argv` and logs the lease; the returned `release` logs how long it was held. */
function claimLogged(config: Config, argv: string[]): { claimed: ClaimedSlot; release: (code: number | null) => void } {
  const claimed = claimPoolSlot(config);
  const { slot, dedicated } = claimed;
  const start = Date.now();
  logEvent(config.OSBOX_CACHE_DIR, { kind: "lease", slot, dedicated, argv: shortArgv(argv), cwd: process.cwd() });
  let released = false;
  const release = (code: number | null) => {
    if (released) return;
    released = true;
    claimed.lease?.release();
    logEvent(config.OSBOX_CACHE_DIR, { kind: "release", slot, dedicated, ms: Date.now() - start, code });
  };
  return { claimed, release };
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

function attachReleaseSignals(release: (code: number | null) => void): () => void {
  const onExit = (code: number) => release(code);
  const onSigint = () => {
    release(130);
    process.exit(130);
  };
  const onSigterm = () => {
    release(143);
    process.exit(143);
  };
  process.on("exit", onExit);
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  return () => {
    process.off("exit", onExit);
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
  };
}

/** Claims a pool slot, runs `argv` with OSBOX_* env vars set, and releases the lease on exit. */
export function cmdLease(config: Config, argv: string[]): number {
  const [bin, ...args] = argv;
  if (!bin) return 2;
  const { claimed, release } = claimLogged(config, argv);
  const detach = attachReleaseSignals(release);
  let code: number | null = null;
  try {
    const res = spawnSync(bin, args, {
      stdio: "inherit",
      env: { ...process.env, ...leaseEnvOf(config, claimed) },
    });
    code = res.status ?? 1;
    return code;
  } finally {
    detach();
    release(code);
  }
}

const shq = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;

/** Claims a pool slot, wakes/creates it, runs `argv` remotely over SSH (preserving argv boundaries), and releases the lease. */
export async function cmdExec(config: Config, argv: string[]): Promise<number> {
  const { claimed, release } = claimLogged(config, argv);
  const detach = attachReleaseSignals(release);
  let code: number | null = null;
  try {
    await cmdUp(config, claimed.slot);
    code = cmdSsh(config, claimed.slot, [argv.map(shq).join(" ")]);
    return code;
  } finally {
    detach();
    release(code);
  }
}
