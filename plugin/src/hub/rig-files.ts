import { existsSync, lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "fs";
import { join } from "path";

// What the data-home rule needs from the disk; a test passes a fake.
export type HomePorts = {
  exists(path: string): boolean;
  // True when the path is itself a link or junction (not a real folder).
  isLink(path: string): boolean;
  // True when the path is a regular file.
  isFile(path: string): boolean;
  readText(path: string): string;
};

export const nodeHomePorts: HomePorts = {
  exists: existsSync,
  isLink: (path) => { try { return lstatSync(path).isSymbolicLink(); } catch { return false; } },
  isFile: (path) => { try { return statSync(path).isFile(); } catch { return false; } },
  readText: (path) => readFileSync(path, "utf8"),
};

// The note rig writes into ~/.raf when it moves the data (migration.json): true when it is valid and records no finished
// bridge (`bridge: null`). Checks the fields the rule reads, as rig's readMarker does (src/data-home.ts).
function bridgeIsPending(ports: HomePorts, raf: string): boolean {
  let value: unknown;
  try {
    value = JSON.parse(ports.readText(join(raf, "migration.json")));
  } catch {
    return false;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const note = value as Record<string, unknown>;
  return note.version === 1 && typeof note.movedAt === "string" && note.bridge === null;
}

// The data directory of raf, by the same rule as rig's resolveDataRoot (src/data-home.ts): every file of the hub
// (events.jsonl, hub-ready.json, hub-restarting.json, terminals/) lives under the directory this returns, and it must be
// the one rig uses, or events and terminals split between two folders.
// - no ~/.raf: the old ~/.agent-rig when it exists, else ~/.raf (a fresh machine);
// - ~/.raf exists and ~/.agent-rig is a link, missing or a file: ~/.raf (bridged);
// - ~/.raf exists and ~/.agent-rig is still a real folder: while ~/.raf has the migration note with `bridge: null` the
//   bridge is pending and the live home stays ~/.agent-rig; anything else: ~/.raf.
export function resolveRigDir(home: string, ports: HomePorts = nodeHomePorts): string {
  const raf = join(home, ".raf");
  const legacy = join(home, ".agent-rig");
  if (!ports.exists(raf)) return ports.exists(legacy) ? legacy : raf;
  if (ports.isLink(legacy) || !ports.exists(legacy) || ports.isFile(legacy)) return raf;
  return bridgeIsPending(ports, raf) ? legacy : raf;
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
