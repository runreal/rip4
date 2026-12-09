import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export async function isolatedLink(target: number, delay: number) {
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL("./link-host.ts", import.meta.url)), String(target), String(delay)],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  const ended = once(child, "close");
  const lines = createInterface({ input: child.stdout });
  const value = await Promise.race([
    once(lines, "line").then(([value]) => value as string),
    ended.then(() => {
      throw new Error("Lab relay exited before handshake");
    }),
  ]);
  lines.close();
  if (!/^127\.0\.0\.1:\d+$/.test(value)) {
    child.kill();
    throw new Error("Invalid lab relay handshake");
  }
  return {
    p4port: value,
    pid: child.pid!,
    async close() {
      child.stdin.end();
      await ended;
    },
  };
}
