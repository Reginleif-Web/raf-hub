import { existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "fs";
import { join } from "path";

// The data directory of raf: ~/.raf if it exists, else the old ~/.agent-rig. Every file of the hub
// (events.jsonl, hub-ready.json, hub-restarting.json, terminals/) lives under the directory this returns.
export function resolveRigDir(home: string, exists: (path: string) => boolean = existsSync): string {
  const next = join(home, ".raf");
  return exists(next) ? next : join(home, ".agent-rig");
}

export type RigFile = "events.offset" | "hub-restarting.json" | "hub-ready.json";

// mkdtemp fails when rig's directory is absent; it never creates that directory.
export function writeRigFile(dir: string, name: RigFile, content: string): void {
  const temporary = mkdtempSync(join(dir, ".hub-"));
  try {
    const file = join(temporary, name);
    writeFileSync(file, content, "utf8");
    renameSync(file, join(dir, name));
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}
