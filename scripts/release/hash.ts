import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";

export async function hash(file: string) {
  const sha = createHash("sha256");
  for await (const chunk of createReadStream(file)) sha.update(chunk);
  return sha.digest("hex");
}
