#!/usr/bin/env vpx
// vp run lab:fetch   - retrieve the pinned vendor tools; with --swarm also pull the Swarm lab images
// vp run lab:verify  - check the pinned vendor tools against toolchain.json and report Swarm images
// vp run lab:server  - start a seeded disposable p4d and print how to reach it
// vp run lab:seed -- --port HOST:PORT [--dir DIR]
//                     - seed a long-lived test p4d (the Docker lab) once; prints the record
import { parseArgs } from "node:util";
import { fetchToolchain, locateToolchain } from "./toolchain.ts";
import { RemoteServer } from "./remote.ts";
import { LabServer } from "./server.ts";
import { seed } from "./seed.ts";
import { pullSwarmImages, swarmImageStatus } from "./swarm-images.ts";

const command = process.argv[2];
if (command === "fetch" || command === "verify") {
  const toolchain = await (command === "fetch"
    ? fetchToolchain()
    : locateToolchain({ verify: true }));
  console.log(`Pinned Perforce tools ${toolchain.release} verified in ${toolchain.dir}`);
  console.log(`P4API SDK: ${toolchain.sdkDir ?? "not extracted"}`);
  // The Swarm lab is opt-in: images are pulled only on request, and missing ones are reported, not fatal.
  const swarm =
    command === "fetch" && process.argv.includes("--swarm")
      ? await pullSwarmImages((line) => console.log(line))
      : await swarmImageStatus();
  if (!swarm) console.log("Swarm lab images: Docker is not running (not checked)");
  else
    for (const [name, present] of Object.entries(swarm))
      console.log(
        `Swarm lab image ${name}: ${present ? "present" : "missing (vp run lab:fetch --swarm)"}`,
      );
} else if (command === "serve") {
  const server = await LabServer.start({ keep: true, verify: true });
  const seeded = await seed(server);
  const env = server.env({ client: "dev-main" });
  console.log(`Reference p4d ${server.toolchain.release} listening on ${server.p4port}`);
  console.log(`Scratch directory: ${server.base}`);
  console.log(`Seed: ${JSON.stringify(seeded)}`);
  console.log(`\nShell environment for stock p4 or the TUI:\n`);
  for (const name of [
    "P4PORT",
    "P4USER",
    "P4CLIENT",
    "P4CONFIG",
    "P4ENVIRO",
    "P4TICKETS",
    "P4TRUST",
  ]) {
    console.log(`export ${name}='${env[name]}'`);
  }
  console.log(`\nCtrl-C stops the server (the scratch directory is kept).`);
  process.on("SIGINT", async () => {
    await server.stop();
    process.exit(0);
  });
  await new Promise(() => {});
} else if (command === "seed") {
  const { values } = parseArgs({
    args: process.argv.slice(3),
    options: {
      port: { type: "string", default: process.env.RIP4_REMOTE_P4PORT },
      dir: { type: "string", default: process.env.RIP4_REMOTE_DIR ?? ".lab/remote" },
      timeout: { type: "string", default: "60000" },
    },
  });
  if (!values.port) {
    console.error("seed needs --port HOST:PORT (or RIP4_REMOTE_P4PORT)");
    process.exit(2);
  }
  const server = await RemoteServer.open({ port: values.port, base: values.dir! });
  await server.waitReady(Number(values.timeout));
  let seeded = await server.seeded();
  if (seeded) {
    console.log(`${server.p4port} is already seeded`);
  } else {
    // Refuse to write into a depot this tool did not create.
    if (await server.hasChanges()) {
      console.error(`${server.p4port} has changes but no seed record; refusing to seed it`);
      process.exit(1);
    }
    seeded = await seed(server);
    await server.recordSeed(seeded);
    console.log(`Seeded ${server.p4port}; workspaces under ${server.base}/ws`);
  }
  console.log(JSON.stringify(seeded));
} else {
  console.error("usage: cli.ts fetch|verify|serve|seed");
  process.exit(2);
}
