import { expect, test } from "vite-plus/test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProfileStore } from "../src/profiles.ts";
import { readSwarmCa } from "../src/swarm.ts";

test("Swarm approval is stored only as exact profile URL, endpoint and user, and can be removed", async () => {
  const root = await mkdtemp(join(tmpdir(), "rip4-swarm-config-"));
  try {
    const store = new ProfileStore(join(root, "connections.json"));
    const profile = await store.save({ name: "Review", port: "p4.internal:1666", user: "alice" });
    expect(profile.swarm).toBeUndefined();
    await expect(
      store.setSwarm(profile.id, { port: profile.port, user: "bob" }, "https://swarm.internal"),
    ).rejects.toThrow("changed");
    await store.setSwarm(profile.id, profile, "https://swarm.internal/code-review");
    expect((await store.read()).profiles[0]?.swarm).toEqual({
      url: "https://swarm.internal/code-review",
      port: profile.port,
      user: profile.user,
    });
    await store.setSwarm(profile.id, profile, "https://swarm.internal", "/etc/rip4/private-ca.pem");
    expect((await store.read()).profiles[0]?.swarm).toEqual({
      url: "https://swarm.internal",
      port: profile.port,
      user: profile.user,
      caFile: "/etc/rip4/private-ca.pem",
    });
    await store.setSwarm(profile.id, profile);
    expect((await store.read()).profiles[0]?.swarm).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a private CA file must be a bounded PEM certificate file", async () => {
  const root = await mkdtemp(join(tmpdir(), "rip4-swarm-ca-"));
  try {
    const pem = join(root, "ca.pem");
    const text = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";
    await writeFile(pem, text);
    expect(await readSwarmCa(pem)).toBe(text);
    await writeFile(pem, "not a certificate");
    await expect(readSwarmCa(pem)).rejects.toThrow("no PEM certificate");
    await writeFile(pem, Buffer.alloc(1024 * 1024 + 1, 65));
    await expect(readSwarmCa(pem)).rejects.toThrow("at most 1 MiB");
    await expect(readSwarmCa(root)).rejects.toThrow();
    // A failure names what went wrong, never the path (the desktop window must not learn it).
    const missing = join(root, "private-name", "missing.pem");
    const error = await readSwarmCa(missing).catch((caught: Error) => caught);
    expect(String(error)).toContain("could not be read (ENOENT)");
    expect(String(error)).not.toContain("private-name");
    for (const target of [root, pem]) {
      const message = String(await readSwarmCa(target).catch((caught: Error) => caught));
      expect(message).not.toContain(root);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
