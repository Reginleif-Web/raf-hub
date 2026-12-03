import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { findRig, rigAction } from "../src/hub/rig.ts";
import { type HomePorts, resolveRigDir } from "../src/hub/rig-files.ts";
import { en } from "../src/shared/i18n/en.ts";
import { ru } from "../src/shared/i18n/ru.ts";
import { platformFor } from "../src/shared/platform.ts";

describe("the data directory of raf", () => {
  const home = join("/home", "test");
  const raf = join(home, ".raf");
  const legacy = join(home, ".agent-rig");
  const note = (bridge: unknown) => JSON.stringify({ version: 1, movedAt: "t", bridge });
  const ports = (o: { raf?: boolean; legacy?: boolean; link?: boolean; text?: string }): HomePorts => ({
    exists: path => (path === raf && !!o.raf) || (path === legacy && !!o.legacy),
    isLink: path => path === legacy && !!o.link,
    isFile: () => false,
    readText: path => { if (path === join(raf, "migration.json") && o.text !== undefined) return o.text; throw new Error("missing"); },
  });
  test("legacy only: ~/.agent-rig", () => {
    expect(resolveRigDir(home, ports({ legacy: true }))).toBe(legacy);
  });
  test("neither exists: ~/.raf (fresh machine)", () => {
    expect(resolveRigDir(home, ports({}))).toBe(raf);
  });
  test("pending bridge: ~/.raf with bridge null and a real ~/.agent-rig keeps ~/.agent-rig", () => {
    expect(resolveRigDir(home, ports({ raf: true, legacy: true, text: note(null) }))).toBe(legacy);
  });
  test("bridged: ~/.agent-rig is a link, ~/.raf wins even when the note says pending", () => {
    expect(resolveRigDir(home, ports({ raf: true, legacy: true, link: true, text: note(null) }))).toBe(raf);
  });
  test("a finished bridge note, a missing or unreadable note, or no ~/.agent-rig: ~/.raf", () => {
    expect(resolveRigDir(home, ports({ raf: true, legacy: true, text: note({ backup: "b", at: "t" }) }))).toBe(raf);
    expect(resolveRigDir(home, ports({ raf: true, legacy: true }))).toBe(raf);
    expect(resolveRigDir(home, ports({ raf: true, legacy: true, text: "{" }))).toBe(raf);
    expect(resolveRigDir(home, ports({ raf: true }))).toBe(raf);
  });
  test("on a real disk: legacy only, pending, and a junction", () => {
    const dir = mkdtempSync(join(tmpdir(), "rig-home-"));
    try {
      mkdirSync(join(dir, ".agent-rig"));
      expect(resolveRigDir(dir)).toBe(join(dir, ".agent-rig"));
      mkdirSync(join(dir, ".raf"));
      writeFileSync(join(dir, ".raf", "migration.json"), note(null));
      expect(resolveRigDir(dir)).toBe(join(dir, ".agent-rig"));
      rmSync(join(dir, ".agent-rig"), { recursive: true });
      symlinkSync(join(dir, ".raf"), join(dir, ".agent-rig"), "junction");
      expect(resolveRigDir(dir)).toBe(join(dir, ".raf"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("finding the command", () => {
  test("raf.cmd is preferred on Windows, PATH before ~/.local/bin", () => {
    const seen: string[] = [];
    const win = platformFor("win32");
    const found = findRig(win, "C:\\home", name => { seen.push(name); return name.endsWith("raf.cmd") && name !== "raf.cmd" ? name : null; });
    expect(seen).toEqual(["raf.cmd", win.join("C:\\home", ".local", "bin", "raf.cmd")]);
    expect(found).toBe(win.join("C:\\home", ".local", "bin", "raf.cmd"));
  });
  test("rig.cmd is used only when raf.cmd is nowhere", () => {
    const win = platformFor("win32");
    expect(findRig(win, "C:\\home", name => name === "rig.cmd" ? "C:\\bin\\rig.cmd" : null)).toBe("C:\\bin\\rig.cmd");
    expect(findRig(win, "C:\\home", name => name === "raf.cmd" ? "C:\\bin\\raf.cmd" : name === "rig.cmd" ? "C:\\bin\\rig.cmd" : null)).toBe("C:\\bin\\raf.cmd");
    expect(findRig(win, "C:\\home", () => null)).toBeUndefined();
  });
  test("on POSIX raf comes before rig", () => {
    const linux = platformFor("linux");
    expect(findRig(linux, "/h", name => name === "rig" || name === "raf" ? `/bin/${name}` : null)).toBe("/bin/raf");
  });
});

describe("user-visible texts", () => {
  test("the usage and recovery texts name /raf and raf, never rig", () => {
    for (const m of [en, ru]) {
      for (const text of [m.rigRecovery, m.rigMissing, m.rigFeatureUsage, m.rigUsage, m.commandRig, m.commandDisabled({ name: "pwsh" })]) {
        expect(text).not.toMatch(/\brig\b/);
        expect(text).toMatch(/\braf\b/);
      }
    }
    expect(en.rigRecovery).toContain("`raf feature telegram enable`");
    expect(en.commandDisabled({ name: "pwsh" })).toContain("/raf feature pwsh enable");
    expect(ru.rigUsage).toContain("/raf status");
  });
  test("the rig action parser still takes the arguments of the command", () => {
    expect(rigAction({ name: "rig", args: "feature cmd enable" }, en)).toEqual({ ok: true, value: { kind: "mutate", args: ["feature", "cmd", "enable"], confirm: false } });
  });
});
