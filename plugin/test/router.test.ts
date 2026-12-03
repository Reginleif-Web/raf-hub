import type { Update } from "../src/hub/telegram.ts";

import { describe, expect, test } from "bun:test";
import { join } from "path";
import { autocompactArg, hubCommandOf, machineCommandOf, routeUpdate } from "../src/hub/router.ts";
import { SessionStore } from "../src/hub/sessions.ts";
import { topicMsg } from "./fake-telegram.ts";
import { tempDir } from "./helpers.ts";

const GROUP = "-1001";
const ME = "123456789";
const cfg = { groupId: GROUP, allowFrom: [ME] };

function setup() {
  const store = new SessionStore(join(tempDir(), "sessions.json"));
  store.set("live", { topicId: 10, title: "t", project: "p", enabled: false });
  store.set("closed", { topicId: 20, title: "t", project: "p", enabled: true });
  const connected = new Set(["live"]);
  const route = (u: Update, c: { groupId?: string; allowFrom: string[] } = cfg) => routeUpdate(u, c, store, id => connected.has(id));
  return { route };
}

describe("routeUpdate", () => {
  test("message in a connected session topic is delivered", () => {
    const { route } = setup();
    expect(route(topicMsg({ chatId: GROUP, threadId: 10, fromId: ME, text: "hi" }))).toEqual({ action: "deliver", sessionId: "live", topicId: 10 });
  });

  test('message in the topic of a session without a window is "inactive"', () => {
    const { route } = setup();
    expect(route(topicMsg({ chatId: GROUP, threadId: 20, fromId: ME, text: "hi" }))).toEqual({ action: "inactive", sessionId: "closed", topicId: 20 });
  });

  test("unknown topic is ignored", () => {
    const { route } = setup();
    expect(route(topicMsg({ chatId: GROUP, threadId: 30, fromId: ME, text: "hi" })).action).toBe("ignore");
  });

  test("General (no thread) is ignored", () => {
    const { route } = setup();
    expect(route(topicMsg({ chatId: GROUP, fromId: ME, text: "hi" })).action).toBe("ignore");
  });

  test("a reply in General carrying a thread id but not a topic message is ignored", () => {
    const { route } = setup();
    expect(route(topicMsg({ chatId: GROUP, threadId: 10, isTopic: false, fromId: ME, text: "hi" })).action).toBe("ignore");
  });

  test("another chat is ignored", () => {
    const { route } = setup();
    expect(route(topicMsg({ chatId: "-999", threadId: 10, fromId: ME, text: "hi" })).action).toBe("ignore");
  });

  test("a private chat with the bot is ignored", () => {
    const { route } = setup();
    const u = topicMsg({ chatId: ME, fromId: ME, text: "hi", extra: { chat: { id: Number(ME), type: "private" } } });
    expect(route(u).action).toBe("ignore");
  });

  test("a sender outside allowFrom is ignored", () => {
    const { route } = setup();
    expect(route(topicMsg({ chatId: GROUP, threadId: 10, fromId: "42", text: "hi" })).action).toBe("ignore");
  });

  test("bot senders are ignored", () => {
    const { route } = setup();
    const u = topicMsg({ chatId: GROUP, threadId: 10, fromId: ME, text: "hi", extra: { from: { id: Number(ME), is_bot: true, first_name: "Bot" } } });
    expect(route(u).action).toBe("ignore");
  });

  test("service messages without content are ignored", () => {
    const { route } = setup();
    const u = topicMsg({ chatId: GROUP, threadId: 10, fromId: ME, extra: { forum_topic_edited: { name: "x" } } });
    expect(route(u).action).toBe("ignore");
  });

  // A kind of message the hub does not know yet shows in the log by its fields.
  test("the reason names the fields of a message without content, not the envelope", () => {
    const { route } = setup();
    const u = topicMsg({ chatId: GROUP, threadId: 10, fromId: ME, extra: { forum_topic_edited: { name: "x" }, reply_to_message: {} } });
    expect(route(u)).toEqual({ action: "ignore", reason: "service message (fields: forum_topic_edited)" });
  });

  test("a rich message (Bot API 10.1) is delivered", () => {
    const { route } = setup();
    const u = topicMsg({ chatId: GROUP, threadId: 10, fromId: ME, extra: { rich_message: { blocks: [{ type: "paragraph", text: "hi" }] } } });
    expect(route(u).action).toBe("deliver");
  });

  test("photo without caption is delivered", () => {
    const { route } = setup();
    const u = topicMsg({ chatId: GROUP, threadId: 10, fromId: ME, extra: { photo: [{ file_id: "p", file_unique_id: "u" }] } });
    expect(route(u).action).toBe("deliver");
  });

  test("without groupId everything is ignored", () => {
    const { route } = setup();
    expect(route(topicMsg({ chatId: GROUP, threadId: 10, fromId: ME, text: "hi" }), { allowFrom: [ME] }).action).toBe("ignore");
  });

  test("update without a message is ignored", () => {
    const { route } = setup();
    expect(route({ update_id: 1 }).action).toBe("ignore");
  });
});

describe("window commands as hub commands", () => {
  test("/info and /compact, with arguments", () => {
    expect(hubCommandOf("/info", "test_bot")).toEqual({ name: "info", args: "" });
    expect(hubCommandOf("/compact", "test_bot")).toEqual({ name: "compact", args: "" });
    expect(hubCommandOf("/compact 333k", "test_bot")).toEqual({ name: "compact", args: "333k" });
    expect(hubCommandOf("/compact  keep the plan\nand the tests ", "test_bot")).toEqual({ name: "compact", args: "keep the plan\nand the tests" });
  });

  test("/rename with the new name, bare /rename with none", () => {
    expect(hubCommandOf("/rename new name", "test_bot")).toEqual({ name: "rename", args: "new name" });
    expect(hubCommandOf("/rename  \u0421\u043f\u0440\u0438\u043d\u0442 3 ", "test_bot")).toEqual({ name: "rename", args: "\u0421\u043f\u0440\u0438\u043d\u0442 3" });
    expect(hubCommandOf("/rename", "test_bot")).toEqual({ name: "rename", args: "" });
  });

  test("addressed to this bot, in any case", () => {
    expect(hubCommandOf("/info@test_bot", "test_bot")).toEqual({ name: "info", args: "" });
    expect(hubCommandOf("/compact@Test_Bot 200k", "test_bot")).toEqual({ name: "compact", args: "200k" });
    expect(hubCommandOf("/INFO", "test_bot")).toEqual({ name: "info", args: "" });
    expect(hubCommandOf("/rename@test_bot new name", "test_bot")).toEqual({ name: "rename", args: "new name" });
  });

  test("another bot, another command or text around it is a plain message", () => {
    for (const text of ["/info@other_bot", "/rename@other_bot new name", "/start", "/compactor", "/renamed x", "see /info", " /info", "/", ""]) expect(hubCommandOf(text, "test_bot")).toBeUndefined();
  });
});

describe("autocompactArg", () => {
  test("token counts and auto are windows, in any case", () => {
    expect(autocompactArg("120000")).toEqual({ window: "120000" });
    expect(autocompactArg("333k")).toEqual({ window: "333000" });
    expect(autocompactArg(" 1M ")).toEqual({ window: "1000000" });
    expect(autocompactArg("1.5m")).toEqual({ window: "1500000" });
    expect(autocompactArg("AUTO")).toEqual({ window: "auto" });
  });

  test("a count that rounds to 0 or is not an exact integer is refused, never handed to rig", () => {
    expect(autocompactArg("0")).toEqual({ refused: true });
    expect(autocompactArg("0k")).toEqual({ refused: true });
    expect(autocompactArg("0.4")).toEqual({ refused: true });
    expect(autocompactArg("1".repeat(30))).toEqual({ refused: true });
  });

  test("anything else is instructions", () => {
    expect(autocompactArg("")).toBeUndefined();
    expect(autocompactArg("keep the plan")).toBeUndefined();
    expect(autocompactArg("333k tokens")).toBeUndefined();
    expect(autocompactArg("-5")).toBeUndefined();
  });
});

describe("hubCommandOf", () => {
  test("/run with or without an account, /stop", () => {
    expect(hubCommandOf("/run", "test_bot")).toEqual({ name: "run", args: "" });
    expect(hubCommandOf("/run 2", "test_bot")).toEqual({ name: "run", args: "2" });
    expect(hubCommandOf("/Run@test_bot me@mail.com", "test_bot")).toEqual({ name: "run", args: "me@mail.com" });
    expect(hubCommandOf("/stop", "test_bot")).toEqual({ name: "stop", args: "" });
  });

  test("/cleanup and /cleanup@bot keep the plan", () => {
    expect(hubCommandOf("/cleanup", "test_bot")).toEqual({ name: "cleanup", args: "" });
    expect(hubCommandOf("/cleanup@test_bot keep the plan", "test_bot")).toEqual({ name: "cleanup", args: "keep the plan" });
    expect(hubCommandOf("/cleanup@other_bot", "test_bot")).toBeUndefined();
  });

  test("/pwsh, /cmd and /bash with their text", () => {
    expect(hubCommandOf("/pwsh npm run x", "test_bot")).toEqual({ name: "pwsh", args: "npm run x" });
    expect(hubCommandOf("/cmd dir /b", "test_bot")).toEqual({ name: "cmd", args: "dir /b" });
    expect(hubCommandOf("/bash@test_bot ls\nmake", "test_bot")).toEqual({ name: "bash", args: "ls\nmake" });
    expect(hubCommandOf("/pwsh", "test_bot")).toEqual({ name: "pwsh", args: "" });
    expect(hubCommandOf("/exec npm run x", "test_bot")).toBeUndefined();
  });

  test("other commands, other bots and text are not hub commands", () => {
    for (const text of ["/rig status", "/stop@other_bot", "/runner", "please /run", ""]) expect(hubCommandOf(text, "test_bot")).toBeUndefined();
  });

  test("/mode is a hub command", () => {
    expect(hubCommandOf("/mode acceptedits", "test_bot")).toEqual({ name: "mode", args: "acceptedits" });
    expect(hubCommandOf("/mode", "test_bot")).toEqual({ name: "mode", args: "" });
  });

  test("/raf is the machine command and /rig a hidden alias of it", () => {
    expect(machineCommandOf("/raf feature telegram disable", "test_bot")).toEqual({ name: "rig", args: "feature telegram disable" });
    expect(machineCommandOf("/RAF@test_bot status", "test_bot")).toEqual({ name: "rig", args: "status" });
    expect(machineCommandOf("/raf@other_bot status", "test_bot")).toBeUndefined();
  });
  test("/feature is no machine command: only /raf and /rig are", () => {
    expect(machineCommandOf("/rig feature telegram disable", "test_bot")).toEqual({ name: "rig", args: "feature telegram disable" });
    expect(machineCommandOf("/feature", "test_bot")).toBeUndefined();
    expect(machineCommandOf("/feature telegram disable", "test_bot")).toBeUndefined();
    expect(hubCommandOf("/feature", "test_bot")).toBeUndefined();
  });
});
