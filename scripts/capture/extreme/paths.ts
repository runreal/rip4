// Where the extreme-data harness keeps its output: the git-ignored lab directory, never the source tree.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "@rip4/testkit";

export const REPO = REPO_ROOT;
/** State of the running server, bench reports and recorder logs. */
export const OUT = join(REPO_ROOT, ".lab", "tui-extreme");
mkdirSync(OUT, { recursive: true });
export const STATE = join(OUT, "state.json");
