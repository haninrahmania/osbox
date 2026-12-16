// Rebuilds the E2B / OpenScale `proctor-ci` template (8 vCPU / 16 GB, node 24, bun 1.4.5,
// Playwright 1.65 Chromium, sshd + websocat).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Template, defaultBuildLogger } from "e2b";

import { type Config, resolveApiKey } from "./schema.ts";

export async function rebuildTemplate(config: Config): Promise<void> {
  process.env.E2B_DOMAIN = config.E2B_DOMAIN;
  process.env.E2B_API_KEY = resolveApiKey(config);

  const pubKeyPath = process.env.OSBOX_SSH_PUBKEY || path.join(os.homedir(), ".ssh/ci_box.pub");
  const pubKey = fs.readFileSync(pubKeyPath, "utf8").trim();
  if (!pubKey) throw new Error(`empty SSH public key at ${pubKeyPath}`);

  const t = Template()
    .fromUbuntuImage("24.04")
    .setUser("root")
    .runCmd(
      "for i in 1 2 3 4 5; do apt-get -o Acquire::Retries=3 update && break; sleep 20; done && DEBIAN_FRONTEND=noninteractive apt-get install -y curl ca-certificates git util-linux openssh-server unzip xz-utils sudo",
    )
    .runCmd(
      "curl -fsSL https://nodejs.org/dist/v24.24.0/node-v24.24.0-linux-x64.tar.xz | tar -xJ -C /usr/local --strip-components=1 && node -v",
    )
    .runCmd("curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash -s bun-v1.4.5 && bun --version")
    .runCmd(
      "PLAYWRIGHT_BROWSERS_PATH=/ms-playwright npx -y playwright@1.65.0 install --with-deps chromium chromium-headless-shell && chmod -R a+rX /ms-playwright",
    )
    .runCmd("echo PLAYWRIGHT_BROWSERS_PATH=/ms-playwright >> /etc/environment")
    .runCmd(
      `id user || useradd -m -s /bin/bash user; mkdir -p /home/user/.ssh && printf '%s\\n' '${pubKey.replace(/'/g, "'\\''")}' > /home/user/.ssh/authorized_keys && chown -R user:user /home/user/.ssh && chmod 700 /home/user/.ssh && chmod 600 /home/user/.ssh/authorized_keys && echo "user ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/user`,
    )
    .runCmd(
      "curl -fsSL -o /usr/local/bin/websocat https://github.com/vi/websocat/releases/download/v1.14.0/websocat.x86_64-unknown-linux-musl && chmod +x /usr/local/bin/websocat && websocat --version",
    )
    .setEnvs({ PLAYWRIGHT_BROWSERS_PATH: "/ms-playwright" })
    .setUser("user");

  const t0 = Date.now();
  const info = await Template.build(t, config.OSBOX_TEMPLATE, {
    cpuCount: 8,
    memoryMB: 16384,
    onBuildLogs: defaultBuildLogger({ minLevel: "info" }),
  });
  process.stderr.write(`built ${config.OSBOX_TEMPLATE} in ${Math.round((Date.now() - t0) / 1000)}s: ${JSON.stringify(info)}\n`);
}
