import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = ["gaps.mp4", "noaudio.mp4", "long40.mp4"];

/** Generates the ffmpeg fixtures when any is missing (they are not committed). */
export default function globalSetup() {
  if (FIXTURES.every((f) => existsSync(join(here, "fixtures", f)))) return;
  execFileSync("bash", [join(here, "..", "scripts", "make-fixtures.sh")], { stdio: "inherit" });
}
