/**
 * Copy the bundled Enclava verifier's notices next to the built artifacts.
 *
 * The daemon's JS bundles inline `@routstr/sdk`'s pinned verifier (JS + WASM),
 * and the standalone binary embeds the same bundle. Redistributing that code
 * requires its MIT license and third-party notices, so both the npm tarball and
 * the release archives ship them under unambiguous names.
 *
 * One source of truth: the files the SDK publishes. A missing directory means
 * the installed SDK predates the bundled verifier, and a release that silently
 * omitted the notices would be a licensing defect -- fail instead.
 */
import { copyFile, mkdir } from "node:fs/promises";

const source = "node_modules/@routstr/sdk/dist/enclava-verifier";
const destination = process.argv[2] ?? "dist";

export const ENCLAVA_NOTICES = {
  LICENSE: "ENCLAVA-VERIFIER-LICENSE",
  "THIRD-PARTY-NOTICES.txt": "ENCLAVA-VERIFIER-THIRD-PARTY-NOTICES.txt",
} as const;

await mkdir(destination, { recursive: true });
for (const [from, to] of Object.entries(ENCLAVA_NOTICES)) {
  try {
    await copyFile(`${source}/${from}`, `${destination}/${to}`);
  } catch (error) {
    throw new Error(
      `Cannot copy the bundled Enclava verifier notice ${source}/${from}. ` +
        "Install an @routstr/sdk release that bundles the verifier before building.",
      { cause: error },
    );
  }
}
console.log(`Copied Enclava verifier notices to ${destination}/`);
