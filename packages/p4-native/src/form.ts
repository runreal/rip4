// P4API takes `-i` input as spec-form text, while the typed layer speaks tagged
// fields (`View0`, `View1`, ...). This renders the public form syntax:
// `Field:` followed by tab-indented lines.
import type { TaggedRecord } from "@rip4/p4";

export function formatForm(fields: TaggedRecord): string {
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
  return order
    .map(
      (name) =>
        `${name}:\n${values
          .get(name)!
          .filter((line) => line !== undefined)
          .map((line) => `\t${line}`)
          .join("\n")}\n`,
    )
    .join("\n");
}
