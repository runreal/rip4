import { expect, test } from "vite-plus/test";
import { P4, P4SizeLimitError, type Output, type Transport } from "../src/index.ts";

test("a file above the limit is cancelled, not downloaded to its end", async () => {
  let sent = 0;
  let cancelled = false;
  async function* run(): AsyncGenerator<Output> {
    try {
      const record = { depotFile: "//depot/a", rev: "1", change: "1", action: "add" };
      yield { kind: "stat", record: { ...record, type: "text", time: "1" } };
      for (; sent < 1000; sent++) yield { kind: "text", data: new Uint8Array(10) };
    } finally {
      cancelled = sent < 1000;
    }
  }
  const transport: Transport = {
    kind: "fake",
    persistent: true,
    run,
    with: () => transport,
    close: async () => {},
  };
  await expect(new P4(transport).print(["//depot/a"], { maxBytes: 25 })).rejects.toThrow(
    new P4SizeLimitError("//depot/a", 25),
  );
  expect({ sent, cancelled }).toEqual({ sent: 2, cancelled: true });
});
