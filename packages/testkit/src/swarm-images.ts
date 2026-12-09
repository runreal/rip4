/* The Swarm lab's pinned container images (toolchain.json `swarm`). Nothing here runs a container. */
import { execFile } from "node:child_process";
import pin from "../../../toolchain.json" with { type: "json" };

const DIGEST = /^[a-z0-9][a-z0-9._/-]*@sha256:[a-f0-9]{64}$/;
for (const [name, image] of Object.entries(pin.swarm.images))
  if (!DIGEST.test(image))
    throw new Error(`toolchain.json swarm.images.${name} is not pinned by digest`);

export const SWARM_LAB_IMAGES: Readonly<Record<keyof typeof pin.swarm.images, string>> =
  Object.freeze({ ...pin.swarm.images });
export const SWARM_LAB_BUILD: number = pin.swarm.build;

function docker(args: string[], timeout: number) {
  return new Promise<boolean>((resolve) => {
    execFile("docker", args, { timeout, maxBuffer: 1024 * 1024 }, (error) => resolve(!error));
  });
}
/** Which pinned images the local Docker has, by exact digest. Undefined when Docker is not running. */
export async function swarmImageStatus(): Promise<Record<string, boolean> | undefined> {
  if (!(await docker(["version", "--format", "{{.Server.Version}}"], 15_000))) return;
  const status: Record<string, boolean> = {};
  for (const [name, image] of Object.entries(SWARM_LAB_IMAGES))
    status[name] = await docker(["image", "inspect", image], 15_000);
  return status;
}
/** Pulls each missing pinned image by its digest. Only `lab:fetch --swarm` calls this. */
export async function pullSwarmImages(log: (line: string) => void = () => {}) {
  const status = await swarmImageStatus();
  if (!status) throw new Error("Docker is not running; the Swarm lab images cannot be fetched");
  for (const [name, image] of Object.entries(SWARM_LAB_IMAGES)) {
    if (status[name]) continue;
    log(`Pulling ${image}`);
    if (!(await docker(["pull", image], 30 * 60_000)))
      throw new Error(`docker pull ${image} failed`);
  }
  return swarmImageStatus();
}
