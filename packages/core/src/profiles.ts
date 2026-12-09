import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { JsonStore, type StoredDocument } from "./json-store.ts";

export interface Profile {
  id: string;
  name: string;
  port: string;
  user: string;
  client?: string;
  charset?: string;
  /** An approved Swarm binding; `caFile` is a PEM file of a private certificate authority. */
  swarm?: { url: string; port: string; user: string; caFile?: string };
}
export type ProfileInput = Omit<Profile, "id">;
export interface SavedProfiles {
  profiles: Profile[];
  active?: string;
}
export function profilesPath(env = process.env): string {
  return join(
    env.RIP4_CONFIG_DIR ?? join(env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "rip4"),
    "connections.json",
  );
}
function validate(input: unknown): Profile {
  if (!input || typeof input !== "object") throw new Error("Invalid rip4 connection profile");
  const { id, name, port, user, client, charset, swarm } = input as Record<string, unknown>;
  function required(value: unknown): string {
    if (typeof value !== "string" || !value.trim() || /[\0\r\n]/.test(value))
      throw new Error("Connection name, server and user must be provided");
    return value.trim();
  }
  const binding =
    swarm && typeof swarm === "object" ? (swarm as Record<string, unknown>) : undefined;
  return {
    ...(binding
      ? {
          swarm: {
            url: required(binding.url),
            port: required(binding.port),
            user: required(binding.user),
            ...(binding.caFile !== undefined ? { caFile: required(binding.caFile) } : {}),
          },
        }
      : {}),
    id: required(id),
    name: required(name),
    port: required(port),
    user: required(user),
    ...(client ? { client: required(client) } : {}),
    ...(charset ? { charset: required(charset) } : {}),
  };
}

export class ProfileStore {
  private readonly store: JsonStore<SavedProfiles>;
  constructor(readonly path = profilesPath()) {
    this.store = new JsonStore<SavedProfiles>({
      path,
      version: 1,
      label: "Connection settings",
      parse: (data) => {
        if (!Array.isArray(data.profiles)) throw new Error("Connection profiles must be a list");
        const profiles = data.profiles.map(validate);
        return {
          profiles,
          ...(profiles.some((p) => p.id === data.active) ? { active: data.active as string } : {}),
        };
      },
      empty: () => ({ profiles: [] }),
      // Saved connections from a newer rip4 are never set aside or overwritten.
      otherVersion: "refuse",
      maxBytes: 1024 * 1024,
    });
  }

  /** Files set aside because they could not be read (kept next to the original). */
  get quarantined(): readonly string[] {
    return this.store.quarantined;
  }
  /** The stored document, for notices about files set aside. */
  get storage(): StoredDocument {
    return this.store;
  }

  read(): Promise<SavedProfiles> {
    return this.store.read();
  }

  private change<T>(mutate: (store: SavedProfiles) => T): Promise<T> {
    return this.store.update(mutate);
  }

  save(input: ProfileInput, id: string = randomUUID()): Promise<Profile> {
    const profile = validate({ ...input, id });
    return this.change((data) => {
      const existing = data.profiles.findIndex((p) => p.id === id);
      if (existing < 0) data.profiles.push(profile);
      else data.profiles[existing] = profile;
      return profile;
    });
  }

  remove(id: string): Promise<void> {
    return this.change((data) => {
      data.profiles = data.profiles.filter((p) => p.id !== id);
      if (data.active === id) delete data.active;
    });
  }

  setSwarm(
    id: string,
    expected: { port: string; user: string },
    url?: string,
    caFile?: string,
  ): Promise<void> {
    return this.change((data) => {
      const profile = data.profiles.find((p) => p.id === id);
      if (!profile || profile.port !== expected.port || profile.user !== expected.user)
        throw new Error("The saved connection changed; reconnect before configuring Swarm");
      if (url)
        profile.swarm = {
          url,
          port: expected.port,
          user: expected.user,
          ...(caFile ? { caFile } : {}),
        };
      else delete profile.swarm;
    });
  }

  select(id?: string): Promise<void> {
    return this.change((data) => {
      if (id && data.profiles.some((p) => p.id === id)) data.active = id;
      else delete data.active;
    });
  }
}
