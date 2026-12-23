import { existsSync, readFileSync, chmodSync } from "node:fs";
import { spawnSync } from "node:child_process";

for (const secretFile of [".wrangler-token", ".wrangler-account"]) {
  if (existsSync(secretFile)) {
    try {
      chmodSync(secretFile, 0o600);
    } catch {
      // ignore on Windows
    }
  }
}

const token =
  process.env.CLOUDFLARE_API_TOKEN ||
  (existsSync(".wrangler-token") ? readFileSync(".wrangler-token", "utf8").trim() : "");

const accountId =
  process.env.CLOUDFLARE_ACCOUNT_ID ||
  (existsSync(".wrangler-account") ? readFileSync(".wrangler-account", "utf8").trim() : "");

if (!token) {
  console.error("缺少 Cloudflare API Token：請設定環境變數 CLOUDFLARE_API_TOKEN 或建立本地 .wrangler-token");
  process.exit(1);
}

const args = process.argv.slice(2);
const wranglerArgs = args.length > 0 ? args : ["deploy"];

const env = {
  ...process.env,
  CLOUDFLARE_API_TOKEN: token,
  WRANGLER_SEND_METRICS: "false"
};
if (accountId) {
  env.CLOUDFLARE_ACCOUNT_ID = accountId;
}

const res = spawnSync("./node_modules/.bin/wrangler", wranglerArgs, {
  stdio: "inherit",
  env
});

process.exit(res.status ?? 1);
