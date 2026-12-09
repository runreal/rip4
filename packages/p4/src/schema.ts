// A small schema layer: one declaration per command output gives both the
// static TypeScript type and the runtime parser, so the two cannot drift apart.
// Field names stay exactly as the server sends them; only value types change.
//
// Tagged output is not formally specified by the vendor, so every schema here is
// an *observed* schema: test/conformance.ts runs each command against a pinned
// reference p4d in strict mode, where an undeclared field fails the test.
import type { TaggedRecord } from "./transport.ts";

export interface Field<T, Optional extends boolean = false> {
  parse(value: string): T;
  optional: Optional;
  /** Presence-only fields (`shelved`, `isMapped`) parse to a boolean. */
  flag?: true;
}

export const str: Field<string> = { parse: (value) => value, optional: false };
export const int: Field<number> = {
  parse(value) {
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed)) throw new Error(`not an integer: ${JSON.stringify(value)}`);
    return parsed;
  },
  optional: false,
};
/** Seconds since the epoch, as sent in tagged output. */
export const epoch: Field<Date> = {
  parse: (value) => new Date(int.parse(value) * 1000),
  optional: false,
};
/** Revision numbers; the server sends `none` for files that are not synced. */
export const rev: Field<number | "none"> = {
  parse: (value) => (value === "none" ? "none" : int.parse(value)),
  optional: false,
};
/** Changelist numbers; the default changelist is sent as `default`. */
export const changeRef: Field<number | "default"> = {
  parse: (value) => (value === "default" ? "default" : int.parse(value)),
  optional: false,
};
export const flag: Field<boolean> = { parse: () => true, optional: false, flag: true };
export const words: Field<string[]> = {
  parse: (value) => value.split(/\s+/).filter(Boolean),
  optional: false,
};

export function oneOf<const T extends string>(...values: T[]): Field<T | (string & {})> {
  // Unknown values are passed through: servers add states over releases, and a
  // client that throws on a new enum value is worse than one that shows it.
  void values;
  return { parse: (value) => value as T, optional: false };
}

export function opt<T>(field: Field<T, boolean>): Field<T, true> {
  return { ...field, optional: true };
}

type Fields = Record<string, Field<unknown, boolean>>;

export interface Schema<F extends Fields = Fields, L extends Record<string, Fields> = {}> {
  name: string;
  fields: F;
  /** Indexed field groups (`depotFile0`, `rev0`, ...) collected into arrays. */
  lists: L;
  /** @internal Precomputed required field names. */
  _required?: readonly string[];
  /** @internal Precomputed flag field names. */
  _flags?: readonly string[];
  /** @internal Precomputed list entries. */
  _lists?: readonly [string, Fields, readonly [string, Field<unknown, boolean>][]][];
}

export function schema<F extends Fields, L extends Record<string, Fields> = {}>(
  name: string,
  fields: F,
  lists?: L,
): Schema<F, L> {
  const nullFields = Object.assign(Object.create(null) as F, fields);
  const listMap = (lists ?? {}) as L;
  const required: string[] = [];
  const flags: string[] = [];
  for (const [key, field] of Object.entries(fields)) {
    if (field.flag) flags.push(key);
    else if (!field.optional) required.push(key);
  }
  return {
    name,
    fields: nullFields,
    lists: listMap,
    _required: required,
    _flags: flags,
    _lists: Object.entries(listMap).map(([listName, listFields]) => [
      listName,
      Object.assign(Object.create(null) as Fields, listFields),
      Object.entries(listFields),
    ]),
  };
}

type Simplify<T> = { [K in keyof T]: T[K] } & {};
type InferFields<F extends Fields> = Simplify<
  {
    [K in keyof F as F[K] extends Field<unknown, true> ? never : K]: F[K] extends Field<
      infer T,
      boolean
    >
      ? T
      : never;
  } & {
    [K in keyof F as F[K] extends Field<unknown, true> ? K : never]?: F[K] extends Field<
      infer T,
      boolean
    >
      ? T
      : never;
  }
>;
export type Infer<S> =
  S extends Schema<infer F, infer L>
    ? Simplify<InferFields<F> & { [K in keyof L]: InferFields<L[K]>[] }>
    : never;

export class SchemaError extends Error {}

const INDEXED = /^(.*?)(\d+)$/;

export function parse<S extends Schema<Fields, Record<string, Fields>>>(
  definition: S,
  record: TaggedRecord,
  options: { strict?: boolean } = {},
): Infer<S> {
  const out: Record<string, unknown> = {};
  const fieldsMap = definition.fields;
  const required = definition._required;
  const flags = definition._flags;
  const listEntries =
    definition._lists ??
    Object.entries(definition.lists).map(
      ([listName, listFields]) => [listName, listFields, Object.entries(listFields)] as const,
    );
  const strict = options.strict === true;
  let extras: string[] | undefined;

  for (const key in record) {
    const field = fieldsMap[key];
    if (field !== undefined) {
      try {
        out[key] = field.parse(record[key]!);
      } catch (error) {
        throw new SchemaError(`${definition.name}.${key}: ${(error as Error).message}`);
      }
    } else if (listEntries.length > 0 || strict) {
      (extras ??= []).push(key);
    }
  }

  if (flags) {
    for (let i = 0; i < flags.length; i++) {
      const key = flags[i]!;
      if (out[key] === undefined) out[key] = false;
    }
  }
  if (required) {
    for (let i = 0; i < required.length; i++) {
      const key = required[i]!;
      if (out[key] === undefined) throw new SchemaError(`${definition.name}: missing field ${key}`);
    }
  } else {
    for (const [key, field] of Object.entries(fieldsMap)) {
      if (out[key] !== undefined) continue;
      if (field.flag) out[key] = false;
      else if (!field.optional) throw new SchemaError(`${definition.name}: missing field ${key}`);
    }
  }

  let listSeen: Set<string> | undefined;
  if (listEntries.length > 0) {
    for (let i = 0; i < listEntries.length; i++) {
      const [listName, fields, listFieldEntries] = listEntries[i]!;
      if (!extras) {
        out[listName] = [];
        continue;
      }
      const rows: Record<string, unknown>[] = [];
      for (let j = 0; j < extras.length; j++) {
        const key = extras[j]!;
        if (listSeen?.has(key)) continue;
        const last = key.charCodeAt(key.length - 1);
        if (last < 48 || last > 57) continue;
        const match = INDEXED.exec(key);
        if (!match) continue;
        const field = fields[match[1]!];
        if (!field) continue;
        (listSeen ??= new Set()).add(key);
        const index = Number(match[2]);
        (rows[index] ??= {})[match[1]!] = field.parse(record[key]!);
      }
      for (let r = 0; r < rows.length; r++) {
        const row = rows[r];
        if (!row) throw new SchemaError(`${definition.name}.${listName}: sparse index`);
        for (let f = 0; f < listFieldEntries.length; f++) {
          const [key, field] = listFieldEntries[f]!;
          if (key in row) continue;
          if (field.flag) row[key] = false;
          else if (!field.optional)
            throw new SchemaError(`${definition.name}.${listName}: missing field ${key}`);
        }
      }
      out[listName] = rows;
    }
  }

  if (strict && extras) {
    const unknown: string[] = [];
    for (let i = 0; i < extras.length; i++) {
      const key = extras[i]!;
      if (!listSeen?.has(key)) unknown.push(key);
    }
    if (unknown.length > 0) {
      throw new SchemaError(`${definition.name}: undeclared field(s) ${unknown.join(", ")}`);
    }
  }
  return out as Infer<S>;
}
