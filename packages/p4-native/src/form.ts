// P4API takes `-i` input as spec-form text, while the typed layer speaks tagged
// fields (`View0`, `View1`, ...). This renders the public form syntax:
// `Field:` followed by tab-indented lines.
import { encodeField, type CodePage, type TaggedRecord } from "@rip4/p4";

/** Each value of a field is one unit: a list has several, a text may span lines. */
function formFields(fields: TaggedRecord): [name: string, values: string[]][] {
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
    else values.get(name)!.push(value.replace(/\n$/, ""));
  }
  return order.map((name) => [name, values.get(name)!.filter((value) => value !== undefined)]);
}

export const formatForm = (fields: TaggedRecord): string => encodeForm(fields).toString();

/** The form as the server reads it, with names in the connection's code page. */
export function encodeForm(fields: TaggedRecord, page?: CodePage): Buffer {
  const parts: Uint8Array[] = [];
  for (const [name, values] of formFields(fields)) {
    parts.push(Buffer.from(`${parts.length ? "\n" : ""}${name}:\n`));
    values.forEach((value, at) => {
      parts.push(Buffer.from(at ? "\n\t" : "\t"));
      // A line feed is never part of a longer character, in any code page.
      const bytes = Buffer.from(encodeField(name, value, page));
      let start = 0;
      for (let end = bytes.indexOf(10); end >= 0; end = bytes.indexOf(10, start)) {
        parts.push(bytes.subarray(start, end), Buffer.from("\n\t"));
        start = end + 1;
      }
      parts.push(bytes.subarray(start));
    });
    parts.push(Buffer.from("\n"));
  }
  return Buffer.concat(parts);
}
