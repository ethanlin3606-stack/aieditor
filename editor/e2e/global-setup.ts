import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = ["gaps.mp4", "noaudio.mp4", "long40.mp4", "background.mp4"];

/**
 * Generates the ffmpeg fixtures when any is missing (they are not committed).
 * long60.mp4 only for @slow runs; speech.mp4 (needs espeak-ng) only for @realmodel runs.
 */
export default function globalSetup() {
  const asked = (tag: string) => process.argv.some((a) => a.includes(tag));
  const extras = [...(asked("@slow") ? ["long60"] : []), ...(asked("@realmodel") ? ["speech"] : [])];
  const wanted = [...FIXTURES, ...extras.map((e) => `${e}.mp4`)];
  if (wanted.every((f) => existsSync(join(here, "fixtures", f)))) return;
  execFileSync("bash", [join(here, "..", "scripts", "make-fixtures.sh"), ...extras], { stdio: "inherit" });
}
