// Session host entry point. The compiled binary reaches it as `rip4 host [--probe]`;
// otherwise it runs as `node --disable-warning=ExperimentalWarning host-main.{ts,js} [--probe]`.
// `--probe` loads libp4x, prints its ABI version and exits (status 3 if it cannot load).
if (process.argv.slice(2).includes("--probe")) {
  try {
    // The import loads the ffi-rs addon, which can fail like the library itself.
    const { probeLibrary } = await import("./ffi-transport.ts");
    console.log(`libp4x ABI ${probeLibrary()}`);
  } catch (error) {
    console.error(`rip4 native load: ${(error as Error).message}`);
    process.exitCode = 3;
  }
} else {
  await import("./sidecar-main.ts");
}

export {};
