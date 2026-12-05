import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The daemon's JS bundles and the standalone binary embed `@routstr/sdk`'s
 * pinned Enclava verifier, so redistributing them requires that verifier's MIT
 * license and third-party notices. One source of truth: the SDK package.
 */

const root = join(import.meta.dir, "../..");
const sdkNotices = join(root, "node_modules/@routstr/sdk/dist/enclava-verifier");
const builtNotices = [
  "dist/ENCLAVA-VERIFIER-LICENSE",
  "dist/ENCLAVA-VERIFIER-THIRD-PARTY-NOTICES.txt",
];

describe("bundled Enclava verifier notices", () => {
  test.skipIf(!existsSync(join(sdkNotices, "LICENSE")))(
    "the copy step ships the SDK verifier license and notices under explicit names",
    async () => {
      const destination = await mkdtemp(join(tmpdir(), "routstrd-notices-"));
      try {
        execFileSync(process.execPath, [join(root, "scripts/copy-enclava-notices.ts"), destination], {
          cwd: root,
          stdio: "pipe",
        });
        for (const [from, to] of [
          ["LICENSE", "ENCLAVA-VERIFIER-LICENSE"],
          ["THIRD-PARTY-NOTICES.txt", "ENCLAVA-VERIFIER-THIRD-PARTY-NOTICES.txt"],
        ] as const) {
          expect(readFileSync(join(destination, to))).toEqual(readFileSync(join(sdkNotices, from)));
        }
      } finally {
        await rm(destination, { recursive: true, force: true });
      }
    },
    30_000,
  );

  test.skipIf(!existsSync(join(root, builtNotices[0])))(
    "the published npm tarball carries both notices",
    () => {
      for (const file of builtNotices) expect(existsSync(join(root, file))).toBe(true);
      // `--dry-run` computes the real file list, including `files` from
      // package.json, without producing an archive.
      const [pack] = JSON.parse(
        execFileSync("npm", ["pack", "--dry-run", "--json"], { cwd: root, encoding: "utf8" }),
      ) as [{ files: { path: string }[] }];
      const paths = pack.files.map((file) => file.path);
      for (const file of builtNotices) expect(paths).toContain(file);
    },
    60_000,
  );
});
