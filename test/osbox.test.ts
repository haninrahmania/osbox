import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { claimPoolSlot, leaseEnvOf } from "../src/pool.ts";
import { parseCli, parseConfig, resolveApiKey, slotNameOf } from "../src/schema.ts";
import {
  listCachedSlots,
  readSlotState,
  removeSlotState,
  statePathOf,
  tryAcquireLease,
  withLease,
  writeSlotState,
} from "../src/store.ts";
import { resolveWsTarget } from "../src/ws-proxy.ts";

describe("schema & config parsing", () => {
  test("parses defaults cleanly", () => {
    const cfg = parseConfig({});
    expect(cfg.E2B_DOMAIN).toBe("sandbox.openscale.so");
    expect(cfg.OSBOX_TEMPLATE).toBe("proctor-ci");
    expect(cfg.OSBOX_IDLE_MS).toBe(300_000);
    expect(cfg.OSBOX_MAX_POOL).toBe(4);
    expect(cfg.OSBOX_HOST_PREFIX).toBe("os-ci");
  });

  test("rejects invalid env values with clear error messages", () => {
    expect(() => parseConfig({ OSBOX_MAX_POOL: "0" })).toThrow(/OSBOX_MAX_POOL/);
    expect(() => parseConfig({ OSBOX_MAX_POOL: "abc" })).toThrow(/OSBOX_MAX_POOL/);
    expect(() => parseConfig({ OSBOX_HOST_PREFIX: "BAD_PREFIX" })).toThrow(/OSBOX_HOST_PREFIX/);
    expect(() => parseConfig({ OSBOX_IDLE_MS: "1000" })).toThrow(/OSBOX_IDLE_MS/);
  });

  test("parses CLI commands into a discriminated union", () => {
    expect(parseCli([], "os-ci")).toEqual({ kind: "status" });
    expect(parseCli(["up"], "os-ci")).toEqual({ kind: "up", slot: 1 });
    expect(parseCli(["up", "3"], "os-ci")).toEqual({ kind: "up", slot: 3 });
    expect(parseCli(["up", "os-ci-2"], "os-ci")).toEqual({ kind: "up", slot: 2 });
    expect(parseCli(["down", "all"], "os-ci")).toEqual({ kind: "down", target: { kind: "all" } });
    expect(parseCli(["down", "2"], "os-ci")).toEqual({ kind: "down", target: { kind: "slot", slot: 2 } });
    expect(parseCli(["pause"], "os-ci")).toEqual({ kind: "pause", target: { kind: "all" } });
    expect(parseCli(["ssh", "2", "uptime"], "os-ci")).toEqual({ kind: "ssh", slot: 2, args: ["uptime"] });
    expect(parseCli(["ssh", "uptime"], "os-ci")).toEqual({ kind: "ssh", slot: 1, args: ["uptime"] });
    expect(parseCli(["lease", "--", "echo", "hi"], "os-ci")).toEqual({ kind: "lease", argv: ["echo", "hi"] });
    expect(parseCli(["exec", "--", "uname", "-a"], "os-ci")).toEqual({ kind: "exec", argv: ["uname", "-a"] });
    expect(parseCli(["route", "os-ci-1"], "os-ci")).toEqual({ kind: "route", target: "os-ci-1" });
    expect(parseCli(["rebuild-template"], "os-ci")).toEqual({ kind: "rebuild-template" });

    expect(() => parseCli(["up", "99"], "os-ci")).toThrow(/invalid slot/);
    expect(() => parseCli(["lease"], "os-ci")).toThrow(/lease requires/);
    expect(() => parseCli(["exec", "--"], "os-ci")).toThrow(/exec requires/);
    expect(() => parseCli(["route"], "os-ci")).toThrow(/route requires/);
    expect(() => parseCli(["bogus"], "os-ci")).toThrow(/unknown command/);
  });
});

describe("store, leases & pool claiming", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "osbox-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test("resolves API key from env or file and rejects empty/missing", () => {
    const keyFile = path.join(tmpDir, "key");
    fs.writeFileSync(keyFile, "  sk-test-123 \n");
    expect(resolveApiKey(parseConfig({ OSBOX_KEY_FILE: keyFile }))).toBe("sk-test-123");
    expect(resolveApiKey(parseConfig({ E2B_API_KEY: "sk-env", OSBOX_KEY_FILE: keyFile }))).toBe("sk-env");

    fs.writeFileSync(keyFile, "   \n");
    expect(() => resolveApiKey(parseConfig({ OSBOX_KEY_FILE: keyFile }))).toThrow(/empty/);
    expect(() => resolveApiKey(parseConfig({ OSBOX_KEY_FILE: path.join(tmpDir, "nope") }))).toThrow(/could not read/);
  });

  test("reads/writes slot state atomically and ignores corrupt JSON", () => {
    const name = slotNameOf("os-ci", 2);
    writeSlotState(tmpDir, name, { id: "sbx-1", host: "8081-sbx-1.sandbox.openscale.so", slot: 2, updatedAt: 123 });
    expect(readSlotState(tmpDir, name)?.id).toBe("sbx-1");
    expect(listCachedSlots(tmpDir, "os-ci")).toEqual([2]);
    expect(resolveWsTarget(name, tmpDir)).toBe("wss://8081-sbx-1.sandbox.openscale.so");
    expect(resolveWsTarget("wss://direct.example", tmpDir)).toBe("wss://direct.example");

    fs.writeFileSync(statePathOf(tmpDir, name), "{corrupt");
    expect(readSlotState(tmpDir, name)).toBeNull();
    expect(() => resolveWsTarget(name, tmpDir)).toThrow(/no valid cached host/);

    removeSlotState(tmpDir, name);
    expect(listCachedSlots(tmpDir, "os-ci")).toEqual([]);
  });

  test("leases enforce exclusion, reap dead PIDs, and never clobber another nonce", () => {
    const lockPath = path.join(tmpDir, "locks/slot-1.lock");
    const held = tryAcquireLease(lockPath);
    expect(held).not.toBeNull();
    expect(tryAcquireLease(lockPath)).toBeNull();

    // If another lease replaced the file, releasing the old handle must not delete it.
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: Date.now(), nonce: "other" }));
    held!.release();
    expect(fs.existsSync(lockPath)).toBe(true);

    // A dead PID lease is reaped automatically.
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999_999_999, startedAt: 1, nonce: "dead" }));
    const reacquired = tryAcquireLease(lockPath);
    expect(reacquired).not.toBeNull();
    reacquired!.release();
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  test("withLease serializes async work", async () => {
    const lockPath = path.join(tmpDir, "locks/up.lock");
    const order: string[] = [];
    await Promise.all([
      withLease(lockPath, 5000, async () => {
        order.push("a-start");
        await Bun.sleep(40);
        order.push("a-end");
      }),
      withLease(lockPath, 5000, async () => {
        order.push("b-start");
        await Bun.sleep(10);
        order.push("b-end");
      }),
    ]);
    expect(order).toEqual(["a-start", "a-end", "b-start", "b-end"]);
  });

  test("claimPoolSlot fans out 1..maxPool then overflows to slot 1", () => {
    const cfg = parseConfig({ OSBOX_CACHE_DIR: tmpDir, OSBOX_MAX_POOL: "2" });
    const c1 = claimPoolSlot(cfg);
    const c2 = claimPoolSlot(cfg);
    const c3 = claimPoolSlot(cfg);
    expect(c1.slot).toBe(1);
    expect(c1.dedicated).toBe(true);
    expect(leaseEnvOf(cfg, c1)).toMatchObject({
      OSBOX_HOST: "os-ci-1",
      OSBOX_SLOT: "1",
      OSBOX_POOL: "os-ci",
      OSBOX_DEDICATED: "1",
    });
    expect(c2.slot).toBe(2);
    expect(c2.dedicated).toBe(true);
    expect(c3.slot).toBe(1);
    expect(c3.dedicated).toBe(false);
    expect(leaseEnvOf(cfg, c3).OSBOX_DEDICATED).toBe("0");

    c1.lease?.release();
    const c4 = claimPoolSlot(cfg);
    expect(c4.slot).toBe(1);
    expect(c4.dedicated).toBe(true);
    c2.lease?.release();
    c4.lease?.release();
  });
});
