import { MAIN_COMMANDS } from "./api.ts";

const profileKeys = new Set(["name", "port", "user", "client", "charset"]);
const mainCommands = new Set<unknown>(MAIN_COMMANDS);
/** Cheap rejection in the page before a request is sent; the server checks again. */
export function boundedEnvelope(op: unknown, args: readonly unknown[]): void {
  if (typeof op !== "string" || op.length > 16 || args.length > 2)
    throw new Error("Invalid request");
  // Only a known command id; never text to execute (main checks it again).
  if (op === "command" && (args.length !== 1 || !mainCommands.has(args[0])))
    throw new Error("Unknown command");
  if (op === "storage" && (args.length !== 1 || (args[0] !== "dismiss" && args[0] !== "details")))
    throw new Error("Invalid request");
  if (op === "theme" && (args.length !== 1 || (args[0] !== "light" && args[0] !== "dark")))
    throw new Error("Invalid request");
  if (op === "notes" && typeof args[0] === "string" && args[0].length === 36) {
    boundedTool("notes", args[1]);
    return;
  }
  if (op === "tool" || op === "swarm") {
    boundedTool(args[0], args[1]);
    return;
  }
  for (const value of args) {
    if (
      typeof value === "boolean" ||
      typeof value === "number" ||
      (typeof value === "string" && value.length <= 4096)
    )
      continue;
    if (
      (op === "save" || op === "edit") &&
      value &&
      typeof value === "object" &&
      !Array.isArray(value)
    ) {
      const fields = Object.entries(value);
      if (
        fields.length <= 5 &&
        fields.every(
          ([key, item]) => profileKeys.has(key) && typeof item === "string" && item.length <= 256,
        )
      )
        continue;
    }
    throw new Error("Desktop request exceeds its payload bounds");
  }
}

export function boundedTool(
  action: unknown,
  value: unknown,
): asserts value is Record<string, unknown> {
  if (
    typeof action !== "string" ||
    !/^[a-z-]{3,32}$/.test(action) ||
    !value ||
    typeof value !== "object" ||
    Array.isArray(value)
  )
    throw new Error("Invalid tool request");
  const fields = Object.entries(value);
  if (fields.length > 10) throw new Error("Too many tool fields");
  let length = 0;
  for (const [key, item] of fields) {
    if (!/^[a-zA-Z]{1,16}$/.test(key)) throw new Error("Invalid tool field");
    if (typeof item === "string") length += item.length;
    else if (
      Array.isArray(item) &&
      item.length <= 96 &&
      item.every((entry) => typeof entry === "string" && entry.length <= 36)
    )
      length += item.length * 36;
    else if (typeof item !== "boolean" && typeof item !== "number")
      throw new Error("Invalid tool value");
  }
  if (length > 40_960) throw new Error("Desktop tool exceeds its payload limit");
}
