import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { runRig } from "./rig.ts";
import { realTimers, type Timers } from "../shared/timers.ts";

export async function codexDelegationProfile(rigDir: string, timers: Timers = realTimers, run: typeof runRig = runRig): Promise<string | undefined> {
  let contents: string;
  try { contents = readFileSync(join(rigDir, "state.json"), "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const { paths } = JSON.parse(contents);
  if (typeof paths?.repo !== "string" || !isAbsolute(paths.repo)) throw new Error("Missing installed RAF repository path");
  const python = process.platform === "win32" ? ["py", "-3"] : ["python3"];
  const script = join(paths.repo, "features", "codex", "tools", "chief-delegation.py");
  // Loading an installed local profile has the same startup budget as a Codex transport request.
  const cancellation = new AbortController();
  const timer = timers.setTimer(() => cancellation.abort(), 30_000);
  try {
    const result = await run({ argv: [...python, "-I", script, "profile", "--rig-dir", rigDir], verbatim: false }, cancellation.signal);
    if (result.code !== 0 || !result.stdout.trim()) throw new Error("Could not load the installed RAF delegation profile");
    return result.stdout.trim();
  } finally { timers.clearTimer(timer); }
}
