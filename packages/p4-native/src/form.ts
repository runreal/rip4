// P4API takes `-i` input as spec-form text, while the typed layer speaks tagged
// fields (`View0`, `View1`, ...). This renders the public form syntax:
// `Field:` followed by tab-indented lines.
import { encodeField, type CodePage, type TaggedRecord } from "@rip4/p4";

function formFields(fields: TaggedRecord): [name: string, lines: string[]][] {
  const order: string[] = [];
  const values = new Map<string, string[]>();
  for (const [key, value] of Object.entries(fields)) {
    const indexed = /^(.*?)(\d+)$/.exec(key);
    const name = indexed ? indexed[1]! : key;
    if (!values.has(name)) {
      values.set(name, []);
      order.push(name);
    }
    if (indexed) values.get(name)![Number(indexed[2])] = value;
    else values.get(name)!.push(...value.replace(/\n$/, "").split("\n"));
  }
  return order.map((name) => [name, values.get(name)!.filter((line) => line !== undefined)]);
}

export const formatForm = (fields: TaggedRecord): string =>
  formFields(fields)
    .map(([name, lines]) => `${name}:\n${lines.map((line) => `\t${line}`).join("\n")}\n`)
    .join("\n");

/** The form as the server reads it: `formatForm`, with paths in the connection's code page. */
export function encodeForm(fields: TaggedRecord, page?: CodePage): Buffer {
  if (!page) return Buffer.from(formatForm(fields));
  return Buffer.concat(
    formFields(fields).flatMap(([name, lines], i) => [
      Buffer.from(`${i ? "\n" : ""}${name}:\n`),
      ...lines.flatMap((line, at) => [
        Buffer.from(at ? "\n\t" : "\t"),
        encodeField(name, line, page),
      ]),
      Buffer.from("\n"),
    ]),
  );
}
