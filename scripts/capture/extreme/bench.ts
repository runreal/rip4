import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { boot, state } from "./drive.ts";
import { OUT } from "./paths.ts";
import { scenario } from "./scenario.ts";

const transport = (process.argv[2] as "native" | "cli") ?? "native";
const only = process.argv[3] ? new Set(process.argv[3].split(",")) : undefined;
const t = await boot({ transport });
try {
  const report = await scenario(
    t,
    {
      caption: async () => {},
      hold: async () => {},
      scrubPause: 0,
      log: (line) => console.log(line),
    },
    only,
  );
  const sorted = [...t.frames].sort((a, b) => a - b);
  const summary = {
    transport,
    server: state.release,
    counts: state.counts,
    rssMb: Math.round(process.memoryUsage().rss / 1048576),
    frames: {
      count: sorted.length,
      p50: sorted[Math.floor(sorted.length / 2)],
      p95: sorted[Math.floor(sorted.length * 0.95)],
      max: sorted.at(-1),
    },
    ...report,
  };
  writeFileSync(join(OUT, `report-${transport}.json`), JSON.stringify(summary, null, 2));
  console.log(`rss ${summary.rssMb} MB; frames ${JSON.stringify(summary.frames)}`);
} finally {
  await t.close();
}
process.exit(0);
