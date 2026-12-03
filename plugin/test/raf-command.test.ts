import { describe, expect, test } from "bun:test";
import { join } from "path";
import { findRig, rigAction } from "../src/hub/rig.ts";
import { resolveRigDir } from "../src/hub/rig-files.ts";
import { en } from "../src/shared/i18n/en.ts";
import { ru } from "../src/shared/i18n/ru.ts";
import { platformFor } from "../src/shared/platform.ts";

describe("the data directory of raf", () => {
  const home = join("/home", "test");
  test("~/.raf wins when it exists", () => {
    expect(resolveRigDir(home, path => path === join(home, ".raf") || path === join(home, ".agent-rig"))).toBe(join(home, ".raf"));
  });
  test("~/.agent-rig is the fallback when ~/.raf is absent", () => {
    expect(resolveRigDir(home, () => false)).toBe(join(home, ".agent-rig"));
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
