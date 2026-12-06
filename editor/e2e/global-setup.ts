import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = ["gaps.mp4", "noaudio.mp4", "long40.mp4"];

/** Generates the ffmpeg fixtures when any is missing (they are not committed). long60.mp4 only for @slow runs. */
export default function globalSetup() {
  const slow = process.argv.some((a) => a.includes("@slow"));
  const wanted = slow ? [...FIXTURES, "long60.mp4"] : FIXTURES;
  if (wanted.every((f) => existsSync(join(here, "fixtures", f)))) return;
  execFileSync("bash", [join(here, "..", "scripts", "make-fixtures.sh"), ...(slow ? ["long60"] : [])], { stdio: "inherit" });
}
