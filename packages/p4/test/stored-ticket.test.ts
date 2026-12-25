import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { storedTicket } from "../src/index.ts";

test("a stored ticket is found by server address and account only", async () => {
  const folder = await mkdtemp(join(tmpdir(), "rip4-tickets-"));
  const ticketsFile = join(folder, "tickets");
  const [mine, theirs, elsewhere] = ["A", "B", "C"].map((digit) => digit.repeat(32));
  try {
    await writeFile(
      ticketsFile,
      `localhost:1666=dev:${mine}\r\nlocalhost:1666=other:${theirs}\nother:1666=dev:${elsewhere}\n`,
    );
    const find = (addresses: string[], user = "dev") =>
      storedTicket({ ticketsFile, addresses, user });
    expect(await find(["localhost:1666"])).toBe(mine);
    expect(await find(["ssl:localhost:1666"])).toBe(mine);
    expect(await find(["proxy:1666", "localhost:1666"])).toBe(mine);
    expect(await find(["localhost:1666"], "other")).toBe(theirs);
    expect(await find(["unknown:1666"])).toBeUndefined();
    expect(await find(["localhost:1666"], "de")).toBeUndefined();
    expect(
      await storedTicket({ ticketsFile: join(folder, "none"), addresses: ["x"], user: "dev" }),
    ).toBeUndefined();
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
