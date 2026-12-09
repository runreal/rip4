#!/usr/bin/env vpx
// Standalone web UI entry: serves the client built by `vp run web:build`
// (apps/web/dist/client). Disabled from the v1 `rip4` CLI binary (slice 20, D35).
import { fileURLToPath } from "node:url";
import { connectionFlags } from "@rip4/core";
import { folderAssets } from "./assets.ts";
import { runWeb } from "./run.ts";

const args = process.argv.slice(2);
let port: number | undefined;
let open = true;
const p4: string[] = [];
for (let i = 0; i < args.length; i++) {
  const arg = args[i]!;
  if (arg === "--web") continue;
  else if (arg === "--no-open") open = false;
  else if (arg === "--web-port") {
    const value = args[++i];
    if (!value || !/^\d{1,5}$/.test(value) || Number(value) < 1 || Number(value) > 65535) {
      throw new Error("--web-port needs a port number from 1 to 65535");
    }
    port = Number(value);
  } else p4.push(arg);
}
const startup = connectionFlags(p4);
process.exitCode = await runWeb({
  assets: folderAssets(fileURLToPath(new URL("../../dist/client/", import.meta.url))),
  ...(port !== undefined ? { port } : {}),
  open,
  startup,
});
