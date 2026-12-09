import { expect, test } from "vite-plus/test";
import { mkdir, realpath, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { P4, fileIdentity } from "@rip4/p4";
import { ReviewSession } from "@rip4/review";
import { LabServer, seed } from "@rip4/testkit";
import { openTestHost } from "../../p4-native/test/fixture-host.ts";
import { FileService, MAX_IMAGE_INPUT, canonicalRaster, loadReviewRaster } from "../src/index.ts";

const signal = new AbortController().signal;
const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
function chunk(type: string, data: Uint8Array) {
  const result = Buffer.alloc(data.length + 12);
  result.writeUInt32BE(data.length);
  result.write(type, 4);
  result.set(data, 8);
  result.writeUInt32BE(crc32(result.subarray(4, 8 + data.length)), 8 + data.length);
  return result;
}
function png(
  red: number,
  options: { width?: number; height?: number; scan?: Buffer; ancillary?: Buffer } = {},
) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(options.width ?? 1);
  header.writeUInt32BE(options.height ?? 1, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    signature,
    chunk("IHDR", header),
    ...(options.ancillary ? [options.ancillary] : []),
    chunk("IDAT", deflateSync(options.scan ?? Buffer.from([0, red, 64, 128, 255]))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

test("texture-sized PNGs preview: wider than 2048 pixels and over a megapixel", async () => {
  const width = 3000,
    height = 400;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 4, 0x7f)]);
  const scan = Buffer.concat(Array.from({ length: height }, () => row));
  const image = png(0, { width, height, scan });
  expect(image.length).toBeLessThan(768 * 1024);
  expect(await canonicalRaster(image, signal)).toMatchObject({ width, height });
});

test("static PNG preview strips metadata, checks CRC and refuses SVG, oversized or animated input", async () => {
  const metadata = chunk("tEXt", Buffer.from("Comment\0private metadata"));
  const image = png(255, { ancillary: metadata });
  const clean = await canonicalRaster(image, signal);
  expect(clean).toMatchObject({ mime: "image/png", width: 1, height: 1 });
  expect(Buffer.from(clean.base64, "base64").includes("private metadata")).toBe(false);
  expect(await canonicalRaster(Buffer.from(clean.base64, "base64"))).toEqual(clean);
  const bad = Buffer.from(image);
  bad[41] = bad[41]! ^ 1;
  await expect(canonicalRaster(bad)).rejects.toThrow("checksum");
  await expect(canonicalRaster(Buffer.from("<svg/>"))).rejects.toThrow("Only static PNG");
  await expect(canonicalRaster(Buffer.alloc(MAX_IMAGE_INPUT + 1))).rejects.toThrow("input budget");
  await expect(canonicalRaster(png(255, { width: 4097, height: 4097 }))).rejects.toThrow(
    "16 megapixels",
  );
  await expect(canonicalRaster(png(255, { width: 8193, height: 1 }))).rejects.toThrow("dimensions");
  await expect(canonicalRaster(png(255, { scan: Buffer.alloc(1024 * 1024) }))).rejects.toThrow();
  await expect(canonicalRaster(png(255, { scan: Buffer.from([5, 0, 0, 0, 0]) }))).rejects.toThrow(
    "filter",
  );
  await expect(
    canonicalRaster(png(255, { ancillary: chunk("acTL", Buffer.alloc(8)) })),
  ).rejects.toThrow("Animated");
  await expect(canonicalRaster(Buffer.concat([image, Buffer.from("tail")]))).rejects.toThrow(
    "layout",
  );
});

test("official native host provides exact paired images and vetted mapped files only", async () => {
  const lab = await LabServer.start();
  let p4: P4 | undefined;
  try {
    await seed(lab);
    const client = "dev-main",
      user = "dev",
      cwd = lab.workspaceRoot(client);
    const ws = { client, Root: cwd };
    const canonical = await realpath(cwd);
    p4 = new P4(openTestHost({ port: lab.p4port, client, user, cwd, env: lab.env() }));
    const image = fileIdentity({ depotFile: "//depot/media12/shot.png" });
    const directory = join(cwd, "media12");
    const path = join(directory, "shot.png");
    await mkdir(directory);
    await writeFile(path, png(0));
    const original = await p4.createChange("desktop image baseline");
    const stock = (args: string[]) => lab.p4(args, { client, user, cwd });
    await stock(["add", "-t", "binary", "-c", String(original), "media12/shot.png"]);
    await p4.submit(original);
    const next = await p4.createChange("desktop image change");
    await stock(["edit", "-c", String(next), "media12/shot.png"]);
    await writeFile(path, png(255));
    const options = { root: cwd, server: lab.p4port };
    const pending = await ReviewSession.open(
      p4,
      { kind: "pending", change: next },
      options,
      signal,
    );
    const expected = {
      before: await canonicalRaster(png(0)),
      after: await canonicalRaster(png(255)),
    };
    await expect(loadReviewRaster(pending, image.key, signal)).rejects.toThrow("approved");
    await expect(loadReviewRaster(pending, image.key, signal, canonical)).resolves.toEqual(
      expected,
    );
    await expect(
      pending.restrictLocalRoot(await realpath(lab.workspaceRoot("dev-feature")), signal),
    ).rejects.toThrow("root differs");
    const approved = await pending.restrictLocalRoot(canonical, signal);
    await expect(loadReviewRaster(approved, image.key, signal)).resolves.toEqual(expected);
    await stock(["shelve", "-c", String(next)]);
    const shelf = await ReviewSession.open(p4, { kind: "shelved", change: next }, options, signal);
    await expect(loadReviewRaster(shelf, image.key, signal)).resolves.toEqual(expected);
    const service = new FileService(p4, user);
    await expect(service.desktopPath(ws, image, signal)).resolves.toBe(
      join(canonical, "media12", "shot.png"),
    );
    await expect(
      service.desktopPath({ ...ws, Root: lab.workspaceRoot("dev-feature") }, image, signal),
    ).rejects.toThrow("root differs");
    if (process.platform !== "win32") {
      await unlink(path);
      await symlink(join(cwd, "README.md"), path);
      await expect(service.desktopPath(ws, image, signal)).rejects.toThrow("Symlink");
      await expect(loadReviewRaster(pending, image.key, signal, canonical)).rejects.toThrow(
        "Symlink",
      );
    }
  } finally {
    await p4?.close();
    await lab.stop();
  }
}, 20_000);

test("desktop raster converts bounded uncompressed BMP and refuses alternative encodings", async () => {
  const bitmap = Buffer.alloc(58);
  bitmap.write("BM");
  bitmap.writeUInt32LE(58, 2);
  bitmap.writeUInt32LE(54, 10);
  bitmap.writeUInt32LE(40, 14);
  bitmap.writeInt32LE(1, 18);
  bitmap.writeInt32LE(1, 22);
  bitmap.writeUInt16LE(1, 26);
  bitmap.writeUInt16LE(24, 28);
  bitmap.set([30, 40, 90, 0], 54);
  const prepared = await canonicalRaster(bitmap);
  expect(prepared).toMatchObject({ width: 1, height: 1, mime: "image/png" });
  expect(Buffer.from(prepared.base64, "base64").subarray(0, 8).toString("hex")).toBe(
    "89504e470d0a1a0a",
  );
  bitmap.writeUInt32LE(1, 30);
  await expect(canonicalRaster(bitmap)).rejects.toThrow(/BMP/);
});
