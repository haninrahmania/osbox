// Fast-path SSH ProxyCommand: carries stdin/stdout over a WebSocket using Node's built-in client.
// Deliberately avoids importing the e2b SDK so SSH connection startup stays ~30 ms.
import { parseConfig } from "./schema.ts";
import { readSlotState } from "./store.ts";

export function resolveWsTarget(arg: string, cacheDir: string): string {
  if (arg.startsWith("ws://") || arg.startsWith("wss://")) return arg;
  const state = readSlotState(cacheDir, arg);
  if (!state) {
    throw new Error(`no valid cached host for ${arg}; run 'osbox up'`);
  }
  return `wss://${state.host}`;
}

export function runWsProxy(arg: string, cacheDir: string): void {
  let target: string;
  try {
    target = resolveWsTarget(arg, cacheDir);
  } catch (err) {
    process.stderr.write(`ws-proxy: ${(err as Error).message}\n`);
    process.exit(1);
  }

  const ws = new WebSocket(target);
  ws.binaryType = "arraybuffer";
  const pending: Buffer[] = [];
  let stdinEnded = false;

  ws.onopen = () => {
    for (const chunk of pending) ws.send(chunk);
    pending.length = 0;
    if (stdinEnded) ws.close();
  };

  process.stdin.on("data", (chunk: Buffer) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(chunk);
    else if (ws.readyState === WebSocket.CONNECTING) pending.push(chunk);
  });

  process.stdin.on("end", () => {
    stdinEnded = true;
    if (ws.readyState === WebSocket.OPEN) ws.close();
  });

  ws.onmessage = (event) => {
    if (event.data instanceof ArrayBuffer) {
      process.stdout.write(Buffer.from(event.data));
    } else if (typeof event.data === "string") {
      process.stdout.write(event.data);
    }
  };

  ws.onclose = () => process.exit(0);
  ws.onerror = (event) => {
    const msg = "message" in event && typeof event.message === "string" ? event.message : "connection failed";
    process.stderr.write(`ws-proxy: ${msg}\n`);
    process.exit(1);
  };
}

if (import.meta.main) {
  const arg = process.argv[2];
  if (!arg) {
    process.stderr.write("ws-proxy: missing target\n");
    process.exit(2);
  }
  const config = parseConfig();
  runWsProxy(arg, config.OSBOX_CACHE_DIR);
}
