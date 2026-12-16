// Pooled PROCTOR_REMOTE runner for E2B / OpenScale sandboxes.
// Claims an exclusive pool slot (1..OSBOX_MAX_POOL) via a nonce-checked lease,
// wakes/creates that sandbox via `osbox up <slot>`, and delegates to proctor's remote-git
// with PROCTOR_REMOTE_RUNTIME_HOST set so verdicts share across all pool slots.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { type Config, type SlotNumber, parseConfig, slotNameOf } from "./schema.ts";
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
  // All pool slots are currently held by live jobs: overflow onto slot 1 and let remote-git queue there.
  return { slot: 1, dedicated: false, lease: null };
}

function main(): number {
  let config: Config;
  try {
    config = parseConfig();
  } catch (err) {
    process.stderr.write(`proctor-openscale: ${(err as Error).message}\n`);
    return 2;
  }

  const argv = process.argv.slice(2);
  const isRuntime = argv[0] === "--runtime";

  if (isRuntime) {
    const host = slotNameOf(config.OSBOX_HOST_PREFIX, 1);
    const res = spawnSync(config.OSBOX_REMOTE_GIT, argv, {
      stdio: "inherit",
      env: {
        ...process.env,
        PROCTOR_REMOTE_HOST: host,
        PROCTOR_REMOTE_RUNTIME_HOST: config.OSBOX_HOST_PREFIX,
        PROCTOR_REMOTE_WAKE: `${OSBOX_BIN} up 1`,
        PROCTOR_REMOTE_IDLE: "",
      },
    });
    return res.status ?? 1;
  }

  const claimed = claimPoolSlot(config);
  const release = () => claimed.lease?.release();
  process.on("exit", release);
  process.on("SIGINT", () => {
    release();
    process.exit(130);
  });
  process.on("SIGTERM", () => {
    release();
    process.exit(143);
  });

  const host = slotNameOf(config.OSBOX_HOST_PREFIX, claimed.slot);
  const res = spawnSync(config.OSBOX_REMOTE_GIT, argv, {
    stdio: "inherit",
    env: {
      ...process.env,
      PROCTOR_REMOTE_HOST: host,
      PROCTOR_REMOTE_RUNTIME_HOST: config.OSBOX_HOST_PREFIX,
      PROCTOR_REMOTE_WAKE: `${OSBOX_BIN} up ${claimed.slot}`,
      PROCTOR_REMOTE_IDLE: "",
      // Dedicated pool slot => 1 job gets all 8 vCPUs / 16 GB; overflow => remote-git queues safely.
      PROCTOR_REMOTE_SLOTS: claimed.dedicated ? "1" : "auto",
    },
  });
  release();
  return res.status ?? 1;
}

if (import.meta.main) {
  process.exit(main());
}
