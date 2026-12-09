import { isIP } from "node:net";
import { parsePort } from "@rip4/core";
import {
  MAIN_COMMANDS,
  type MainCommand,
  type ProfileFields,
  type Section,
} from "../shared/api.ts";
export function args(value: unknown, length: number): unknown[] {
  if (!Array.isArray(value) || value.length !== length)
    throw new Error("Invalid request arguments");
  return value;
}
export function handle(value: unknown): string {
  if (typeof value !== "string" || !/^[a-f0-9-]{36}$/.test(value))
    throw new Error("Invalid handle");
  return value;
}
export function integer(value: unknown, max = 1_000_000): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max)
    throw new Error("Invalid page or chunk");
  return value;
}
export function section(value: unknown): Section {
  if (value === "profiles" || value === "workspaces" || value === "changes" || value === "files")
    return value;
  throw new Error("Invalid page section");
}
export function filter(value: unknown): string {
  if (typeof value === "string" && value.length <= 256 && !value.includes("\0")) return value;
  throw new Error("Invalid list filter");
}
export function answer(value: unknown): string {
  if (typeof value === "string" && value.length <= 4096 && !value.includes("\0")) return value;
  throw new Error("Invalid prompt answer");
}
export function networkEndpoint(value: string): string {
  const port = value.trim();
  const parsed = parsePort(port);
  const match =
    parsed.protocol === "rsh"
      ? null
      : /^(\[[a-fA-F0-9:.]+\]|[a-zA-Z0-9][a-zA-Z0-9_.-]{0,252}):(\d{1,5})$/.exec(parsed.address);
  if (
    !match ||
    Number(match[2]) < 1 ||
    Number(match[2]) > 65535 ||
    (match[1]!.startsWith("[") && isIP(match[1]!.slice(1, -1)) !== 6)
  )
    throw new Error("Use a TCP or TLS server in host:port or ssl:host:port form");
  return port;
}
export function profile(value: unknown): ProfileFields {
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype)
    throw new Error("Invalid profile");
  const data = value as Record<string, unknown>;
  if (Object.keys(data).some((key) => !["name", "user", "port", "client", "charset"].includes(key)))
    throw new Error("Invalid profile fields");
  const field = (key: string, max: number) => {
    const val = data[key];
    if (typeof val !== "string" || val.length > max || !val.trim() || /[\0\r\n]/.test(val))
      throw new Error("Invalid profile field");
    return val;
  };
  return {
    name: field("name", 128),
    user: field("user", 128),
    port: networkEndpoint(field("port", 256)),
    ...(data.client !== undefined ? { client: field("client", 128) } : {}),
    ...(data.charset !== undefined ? { charset: charset(data.charset) } : {}),
  };
}
/** A P4CHARSET name (`utf8`, `utf16le-bom`, `iso8859-1`, `none`, `auto`, …), never more. */
export function charset(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/.test(value))
    throw new Error("Invalid charset");
  return value;
}
/** One of the commands main runs, by id; anything else is refused. */
export function mainCommand(value: unknown): MainCommand {
  if (!(MAIN_COMMANDS as readonly unknown[]).includes(value)) throw new Error("Unknown command");
  return value as MainCommand;
}
export function flag(value: unknown): boolean {
  if (typeof value !== "boolean") throw new Error("Invalid request flag");
  return value;
}
export function storageAction(value: unknown): "dismiss" | "details" {
  if (value === "dismiss" || value === "details") return value;
  throw new Error("Invalid notice action");
}

export function noteRequest(value: unknown): import("../shared/api.ts").NoteRequest {
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype)
    throw new Error("Invalid note request");
  const data = value as Record<string, unknown>;
  const fields = (...keys: string[]) => {
    const expected = ["action", ...keys];
    if (
      Object.keys(data).length !== expected.length ||
      !expected.every((key) => Object.hasOwn(data, key))
    )
      throw new Error("Invalid note fields");
  };
  const text = () => {
    if (typeof data.text !== "string" || data.text.length > 2048)
      throw new Error("Invalid note text");
    return data.text;
  };
  switch (data.action) {
    case "list":
      fields("offset");
      return { action: "list", offset: integer(data.offset, 127) };
    case "copy": {
      fields("format");
      if (data.format !== "text" && data.format !== "markdown")
        throw new Error("Invalid export format");
      return { action: "copy", format: data.format };
    }
    case "jump":
      fields("id");
      return { action: "jump", id: handle(data.id) };
    case "add": {
      const { kind, scope, side } = data;
      if (kind !== "comment" && kind !== "suggestion" && kind !== "concern")
        throw new Error("Invalid note kind");
      if (scope === "file" || scope === "change") {
        fields("kind", "scope", "text");
        return { action: "add", kind, scope, text: text() };
      }
      fields("kind", "scope", "side", "start", "end", "text");
      if (scope !== "line" || (side !== "old" && side !== "new"))
        throw new Error("Invalid note scope");
      const start = integer(data.start, 16000),
        end = integer(data.end, 16000);
      if (!start || end < start || end - start >= 32) throw new Error("Invalid note range");
      return { action: "add", kind, scope, side, start, end, text: text() };
    }
    case "reply":
      fields("id", "text");
      return { action: "reply", id: handle(data.id), text: text() };
    case "edit":
      fields("id", "message", "text");
      return { action: "edit", id: handle(data.id), message: handle(data.message), text: text() };
    case "delete":
      fields("id", "message");
      return { action: "delete", id: handle(data.id), message: handle(data.message) };
    case "resolve": {
      fields("id", "resolved");
      if (typeof data.resolved !== "boolean") throw new Error("Invalid resolved state");
      return { action: "resolve", id: handle(data.id), resolved: data.resolved };
    }
    default:
      throw new Error("Unknown note operation");
  }
}
