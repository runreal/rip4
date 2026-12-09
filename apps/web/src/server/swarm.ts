import { randomUUID } from "node:crypto";
import { readSwarmCa, type ShellController, type SwarmReply, type SwarmWatch } from "@rip4/core";
import { boundedTool } from "../shared/envelope.ts";
import * as v from "./validate.ts";

/** The decisions behind a tab's Swarm requests; the server asks them in the tab. */
export interface SwarmNative {
  /** A native confirmation; true when the user accepted. */
  approve(message: string, detail: string, accept: string): Promise<boolean>;
  /** A native file dialog for a PEM certificate; the chosen path, or undefined. */
  chooseCa(): Promise<string | undefined>;
  openExternal(url: string): Promise<void>;
  /** False once the window is gone. */
  alive(): boolean;
}

const CA_UNREADABLE = "The chosen certificate file";

/**
 * One window's Swarm requests. Core validates every review request; this
 * layer adds what only main may decide: native approval of a server, of a
 * publish and of a browser hand-off, and the private CA as a handle. The
 * renderer never sees or names the CA path (R14-13): it receives an opaque
 * handle from `choose-ca` and sends it back with `configure`.
 */
export class SwarmRequests {
  private ca: { id: string; path: string; source: unknown } | undefined;
  constructor(
    private readonly shell: ShellController,
    private readonly native: SwarmNative,
  ) {}

  /** Never the CA path in a reply or an error. */
  private scrub(error: unknown): never {
    const path = this.ca?.path;
    if (path && error instanceof Error && error.message.includes(path))
      throw new Error(error.message.split(path).join(CA_UNREADABLE));
    throw error;
  }

  async call(op: unknown, data: unknown): Promise<SwarmReply & { ca?: string }> {
    boundedTool(op, data);
    try {
      return await this.run(op as string, data);
    } catch (error) {
      this.scrub(error);
    }
  }

  private async run(action: string, data: Record<string, unknown>) {
    const shell = this.shell;
    const connection = shell.activeConnectionContext?.source;
    const proveScope = () => {
      if (!this.native.alive() || connection !== shell.activeConnectionContext?.source)
        throw new Error("Perforce connection changed during confirmation");
    };
    const approve = async (message: string, detail: string, accept: string) => {
      const accepted = await this.native.approve(message, detail, accept);
      proveScope();
      if (!accepted) throw new Error("Swarm request cancelled");
    };
    if (action === "choose-ca") {
      if (Object.keys(data).length) throw new Error("Invalid Swarm configuration request");
      if (!connection) throw new Error("Connect to Perforce first");
      const path = await this.native.chooseCa();
      proveScope();
      if (!path) return {};
      // Checked now, so a wrong file is reported before the server is approved.
      await readSwarmCa(path).catch(() => {
        throw new Error("The chosen file is not a readable PEM certificate file of at most 1 MiB");
      });
      this.ca = { id: randomUUID(), path, source: connection };
      return { ca: this.ca.id };
    }
    if (action === "configure") {
      const keys = Object.keys(data);
      if (
        typeof data.url !== "string" ||
        !keys.includes("url") ||
        keys.some((key) => key !== "url" && key !== "ca")
      )
        throw new Error("Invalid Swarm configuration");
      let caFile: string | undefined;
      if (data.ca !== undefined) {
        const id = v.handle(data.ca);
        if (this.ca?.id !== id || this.ca.source !== connection)
          throw new Error("Choose the certificate file again");
        caFile = this.ca.path;
      }
      const url = shell.requireSwarm().approvedUrl(data.url);
      await approve(
        "Allow this Swarm server to receive a Perforce ticket valid from any host? You will be asked for your Perforce password to issue it; it is kept in memory only.",
        caFile ? `${url}\n\nTrusting the private certificate authority in:\n${caFile}` : url,
        "Approve Swarm server",
      );
      await shell.requireSwarm().configure(url, caFile ? { caFile } : {});
      return {};
    }
    if (action === "watch") {
      // Core validates the target and owns the one background refresh (R14-7).
      shell.swarm?.watch(Object.keys(data).length ? (data as unknown as SwarmWatch) : undefined);
      return {};
    }
    if (action === "disable" || action === "suggest") {
      if (Object.keys(data).length) throw new Error("Invalid Swarm configuration request");
      if (action === "disable") await shell.swarm?.disable();
      else await shell.swarm?.suggest();
      return {};
    }
    if (action === "publish") {
      const preview = shell.requireSwarm().publishPreview(data);
      await approve(
        `Publish this local note to ${preview.destination}?`,
        preview.note,
        "Publish one note",
      );
    }
    const reply = await shell.requireSwarm().call(action, data);
    if (action === "web" && reply.web) {
      proveScope();
      await this.native.openExternal(reply.web);
      return {};
    }
    // A note label is a one-line summary (the confirmation shows the whole note); file
    // labels are whole depot paths so that two files never look the same.
    return {
      ...reply,
      ...(reply.notes
        ? { notes: reply.notes.map((note) => ({ ...note, label: note.label.slice(0, 160) })) }
        : {}),
    };
  }
}
