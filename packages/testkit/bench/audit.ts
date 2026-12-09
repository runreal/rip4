import type { Transport } from "../../p4/src/index.ts";

export class CommandAudit {
  private phase = "setup";
  private readonly phases = new Map<string, { count: number; commands: Record<string, number> }>();
  phaseIs(phase: string) {
    this.phase = phase;
  }
  reset() {
    this.phases.clear();
  }
  snapshot() {
    return Object.fromEntries(this.phases);
  }
  transport(base: Transport): Transport {
    return {
      kind: base.kind,
      persistent: base.persistent,
      with: (settings) => this.transport(base.with(settings)),
      close: () => base.close(),
      run: (command, args, options) => {
        const phase = this.phases.get(this.phase) ?? { count: 0, commands: {} };
        // Intent-level names only. Never log argv, credentials, paths or p4 output.
        const kind = command === "sync" && args.includes("-N") ? "sync estimate" : command;
        phase.count++;
        phase.commands[kind] = (phase.commands[kind] ?? 0) + 1;
        this.phases.set(this.phase, phase);
        return base.run(command, args, options);
      },
    };
  }
}
