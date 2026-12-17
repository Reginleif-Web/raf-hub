import { realpathSync } from "fs";
import { join, relative, resolve } from "path";
import { isInside } from "./config.ts";

// Folders and files of version control, agent homes and credentials. A file under one of them is never attached,
// whatever the engineer asks for and wherever the folder is.
const SECRET_PARTS = [".git", ".codex", ".claude", ".aws", ".ssh"];
const isSecretPart = (part: string): boolean => {
  const name = part.toLowerCase();
  return SECRET_PARTS.includes(name) || name === ".env" || name.startsWith(".env.");
};

const real = (path: string): string => {
  try { return realpathSync(path); } catch { return resolve(path); }
};
const parts = (path: string): string[] => path.split(/[\\/]+/).filter(Boolean);

export type AttachmentRefusal = "state" | "secret";

/**
 * The one rule of what the chief engineer may attach to the topic, the same for the Claude plugin and for Codex: any
 * file the session's process can read, except the hub's own state files and secret-like files. The path is resolved
 * through links first, so a link with an innocent name cannot lead to either; the file the owner sent
 * (stateDir/inbox) may always go back.
 */
export function attachmentRefusal(path: string, rule: { cwd: string; stateDir: string }): AttachmentRefusal | undefined {
  const state = real(rule.stateDir);
  const actual = real(path);
  if (isInside(join(state, "inbox"), actual)) return undefined;
  if (isInside(state, actual)) return "state";
  // The folders above the project are the machine's business; the project's own and the file's are checked.
  const roots = [real(rule.cwd), resolve(rule.cwd)];
  const below = (file: string): string[] => {
    const root = roots.find(candidate => isInside(candidate, file));
    return parts(root ? relative(root, file) : file);
  };
  return [actual, resolve(path)].some(file => below(file).some(isSecretPart)) ? "secret" : undefined;
}

export const attachmentRefusalText = (refusal: AttachmentRefusal): string =>
  refusal === "state" ? "refusing to send telegram-hub state files" : "refusing to send secret files (.git, .env, keys and credentials)";
