import type { Server, ServerWebSocket } from "bun";
import type { Config } from "../shared/config.ts";
import type { Logger } from "../shared/log.ts";
import type { Entity, Formatted } from "../shared/markdown.ts";
import type { OutFile } from "../shared/media.ts";
import type { Language, Messages } from "../shared/i18n/index.ts";
import type { AskQuestion, ChannelMeta, EnableResult, HookBody, HubToPlugin, PermissionBehavior, PluginToHub, QuestionDecision, QuestionFrame, ResolutionKind } from "../shared/protocol.ts";
import type { PermissionMode, SessionProgress } from "./rig-session.ts";
import type { OutItem, Piece } from "./outbox.ts";
import type { Poll } from "./questions.ts";
import type { SessionRecord } from "./sessions.ts";
import type { Button, Message, TelegramApi, Update } from "./telegram.ts";
import type { RichMessage } from "./rich.ts";
import type { HubCommand } from "./router.ts";
import type { SessionOutcome } from "./session-outcome.ts";
import type { VideoTools } from "./video.ts";
import type { ExecClient } from "./rig-exec.ts";
import type { MessageKind } from "../shared/notification.ts";
import type { Platform } from "../shared/platform.ts";
import type { MachineCommand, RigInvocation, RigOutput, RigProgress, RigResult } from "./rig.ts";
import type { MachineDestination, RigConfirmation } from "./machine-outbox.ts";
import type { Timers } from "../shared/timers.ts";

import { randomUUID } from "crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync } from "fs";
import { basename, dirname, join, resolve } from "path";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { chunk, hasVisibleText } from "../shared/chunk.ts";
import { notifies } from "../shared/notification.ts";
import { attachmentRefusal, attachmentRefusalText } from "../shared/attachments.ts";
import { isInside } from "../shared/config.ts";
import { field } from "../shared/guards.ts";
import { catalogOf, DEFAULT_LANGUAGE } from "../shared/i18n/index.ts";
import { literal, toTelegram } from "../shared/markdown.ts";
import { albums, kindOf, MAX_CAPTION, MAX_UPLOAD } from "../shared/media.ts";
import { PROTOCOL_VERSION, QUESTION_ACCEPTED_HEADER, QUESTION_STREAM_HEADER } from "../shared/protocol.ts";
import { askQuestion, hookBody, pluginToHub, questionAsker, questionBody, sendFilesMessage, sendMessage, turnEndBody, turnFailedBody } from "../shared/protocol-schema.ts";
import { loadCards, saveCards } from "./cards.ts";
import { loadPollOffset, savePollOffset } from "./poll-offset.ts";
import { DEFAULT_CONFIG_DIR, defaultLoginAccount, isDefaultConfigDir } from "./default-account.ts";
import { messageKind } from "./message-kind.ts";
import { Outbox } from "./outbox.ts";
import { PERMISSION_MODES, RIG_SESSION_LIMIT_MS } from "./rig-session.ts";
import { sessionCwd, sessionTranscript, transcriptMode } from "./transcript.ts";
import { codexInfoText, infoText } from "./info-text.ts";
import { autocompactOutcome, cleanupOutcome, codexControlOutcome, compactOutcome, failureOutcome, renameOutcome, stopOutcome, type CodexControlValue } from "./session-outcome.ts";
import { autocompactArg, hubCommandOf, machineCommandOf, routeCallback, routeUpdate } from "./router.ts";
import { accountOf, SessionStore, topicName } from "./sessions.ts";
import { isThreadNotFound, TelegramError } from "./telegram.ts";
import { media, richPhotos, richToMarkdown } from "./rich.ts";
import { withContext } from "./reply-context.ts";
import type { Refusal } from "./questions.ts";

import { answerLine, askAgainReason, CANCEL_REASON, checkedLabels, dialogWarning, notShownReason, parsePollPress, POLL_PREFIX, questionButtons, questionText, SESSION_RESTARTING_REASON, withOutcome } from "./questions.ts";
import { richPieces } from "./rich-out.ts";
import { DEFAULT_VIDEO_TOOLS, probeVideo, thumbPath } from "./video.ts";
import { EXEC_CARD_MS, EXEC_CHECK_MS, EXEC_MAX_AGE_MS, Execs } from "./exec.ts";
import { RigExec } from "./rig-exec.ts";
import { formatPermission } from "./format-permission.ts";
import { PLATFORM } from "../shared/platform.ts";
import { realTimers } from "../shared/timers.ts";
import { featureText, findRig, Rig, rigAction, rigErrorText, runRig, statusText } from "./rig.ts";
import { confirmationPromptId, MachineOutbox } from "./machine-outbox.ts";
import { RigEvents, RIG_POLL_MS } from "./rig-events.ts";
import { hubCommit, RigLifecycle, startedCommit } from "./rig-lifecycle.ts";
import { TerminalRelay } from "./terminal-relay.ts";
import { CODEX_TERMINAL_HINT, CODEX_TERMINAL_TITLE, CodexTerminalSurface, type CodexTerminalState } from "./codex-terminal.ts";
import { TerminalInbox, transcriptMessageIds, type Engineer } from "./terminal-inbox.ts";
import { checkpointKeys, keyMessageIds, mayHaveBeenRead, startedMessageIds, turnKey } from "./redelivery.ts";
import { CodexCleanupFailed, CodexCleanupRefused, CodexReflectionInterrupted, CodexSessionStopped, EngineerRouter, type EngineerConversation } from "./engineer-router.ts";
import { runCodexReflection } from "./codex-reflection.ts";
import type { CodexPendingReview } from "./sessions.ts";
import { codexDelegationProfile } from "./codex-delegation.ts";
import { CodexConversation, type CodexConversationOptions, type CodexOwnerRequest, type CodexSendFiles } from "./codex-conversation.ts";

// The queue id prefix of the start notice, "starting the session".
const LAUNCH_NOTICE = "launch-";
// CLAUDE_CODE_ENTRYPOINT of a window started in the terminal; such a window is on by default.
const CLI_ENTRYPOINT = "cli";
// After a launched session says hello, Claude Code still registers the
// channel; messages sent sooner are lost.
const READY_DELAY_MS = 1500;
// How long a started hub waits for windows before it hands on results of
// runs that ended while it was off: a window's longest reconnect pause
// (5 s and jitter), then the ready delay, with room.
const EXEC_GRACE_MS = 10_000;
// A topic message starting with it interrupts a working agent; it reaches a
// compacting window at once. The hub strips it and tells the window by a flag.
const INTERRUPT_PREFIX = "!";
// The prefix with the whitespace around it, as stripped from the text.
const INTERRUPT_MARK = /^\s*!\s*/;
// The outbox id of a poll's question: poll:<key>:<index>#<piece>.
const POLL_ITEM = /^poll:([0-9a-f]+):(\d+)#/;
const MS_PER_SECOND = 1000;
// After rig reports a start, the window has this long to say hello. It is the
// longest the old launch command was given (90 s, the launch timeout the hub had before rig took over).
const CONNECT_WAIT_MS = 90_000;
const HOOK_TTL_MS = 60_000;
const SPOOL_SCAN_MS = 5000;
const POLL_TIMEOUT_SEC = 25;
const POLL_RETRY_BASE_MS = 1000;
const MAX_POLL_DELAY_MS = 15_000;
const SEND_RETRY_BASE_MS = 1000;
const SEND_RETRY_MAX_MS = 30_000;
// Telegram's answer to an upload over its size limit: Request Entity Too Large.
const TOO_LARGE = 413;
// How much of a message the hub cannot read goes into the log.
const LOGGED_MESSAGE_CHARS = 200;
// How much of a tool's input a permission message shows.
const MAX_PREVIEW_CHARS = 1500;
// Permission prompts the hub remembers for the buttons under them.
const MAX_PERMISSIONS = 200;
const PERMISSION_KEY_CHARS = 8;
// The first block of a session's UUID names it in the topic's renewal line.
const SHORT_ID_CHARS = 8;
// A subagent card is edited at most this often; versions in between are skipped.
const CARD_EDIT_MS = 5000;
// Edits of all cards together go at most this often. Telegram lets a group
// have about 20 messages a minute, and a dozen subagents editing their cards
// every few seconds would use it all up and hold back the agent's own text.
const CARD_GAP_MS = 6000;
// Cards remembered for editing; the oldest are forgotten past this.
export const MAX_CARDS = 200;
const TOO_MANY_REQUESTS = 429;
// On a topic message from when the hub hands it to the session until it is
// in the agent's context.
const TAKEN_REACTION = "✍";
// It goes on only if the agent has not had the message for this long, so an
// idle agent's message does not blink with it.
const REACTION_DELAY_MS = 3000;
// Topic messages that come together (an album, forwards, a text after them)
// reach the agent as one: the batch goes once no message came for the quiet
// window, or this long after its first message at the latest.
const BATCH_QUIET_MS = 1000;
const BATCH_MAX_MS = 10_000;
// A Codex message whose turn never started (its connection failed first) is given again once the connection is back.
// Codex has no connection of its own to watch: the hub opens one after these pauses until it succeeds, silently (the
// owner was told of the failure) and without a model call.
const CODEX_RETRY_MS = [5_000, 30_000, 120_000, 600_000];
// How long a question waits for its window to relay the text written
// before the call; a window too old to answer costs this much.
const CATCH_UP_MS = 1000;
// Sent batches whose ✍ is cleared with their first message; the oldest are
// forgotten past this.
const MAX_BATCH_IDS = 200;
// Tool call ids remembered per session (the taken calls, the warned dialogs); the oldest are forgotten past
// this, except the ids of open polls. The same bound as for the other remembered ids: a call is looked up
// while its result is missing from the transcript, which is only the latest calls of a session.
const MAX_CALL_IDS = MAX_BATCH_IDS;
// Telegram shows "typing…" for up to 5 s; it is renewed this often while the
// agent works.
const TYPING_EVERY_MS = 4000;

// The bot's command menu in the hub's language; bashName is the platform's name for the bash shell.
// Telegram shows it in this order: the user's own, by how often the commands are used.
function botCommands(m: Messages, bashName: string): { command: string; description: string }[] {
  return [
    { command: "info", description: m.commandInfo },
    { command: "cleanup", description: m.commandCleanup },
    { command: "compact", description: m.commandCompact },
    { command: "stop", description: m.commandStop },
    { command: "bash", description: m.commandBash({ shell: bashName }) },
    { command: "pwsh", description: m.commandPwsh },
    { command: "cmd", description: m.commandCmd },
    { command: "run", description: m.commandRun },
    { command: "mode", description: m.commandMode },
    { command: "terminal", description: m.commandTerminal },
    { command: "rename", description: m.commandRename },
    { command: "raf", description: m.commandRig },
  ];
}

type Conn = { windowKey?: string; sessionId?: string; cwd?: string; account?: string; configDir?: string; entrypoint?: string; busy?: boolean; reportsSeen?: boolean; attachedOffset?: number; launchedMode?: PermissionMode };
type WS = ServerWebSocket<Conn>;
type Card = {
  text: string;
  entities: Entity[];
  final: boolean;
  // The final version is shown: nothing more to do.
  done: boolean;
  messageId?: number;
  shown?: Formatted & { buttons?: Button[][] };
  lastEdit: number;
  editing: boolean;
  timer?: ReturnType<typeof setTimeout>;
  // Go with the first send and every edit; an edit without them takes them off.
  buttons?: Button[][];
};
type Inbound = { content: string; meta: ChannelMeta; onSent(): void };
// What a starting session gets once it connects: topic messages and the
// results of topic commands.
type Held = { message: Message } | { inbound: Inbound };
type QueuedBatch = { messages: Message[]; captured: boolean; /** No messages of its own: it hands the unread ones to Codex when its turn in the queue comes. */ retry?: true };
type Replay = { held: Held[]; inFlight: Held[]; after: (() => void)[] };
// A rig action that ends the session's window is running (a stop or a cleanup): `actions` of them are in
// flight; `stopped` is set once one ended the process, `failed` once one failed, `closing` once all are done
// and what is left is the window's connection dropping. The hold ends by identity (the connections open when the
// action began closing, or a different window connecting), never by a timer; see `Launch.old`.
type Ending = { actions: number; stopped: boolean; failed: boolean; closing: boolean };
// A rig session action is holding the session's incoming items: a start (a run or a mode change: what it
// will get once its window says hello, the mode it was started in, the account it runs on, and the timer
// that gives up on a window that never comes) or an `ending` (a stop or a cleanup: the items wait until the
// old window is gone or a different window has connected, then go the way a new topic message would).
// `old` is every connection that could be the window being replaced, taken when the action began: the ones attached
// to the session and the ones that had not said hello yet (empty for a plain start, which begins with no window).
// Held items never go to a connection of that set, so a late hello from the old window changes nothing.
type Launch = { held: Held[]; old: Set<WS>; mode?: PermissionMode; account?: string; timer?: ReturnType<typeof setTimeout>; ending?: Ending; terminal?: boolean };
// How a stop or a cleanup came out for the hold it set.
type EndingResult = "ended" | "failed" | "not-running";
// Topic messages of a session waiting to go to its window together.
type AnswerGroup = { api: TelegramApi; poll: Poll; index: number; messages: Message[]; parts: string[]; deadline: number; timer: ReturnType<typeof setTimeout> };
type Batch = { api: TelegramApi; messages: Message[]; quietTimer: ReturnType<typeof setTimeout>; maxTimer: ReturnType<typeof setTimeout> };
export type HubOptions = {
  engineerRouter?: Pick<EngineerRouter, "provider" | "prepare" | "run" | "handoff" | "busy" | "close" | "disconnect" | "stop" | "interrupt" | "compact" | "mode" | "info" | "terminal" | "rename">
    & Partial<Pick<EngineerRouter, "runSystemReport">>;
  // Replaces the Codex app-server conversation the hub's own router opens (tests drive the real router and the
  // hub's own question handler with a scripted conversation). It gets the options the hub built for it.
  codexConversation?: (options: CodexConversationOptions, sessionId: string) => EngineerConversation;
  port: number;
  sessionsFile: string;
  outboxFile: string;
  // Where subagent cards are kept across restarts; in memory only without it.
  cardsFile?: string;
  // Where the Telegram update offset is kept across restarts; in memory only without it.
  pollOffsetFile?: string;
  // Where a closing window leaves the text it could not hand to a hub.
  spoolDir?: string;
  spoolScanMs?: number;
  // The only place file copies to send are taken from (and removed from).
  filesDir: string;
  inboxDir: string;
  api: TelegramApi | undefined;
  // ffprobe and ffmpeg, for the metadata and thumbnail of videos to send.
  videoTools?: VideoTools;
  config: () => Config;
  idleMs: number;
  pollTimeoutSec?: number;
  pollRetryBaseMs?: number;
  // Pause between attempts to deliver the head of a session's queue.
  sendRetryBaseMs?: number;
  sendRetryMaxMs?: number;
  cardEditMs?: number;
  cardGapMs?: number;
  typingEveryMs?: number;
  reactionDelayMs?: number;
  batchQuietMs?: number;
  batchMaxMs?: number;
  // How long a question waits for its window to catch up.
  catchUpMs?: number;
  // Where Claude Code keeps transcripts, to find the cwd of a session the hub
  // has not recorded one for.
  projectsDir?: string;
  // The clock and every timer of the hub; tests drive them by hand.
  timers?: Timers;
  readyDelayMs?: number;
  // A window in this config dir runs on the default login, whose account is
  // asked of defaultAccount (cswap by default).
  defaultConfigDir?: string;
  defaultAccount?(): Promise<string | undefined>;
  platform?: Platform;
  accountsAvailable?(): boolean;
  // Topic commands (/pwsh, /cmd, /bash) and rig mutations run on `rig exec`;
  // this file maps rig's run ids to Telegram cards. Without it the commands
  // answer that they are not set up.
  execRunsFile?: string;
  execCheckMs?: number;
  execCardMs?: number;
  execMaxAgeMs?: number;
  execGraceMs?: number;
  // The largest log file sent whole; Telegram's limit by default.
  execFileLimit?: number;
  // The `rig exec` client; the real one (through the rig runner) by default.
  execClient?: ExecClient;
  log: Logger;
  rigDir?: string;
  repository?: string;
  findRig?(): string | undefined;
  runRig?(invocation: RigInvocation, signal?: AbortSignal, progress?: RigProgress): Promise<RigOutput>;
  hubCommit?(): string | undefined;
  onExit(code?: number): void;
};

// A spool file: what a closing window could not hand to a hub. Older plugins
// wrote text items without a type.
const spoolItems = z.array(z.union([sendFilesMessage, sendMessage.extend({ type: z.literal("send").optional(), sessionId: z.string() })]));

// Delivery cannot work until the user fixes the setup: no token, no groupId,
// the bot is not in the group or may not write there.
class SetupError extends Error {}
// Thrown by what would hand a topic message to the agent after the stopping hub's last flush. The message is
// then not handled: the poller leaves its offset, and the next hub gets the message from Telegram again.
class DeliveryClosedError extends Error {}

// A queued file copy vanished from disk: retrying cannot help.
class LostFileError extends Error {}

type Failure = "retry" | "setup" | "rejected";

function classify(e: unknown): Failure {
  if (e instanceof SetupError) return "setup";
  if (e instanceof LostFileError) return "rejected";
  if (!(e instanceof TelegramError)) return "retry";
  if (e.code === 401 || e.code === 403 || e.code === 404) return "setup";
  // The upload is over Telegram's size limit: the same request never passes.
  if (e.code === TOO_LARGE) return "rejected";
  if (e.code === 400) {
    return /chat not found|not enough rights|have no rights|CHAT_WRITE_FORBIDDEN|CHAT_ADMIN_REQUIRED|bot was kicked|upgraded to a supergroup/i.test(e.description) ? "setup" : "rejected";
  }
  return "retry";
}

// The single Telegram poller on the machine. Plugins (one per Claude Code
// window) connect over a localhost WebSocket; whoever binds the port is the hub.
export class Hub {
  private deliveryOrders = new WeakMap<object, number>();
  private nextDeliveryOrder = 0;
  private server: Server<Conn> | undefined;
  private conns = new Set<WS>();
  private store: SessionStore;
  private chains = new Map<string, Promise<unknown>>();
  private pendingHooks = new Map<string, { body: HookBody; at: number }>();
  private outbox: Outbox;
  // sendFiles messages still in the queue: what failed so far, and the window
  // that waits for the result.
  private fileMessages = new Map<string, { errors: string[]; ws?: WS }>();
  // Results for windows that were not connected when their files went out
  // (the hub restarted meanwhile), by session; given out on hello.
  private heldResults = new Map<string, HubToPlugin[]>();
  private botUsername: string | undefined;
  private botId: number | undefined;
  // The language of every text sent to Telegram: rig holds it, the hub reads it at start and when rig says it changed.
  private lang: Language = DEFAULT_LANGUAGE;
  private languageReads = 0;
  private languageApplied = 0;
  private registeredCommands: string | undefined;
  private registeringCommands: Promise<void> | undefined;
  // Permission prompts sent to topics, by the key in their buttons' data.
  private permissions = new Map<string, { sessionId: string; requestId: string; settled?: boolean } & Formatted>();
  // Open AskUserQuestion polls, by the key in their buttons' data; in the order they came, so the first of a
  // session is the shown one and the rest wait unseen.
  private polls = new Map<string, Poll>();
  // The tool calls the hub took as polls, by session: such a call is never a dialog hidden in the terminal,
  // even in the moments between its poll ending and its result reaching the transcript. A session whose call
  // came without an id (an older hook) is in `anonymousAsk`: none of its calls can be told apart.
  private taken = new Map<string, Set<string>>();
  private anonymousAsk = new Set<string>();
  // The dialogs already warned about, by session, so each call is warned about once.
  private warnedDialogs = new Map<string, Set<string>>();
  // Questions waiting for their window to catch up, by poll key.
  private catchUps = new Map<string, () => void>();
  // Messages that answer a poll's question, by poll key: those sent together
  // (an album, a few lines) wait out a quiet window and answer once.
  private answerGroups = new Map<string, AnswerGroup>();
  // Subagent cards by `${sessionId}:${cardId}`: text is the latest Markdown
  // version, shown what the message holds now (undefined until it is sent).
  private cards = new Map<string, Card>();
  // The earliest time the next card edit may go, hub-wide.
  private nextCardEdit = 0;
  private pumping = new Set<string>();
  // Question sends in flight: a poll that ends meanwhile gets its outcome edit
  // only once the send returns the message id, so stop() waits for them.
  private questionSends = new Set<Promise<void>>();
  // The latest reaction change of a topic message, by message id.
  private reactions = new Map<number, Promise<void>>();
  // Topic messages handed to a session whose ✍ is not on yet, by message id.
  private reactionTimers = new Map<number, ReturnType<typeof setTimeout>>();
  // The batch waiting for each session, the other message ids of a sent
  // batch by its first one, and the latest batch send of each session: one
  // goes after another, as photos are downloaded on the way.
  private batches = new Map<string, Batch>();
  private batchIds = new Map<number, number[]>();
  private batchSends = new Map<string, Promise<void>>();
  private batchItems = new Map<string, Set<QueuedBatch>>();
  private deliveredItems = new WeakSet<object>();
  // Sessions being started by rig (a run or a mode change), with the messages
  // they will get once their window says hello. timer gives up on a window
  // that never connects after rig reported the start.
  private launches = new Map<string, Launch>();
  private retained = new Map<string, Held[]>();
  private execs: Execs | undefined;
  // Held messages being handed to a window; later topic messages join them.
  private replays = new Map<string, Replay>();
  // The start notices sent to a session's topic: Telegram message id and the
  // text it shows. They go once its agent starts working.
  private launchNotices = new Map<string, { id: number; text: string; item: string }[]>();
  // How the latest start of a session ended: the start notice then reads
  // "started", or leaves the topic as the loud failure notice comes.
  private launchEnds = new Map<string, "started" | "failed">();
  private readyTimers = new Set<ReturnType<typeof setTimeout>>();
  // Sessions whose delivery waits for the user to fix the setup.
  private blocked = new Set<string>();
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  // Idle time is up, but the queue is still being delivered.
  private idleExpired = false;
  private spoolTimer: ReturnType<typeof setInterval> | undefined;
  private typingTimer: ReturnType<typeof setInterval> | undefined;
  // Sessions whose "typing…" fails, with the failures in a row: only the
  // first is logged, and the count once it works again.
  private typingFailed = new Map<string, number>();
  // "typing…" goes one request at a time: some networks let few new
  // connections through, so parallel requests hang while one connection,
  // reused, takes them in turn. A session is queued once.
  private typingQueue: Promise<void> = Promise.resolve();
  private typingQueued = new Set<string>();
  private abort = new AbortController();
  private running = false;
  private log: Logger;
  private rig: Rig;
  private machineOutbox: MachineOutbox;
  private rigEvents: RigEvents | undefined;
  private rigLifecycle: RigLifecycle | undefined;
  private rigTimer: ReturnType<typeof setTimeout> | undefined;
  private rigTickRunning = false;
  private botReady = false;
  private machineQueries = 0;
  // Machine commands run beside the poll loop, so a slow rig cannot delay the intake of other updates.
  private machineTasks = new Set<Promise<void>>();
  private featureRefresh: Promise<void> | undefined;
  private featureRefreshAgain = false;
  private updatesInFlight = 0;
  // Set by stop() right after its last check that no batch waits; from then on no message may start a batch,
  // an answer group, a hold or a launch.
  private deliveryClosed = false;
  // Fire-and-forget work still running, and what the hub has taken in so far: the tests' proof that it has handled all that was sent to it.
  private spawned = new Set<Promise<unknown>>();
  private messagesFrom = new WeakMap<WS, number>();
  private messagesTo = new WeakMap<WS, number>();
  private requestsTaken = 0;
  private disableConfirmations = new Map<string, RigConfirmation>();

  private timers: Timers;
  private terminals?: TerminalRelay;
  // The /terminal of a topic whose engineer is Codex: the same relay and buttons, over the hub's own view of the conversation.
  private codexTerminals?: TerminalRelay;
  private terminalInbox?: TerminalInbox;
  private engineers?: HubOptions["engineerRouter"] & { reflect?: EngineerRouter["reflect"] };
  private engineerSwitch = false;
  private engineerSwitchDone?: Promise<void>;
  private codexRunning = new Set<string>();
  private codexFileClients = new Map<string, string>();
  private codexImages = new Map<string, ReadonlySet<string>>();
  private codexQuestionTurns = new Map<string, { key: string; cancellation: AbortController }>();
  private codexReviews = new Map<string, AbortController>();
  // The window each message was handed to by this hub, until the agent reports it has it.
  private handedWindows = new Map<number, WS>();
  // The messages of the Codex turns that run now: handed, not read yet, and not to be handed again meanwhile.
  private codexInFlight = new Set<number>();
  // The retry of a Codex connection that failed before a turn started: which attempt, and its timer.
  private codexRetries = new Map<string, { attempt: number; timer?: ReturnType<typeof setTimeout> }>();
  // Held messages the hub gives back (older than anything held) get orders below zero, oldest lowest.
  private earliestOrder = 0;


  constructor(private opts: HubOptions) {
    this.timers = opts.timers ?? realTimers;
    this.store = new SessionStore(opts.sessionsFile);
    this.log = opts.log;
    this.engineers = opts.engineerRouter ?? (opts.rigDir ? new EngineerRouter({
      rigDir: opts.rigDir,
      sessions: { get: id => this.store.get(id), patch: (id, fields) => this.store.patch(id, fields) },
      createConversation: (options, sessionId) => {
        const token = randomUUID();
        this.codexFileClients.set(token, sessionId);
        const built: CodexConversationOptions = {
          ...options, timers: this.timers,
          developerInstructions: () => codexDelegationProfile(opts.rigDir!, this.timers),
          telegramMcp: {
            url: `http://127.0.0.1:${this.port}/engineer/files`,
            http_headers: { Authorization: `Bearer ${token}` },
            // Same one-day allowance as the Claude Telegram question hook.
            tool_timeout_sec: 24 * 60 * 60,
            // The conversation runs with approvalPolicy "never"; without this, a Codex home whose sandbox is not
            // full access declines these tools ("MCP tool call requires approval"). They only ask the owner or attach
            // files from the permitted folders, and the hub's token and turn checks stay in force.
            default_tools_approval_mode: "approve",
          },
          onClose: () => { this.codexFileClients.delete(token); },
        };
        return opts.codexConversation ? opts.codexConversation(built, sessionId) : new CodexConversation(built);
      },

      onQuestion: async (id, request) => {
        const questions = z.array(z.object({ id: z.string(), header: z.string(), question: z.string(), options: z.array(z.object({ label: z.string(), description: z.string() })) })).parse(request.params.questions);
        const ownerTurn = this.codexQuestionTurns.get(id);
        if (!ownerTurn) return {};
        // The answers are keyed by the question's wording, as for the MCP tool, so two equal wordings cannot be told apart.
        const refuse = (text: string) => Object.fromEntries(questions.map(q => [q.id, { answers: [text] }]));
        if (new Set(questions.map(q => q.question)).size !== questions.length) return refuse("Each question must have different wording. Ask them again with distinct wording.");
        const signal = AbortSignal.any([ownerTurn.cancellation.signal, request.signal]);
        const answer = await this.askQuestion(id, questions.map(q => ({ ...q, multiSelect: false })), signal, undefined, undefined, ownerTurn.key);
        // The app-server takes only answers back, so a refusal (the owner's cancel, a poll that could not be shown)
        // reaches the model as the answer to every question: an empty answer would read as "nothing was asked".
        if (answer.decision === "deny") return refuse(answer.reason);
        if (answer.decision !== "allow") return {};
        return Object.fromEntries(questions.map(q => [q.id, { answers: [answer.answers[q.question] ?? ""] }]));
      },
    }) : undefined);
    if (opts.rigDir) this.terminals = new TerminalRelay({ directory: join(opts.rigDir, "terminals"),
      known: sid => Boolean(this.store.get(sid)), watch: sid => this.engineers?.provider() !== "codex" && this.store.get(sid)?.enabled === true, connected: sid => this.isConnected(sid),
      show: (sid, text, entities, buttons, generation) => this.upsertCard(sid, `terminal-${sid}-${generation}`, text, entities, true, buttons, true, undefined, "action"),
      warn: text => this.log.warn(text), timers: this.timers });
    this.codexTerminals = new TerminalRelay({ directory: "", title: CODEX_TERMINAL_TITLE, hint: CODEX_TERMINAL_HINT,
      known: sid => Boolean(this.store.get(sid)), connected: sid => this.codexRunning.has(sid),
      request: new CodexTerminalSurface({
        state: sid => this.codexTerminalState(sid),
        answer: async (sid, key, index, answer) => this.answerPoll(this.shownPoll(sid, key, index), answer),
        cancel: async (sid, key, index) => this.finishPoll(this.shownPoll(sid, key, index), { decision: "deny", reason: CANCEL_REASON }, this.m().pollCancelled),
        interrupt: async sid => { await this.engineers?.interrupt(sid); },
      }).request,
      show: (sid, text, entities, buttons, generation) => this.upsertCard(sid, `terminal-${sid}-${generation}`, text, entities, true, buttons, true, undefined, "action"),
      warn: text => this.log.warn(text), timers: this.timers });
    this.outbox = new Outbox(opts.outboxFile, opts.log);
    if (opts.rigDir) {
      this.terminalInbox = new TerminalInbox(join(dirname(opts.outboxFile), "terminal-inbox.json"));
      const cfg = opts.config();
      for (const [sid, messages] of this.terminalInbox.entries()) {
        if (!this.store.get(sid)) continue;
        const seen = this.transcriptSeen(sid);
        this.terminalInbox.seen(seen);
        const acknowledged = new Set(seen);
        const allowed = messages.filter(message => !acknowledged.has(message.message_id) && String(message.chat.id) === cfg.groupId && cfg.allowFrom.includes(String(message.from?.id)));
        const owed = this.withoutHandedOver(sid, allowed);
        if (owed.length) this.retained.set(sid, owed.map(message => ({ message })));
      }
    }
    this.rig = new Rig({ find: opts.findRig ?? (() => opts.rigDir ? findRig(opts.platform ?? PLATFORM) : undefined), platform: opts.platform ?? PLATFORM,
      run: opts.runRig ?? runRig, warn: text => this.log.warn(text),
      setTimer: (fn, ms) => this.setTimer(fn, ms), clearTimer: timer => this.clearTimer(timer), messages: () => this.m() });
    this.machineOutbox = new MachineOutbox(join(dirname(opts.outboxFile), "machine-outbox.json"), text => this.log.warn(text));
    this.disableConfirmations = new Map(this.machineOutbox.confirmations());
    if (opts.rigDir) {
      const head = opts.hubCommit ?? (() => hubCommit(opts.repository ?? join(import.meta.dir, "..", "..", "..")));
      // The commit of the code that was loaded: the service script fixes it before `bun` starts; without it HEAD at start is the best guess.
      const started = startedCommit(process.env) ?? head();
      this.rigLifecycle = new RigLifecycle({ dir: opts.rigDir, head, started: () => started,
        now: () => this.timers.now(), idle: () => this.rigIdle(),
        notice: (id, text) => { const group = opts.config().groupId; if (group) this.machineOutbox.post(id, { chatId: group }, text); },
        // Stopping first hands waiting answers and open polls back and flushes batches; the exit happens even if that fails.
        exit: code => { this.spawn(this.stop().catch(error => this.log.warn(`stop before restart: ${String(error)}`)).then(() => opts.onExit(code))); },
        warn: text => this.log.warn(text), messages: () => this.m() });
      this.rigEvents = new RigEvents({ dir: opts.rigDir, stateDir: dirname(opts.outboxFile), running: () => this.running,
        available: () => this.running && this.botReady && Boolean(opts.config().groupId),
        send: async (event, sent, accepted) => {
          const group = opts.config().groupId;
          if (!group || !opts.api) return false;
          const pieces = chunk(toTelegram(literal(event.text)));
          for (const [index, piece] of pieces.entries()) {
            if (index < sent) continue;
            await opts.api.sendMessage(group, undefined, piece.text, event.level === "info", piece.entities);
            accepted(index + 1);
          }
          return true;
        }, features: () => this.refreshFeatures(), language: () => this.onLanguageChanged(), restart: () => this.rigLifecycle?.request(), warn: text => this.log.warn(text) });
    }
    // A card's edits go on after a restart; one not yet shown gets its next
    // version as an edit, a "not modified" answer being no error.
    if (opts.cardsFile) {
      for (const [key, c] of loadCards(opts.cardsFile)) {
        this.cards.set(key, {
          text: c.text,
          entities: c.entities,
          final: c.done,
          done: c.done,
          ...(c.messageId !== undefined ? { messageId: c.messageId } : {}),
          ...(c.done ? { shown: { text: c.text, entities: c.entities, buttons: c.buttons } } : {}),
          ...(c.buttons ? { buttons: c.buttons } : {}),
          lastEdit: 0,
          editing: false,
        });
      }
    }
    if (opts.execRunsFile) {
      this.execs = new Execs({
        file: opts.execRunsFile,
        rig: opts.execClient ?? new RigExec(this.rig, (opts.platform ?? PLATFORM).windows),
        shellNames: (opts.platform ?? PLATFORM).shellNames,
        card: (sid, cardId, markdown, final, kind, buttons) => { const f = toTelegram(markdown); this.upsertCard(sid, cardId, f.text, f.entities, final, buttons, false, undefined, kind); },
        spawn: work => this.spawn(work),
        sendFile: (sid, path, name, kind) => this.sendExecFile(sid, path, name, kind),
        ...(opts.execFileLimit ? { fileLimit: opts.execFileLimit } : {}),
        report: (sid, content, meta, onSent) => this.reportExec(sid, { content, meta, onSent }),
        reportCodex: (sid, execId, content) => this.reportExecToCodex(sid, execId, content),
        timers: this.timers,
        checkMs: opts.execCheckMs ?? EXEC_CHECK_MS,
        cardMs: opts.execCardMs ?? EXEC_CARD_MS,
        maxAgeMs: opts.execMaxAgeMs ?? EXEC_MAX_AGE_MS,
        hasWindow: sid => this.connOf(sid) !== undefined,
        graceMs: opts.execGraceMs ?? EXEC_GRACE_MS,
        log: opts.log,
        messages: () => this.m(),
        machineCard: (record, text, final, kind, buttons) => {
          if (record.destination) this.machineOutbox.post(`rig-${record.id}`, record.destination, text, !notifies(kind), buttons, true);
          if (record.destination && final && kind !== "info") this.machineOutbox.post(`rig-failed-${record.id}`, record.destination, text.split("\n").slice(0, 2).join("\n"), false);
          if (this.botReady && opts.api) this.spawn(this.machineOutbox.flush(opts.api));
        },
        machineFile: (record, path, name, kind) => {
          const id = `rig-log-${record.id}`;
          // A log already queued or sent is not written again.
          if (record.destination && !this.machineOutbox.known(id)) {
            const copy = join(opts.filesDir, "rig", name);
            mkdirSync(dirname(copy), { recursive: true });
            copyFileSync(path, copy);
            this.machineOutbox.post(id, record.destination, "", !notifies(kind), undefined, false, copy);
          }
        },
      });
    }
  }

  // The port the hub listens on (the configured one; the OS-chosen one when configured as 0).
  get port(): number {
    return this.server?.port ?? this.opts.port;
  }

  start(): boolean {
    try {
      this.server = Bun.serve<Conn>({
        port: this.opts.port,
        hostname: "127.0.0.1",
        fetch: (req, server) => this.handleHttp(req, server),
        websocket: {
          open: ws => this.onOpen(ws),
          message: (ws, data) => this.onMessage(ws, String(data)),
          close: ws => this.onClose(ws),
        },
      });
    } catch (e) {
      if (field(e, "code") === "EADDRINUSE") return false;
      throw e;
    }
    this.running = true;
    this.log.info(`hub listening on 127.0.0.1:${this.port}`);
    if (this.outbox.size) this.log.info(`${this.outbox.size} queued piece(s) left by the previous hub — delivering`);
    for (const item of this.outbox.items()) if (item.files) this.fileMessages.set(messageOf(item.id), { errors: [] });
    for (const sid of this.outbox.sessions()) this.spawn(this.pump(sid));
    this.ingestSpool();
    this.spoolTimer = this.timers.setRepeat(() => {
      this.ingestSpool();
      if (this.botReady && this.terminals) this.spawn(this.terminals.scan());
    }, this.opts.spoolScanMs ?? SPOOL_SCAN_MS);
    this.typingTimer = this.timers.setRepeat(() => {
      for (const ws of this.conns) if (ws.data.busy) this.showTyping(ws);
      for (const id of this.codexRunning) this.showSessionTyping(id);
    }, this.opts.typingEveryMs ?? TYPING_EVERY_MS);
    // Before armIdle: commands still running keep the hub up.
    this.execs?.start();
    // The language first: the features and the menu are registered in it.
    this.machineQueries++;
    this.spawn(this.readLanguage().then(() => this.refreshFeatures()).finally(() => this.endMachineQuery()));
    this.spawn(this.rigTick());
    this.spawn(this.resumeCodexReviews());
    this.armIdle();
    if (this.opts.api) void this.pollLoop(this.opts.api);
    else this.log.error("no TELEGRAM_BOT_TOKEN — not polling Telegram");
    return true;
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    for (const review of this.codexReviews.values()) review.abort();
    for (const sessionId of [...this.codexRetries.keys()]) this.clearCodexRetry(sessionId);
    this.engineers?.close();
    this.clearTimer(this.rigTimer);
    // Polling stops first, so no batch starts after the flush.
    this.abort.abort();
    // Words waiting for the last question of a poll answer it at once, and so do the ones that wait for a
    // question already over (they go on to the agent). Words waiting for an earlier question would only open
    // the next question, which the next hub cannot take: the poll ends below and they go to the agent.
    await Promise.all([...this.answerGroups]
      .filter(([, g]) => g.poll.done || g.poll.index !== g.index || g.index === g.poll.questions.length - 1)
      .map(([key]) => this.takeAnswer(key)));
    // The next hub cannot answer an open poll, and a terminal dialog the owner cannot see must not open:
    // every poll is refused with a request to ask again, the waiting ones too. This ends them all in this
    // tick, so the words of the answers still waiting reach the batches before the flush below.
    const refusal: Refusal = answers => askAgainReason("hubStopping", answers);
    const refused = [...new Set([...this.polls.values()].map(p => p.sessionId))].map(sid => this.endPolls(sid, refusal, this.m().pollAskedAgain).settled);
    // Waiting batches go at once, while the windows are still connected; an
    // update handled meanwhile may start one more.
    while (this.batches.size || this.batchSends.size) {
      this.dropWaitingCodexBatches();
      await Promise.all([...this.batches.keys(), ...this.batchSends.keys()].map(sid => this.flushBatch(sid)));
    }
    // Nothing is awaited between the last check above and this line: a message that comes later is not handled.
    this.deliveryClosed = true;
    this.batchIds.clear();
    await Promise.allSettled(refused);
    // A question still being sent shows the outcome right after its send.
    await Promise.allSettled([...this.questionSends]);
    if (this.idleTimer) this.clearTimer(this.idleTimer);
    if (this.spoolTimer) this.clearTimer(this.spoolTimer);
    if (this.typingTimer) this.clearTimer(this.typingTimer);
    for (const card of this.cards.values()) this.clearTimer(card.timer);
    for (const l of this.launches.values()) this.clearTimer(l.timer);
    for (const t of this.readyTimers) this.clearTimer(t);
    for (const t of this.reactionTimers.values()) this.clearTimer(t);
    // The commands go on; the next hub picks them up.
    this.execs?.stop();
    this.server?.stop(true);
    this.log.info("hub stopped");
  }

  // Codex batches still in their quiet window are not started with the engineer already closed: their messages are in
  // the inbox, and the next hub gives them to Codex (a failed turn here would only tell the owner of a restart).
  private dropWaitingCodexBatches(): void {
    if (this.currentEngineer() !== "codex") return;
    for (const [sessionId, batch] of this.batches) {
      this.clearTimer(batch.quietTimer);
      this.clearTimer(batch.maxTimer);
      this.batches.delete(sessionId);
    }
  }

  isConnected(sessionId: string): boolean {
    try { if (this.engineers?.provider() === "codex" && this.store.get(sessionId)) return true; }
    catch { return true; } // The delivery path reports an invalid selection without sending to the wrong agent.
    return this.connOf(sessionId) !== undefined;
  }

  // --- transport -----------------------------------------------------------

  private async handleHttp(req: Request, server: Server<Conn>): Promise<Response | undefined> {
    // Browsers always send Origin; local plugins and hooks never do.
    if (req.headers.get("origin")) return new Response("forbidden", { status: 403 });
    const url = new URL(req.url);
    if (url.pathname === "/ws") {
      if (server.upgrade(req, { data: {} })) return undefined;
      return new Response("upgrade required", { status: 426 });
    }
    this.requestsTaken++;
    if (url.pathname === "/engineer/files") {
      server.timeout(req, 0);
      return this.codexFilesRequest(req);
    }
    if (url.pathname === "/health") return Response.json({ ok: true, pid: process.pid });
    if (url.pathname === "/hook" && req.method === "POST") {
      const body = hookBody.safeParse(await req.json().catch(() => undefined));
      if (!body.success) return new Response("bad hook body", { status: 400 });
      this.onHook(body.data);
      return new Response("ok");
    }
    if (url.pathname === "/turn-end" && req.method === "POST") {
      const body = turnEndBody.safeParse(await req.json().catch(() => undefined));
      if (!body.success) return new Response("bad turn-end body", { status: 400 });
      const { messagingSocket, session_id: sessionId, final, kind } = body.data;
      let target: WS | undefined;
      for (const ws of this.conns) if (ws.data.windowKey === messagingSocket) target = ws;
      if (!target) return new Response("no window", { status: 404 });
      this.log.info(`turn end of ${sessionId}: ${final ? `final ${kind ?? "done"}` : "intermediate"}`);
      this.send(target, { type: "turnEnd", final, ...(kind ? { kind } : {}) });
      return new Response("ok");
    }
    if (url.pathname === "/turn-failed" && req.method === "POST") {
      const body = turnFailedBody.safeParse(await req.json().catch(() => undefined));
      if (!body.success) return new Response("bad turn-failed body", { status: 400 });
      const { messagingSocket, session_id: sessionId } = body.data;
      let target: WS | undefined;
      for (const ws of this.conns) if (ws.data.windowKey === messagingSocket) target = ws;
      if (!target) return new Response("no window", { status: 404 });
      this.log.info(`turn of ${sessionId} ended on an API error`);
      this.send(target, { type: "turnFailed" });
      return new Response("ok");
    }
    if (url.pathname === "/question" && req.method === "POST") {
      const raw: unknown = await req.json().catch(() => undefined);
      const r = questionBody.safeParse(raw);
      if (!r.success) {
        // With the mode on the hook denies a call it got an error for, so the call is not a hidden dialog.
        const who = questionAsker.safeParse(raw);
        const sid = who.success ? this.questionSession(who.data.messagingSocket, who.data.session_id) : undefined;
        if (who.success && sid !== undefined && this.store.get(sid)?.enabled) this.takeCall(sid, who.data.tool_use_id);
        return new Response("bad question body", { status: 400 });
      }
      const { messagingSocket, session_id: hookSession, tool_input, tool_use_id } = r.data;
      const sessionId = this.questionSession(messagingSocket, hookSession);
      if (!this.store.get(sessionId)?.enabled) return Response.json({ decision: "none" });
      if (this.engineers?.provider() === "codex") {
        this.takeCall(sessionId, tool_use_id);
        return Response.json({ decision: "deny", reason: "Codex is handling this Telegram topic. Leave this question for the active engineer." });
      }
      // A stopping hub opens no poll: the next hub could not answer it.
      if (!this.running) {
        this.takeCall(sessionId, tool_use_id);
        return Response.json({ decision: "deny", reason: askAgainReason("hubStopping") } satisfies QuestionDecision);
      }
      // The session is being stopped or restarted and no window can take the poll. With the mode on the owner
      // reads Telegram, so the agent is denied, not left to a dialog nobody sees.
      if (this.isStarting(sessionId)) {
        this.takeCall(sessionId, tool_use_id);
        return Response.json({ decision: "deny", reason: SESSION_RESTARTING_REASON } satisfies QuestionDecision);
      }
      // The answer may take hours; the hook's own timeout bounds the wait.
      server.timeout(req, 0);
      // A hook of the newer version says that it reads lines: it gets every accepted answer at once, so a hub
      // killed before the poll ends does not take the answers with it. Any other hook gets one JSON, as always.
      const streamed = req.headers.get(QUESTION_STREAM_HEADER) === "1";
      const encoder = new TextEncoder();
      let out: ReadableStreamDefaultController<Uint8Array> | undefined;
      // False when the hook is gone (the stream is closed already) and the text went nowhere.
      const write = (text: string): boolean => {
        try {
          if (!out) return false;
          out.enqueue(encoder.encode(text));
          return true;
        } catch {
          return false;
        }
      };
      const decision = this.askQuestion(sessionId, tool_input.questions, req.signal, tool_use_id, streamed ? frame => write(`${JSON.stringify(frame)}\n`) : undefined);
      // The poll is accepted: the headers and a first blank chunk go out at once (a response streamed from
      // a ReadableStream sends its headers with the first chunk), so the hook knows the poll is open. The
      // decision follows as JSON (one line when the hook reads lines); JSON.parse skips the leading blank, so
      // a hook that does not look at the header reads the body as before.
      const body = new ReadableStream<Uint8Array>({
        start: controller => {
          out = controller;
          controller.enqueue(encoder.encode(" "));
        },
        // Asked for once, when the first chunk is taken; the answer frames are written past it meanwhile.
        pull: async () => {
          const d = JSON.stringify(await decision);
          write(streamed ? `${d}\n` : d);
          try {
            out?.close();
          } catch {}
          out = undefined; // nothing of the stream stays referenced once it ended
        },
        cancel: () => {
          out = undefined; // the hook went away: nothing more is written
        },
      });
      return new Response(body, { headers: { "content-type": "application/json", [QUESTION_ACCEPTED_HEADER]: "1" } });
    }
    return new Response("not found", { status: 404 });
  }

  // --- commands from the topic ---------------------------------------------

  private m(): Messages {
    return catalogOf(this.lang);
  }

  // Reads rig's language (English when rig cannot say) and sends a change to every window.
  // Reads can overlap (the start read and an event read); an answer older than one already applied is dropped.
  private async readLanguage(): Promise<void> {
    const ticket = ++this.languageReads;
    const language = await this.rig.language();
    if (!this.running || ticket < this.languageApplied) return;
    this.languageApplied = ticket;
    if (language === this.lang) return;
    this.lang = language;
    for (const ws of this.conns) this.send(ws, { type: "language", language });
  }

  // `language-changed` from rig: the language, then the features (their descriptions are in it), then the menu.
  private async onLanguageChanged(): Promise<void> {
    await this.readLanguage();
    await this.refreshFeatures();
  }

  private wantedCommands(): { commands: { command: string; description: string }[]; signature: string } {
    const platform = this.opts.platform ?? PLATFORM;
    const commands = botCommands(this.m(), platform.bashName).filter(c => c.command !== "pwsh" && c.command !== "cmd" || !this.rig.unavailable(c.command));
    return { commands, signature: JSON.stringify(commands) };
  }

  // A registration in flight keeps going until the menu matches what is wanted at that moment, so a language
  // change during it is not left to a later tick.
  private registerCommands(api: TelegramApi): Promise<void> {
    if (this.registeringCommands) return this.registeringCommands;
    if (this.wantedCommands().signature === this.registeredCommands) return Promise.resolve();
    this.registeringCommands = (async () => {
      try {
        for (let wanted = this.wantedCommands(); wanted.signature !== this.registeredCommands; wanted = this.wantedCommands()) {
          await api.setMyCommands(wanted.commands, this.abort.signal);
          this.registeredCommands = wanted.signature;
        }
      } catch (error) {
        if (this.running) this.log.warn(`registering bot commands failed: ${String(error)}`);
      } finally {
        this.registeringCommands = undefined;
      }
    })();
    return this.registeringCommands;
  }

  private onOpen(ws: WS): void {
    this.conns.add(ws);
    if (this.idleTimer) this.clearTimer(this.idleTimer);
    this.idleTimer = undefined;
    this.idleExpired = false;
  }

  // A window left the session (it closed, or moved on to another session). Without any window the session
  // cannot take an answer any more: its polls end with a request to ask again, and what the hub kept of its
  // dialogs goes. Called after the window is no longer counted as the session's.
  private releaseSession(sid: string): void {
    if (this.isConnected(sid)) return;
    this.endPolls(sid, answers => askAgainReason("windowGone", answers), this.m().pollAskedAgain);
    this.forgetDialogs(sid);
  }

  // What the hub keeps of a session's dialogs lives while the session has a window or an open poll.
  private forgetDialogs(sid: string): void {
    if (this.isConnected(sid) || this.pollsOf(sid).length > 0) return;
    this.taken.delete(sid);
    this.anonymousAsk.delete(sid);
    this.warnedDialogs.delete(sid);
  }

  private onClose(ws: WS): void {
    this.conns.delete(ws);
    const sid = ws.data.sessionId;
    if (!this.running) return;
    if (sid) this.log.info(`window for session ${sid} disconnected`);
    if (sid) this.lostTurn(ws, sid);
    if (sid) this.releaseSession(sid);
    // The window a stop or a cleanup ended is gone: what was held meanwhile goes the way a new topic message would.
    const closing = [...this.launches].filter(([launchSid, l]) => l.ending?.closing && this.endingSettled(launchSid, l.old));
    for (const [launchSid, l] of closing) this.finishEnding(launchSid, l);
    this.armIdle();
  }

  // A window that closes in the middle of a turn took its turn with it: whatever it did is unknown, so the turn is
  // never run again and the owner is told, the way a failed Codex turn tells them. A window the hub itself ends
  // (a stop, a cleanup, a mode change) says nothing.
  private lostTurn(ws: WS, sessionId: string): void {
    if (!ws.data.busy) return;
    try { if (this.engineers?.provider() === "codex") return; } catch { /* an unreadable selection is not Codex */ }
    if ([...this.launches.values()].some(launch => launch.ending || launch.old.has(ws))) return;
    this.notice(sessionId, this.m().engineerFailure({ reason: this.m().engineerWindowLost }), "warning");
  }

  // With idleMs 0 (the service's --always-on) the hub stays up with no window
  // at all, so rig can start sessions from the topic; and while a topic
  // command runs, so its result reaches the topic.
  private alwaysOn(): boolean {
    return this.opts.idleMs <= 0 || (this.execs?.running() ?? 0) > 0 || this.machineQueries > 0 || this.rigLifecycle?.waiting === true;
  }

  private armIdle(): void {
    if (this.conns.size > 0 || !this.running || this.alwaysOn()) return;
    if (this.idleTimer) this.clearTimer(this.idleTimer);
    this.idleTimer = this.setTimer(() => {
      if (this.conns.size > 0 || this.alwaysOn()) return;
      this.idleExpired = true;
      if (this.deliverable() > 0) this.log.info(`no plugins connected — exiting once ${this.deliverable()} queued piece(s) reach Telegram`);
      this.maybeExit();
    }, this.opts.idleMs);
  }

  // Queued pieces that can still go out without the user fixing anything.
  private deliverable(): number {
    return this.outbox
      .sessions()
      .filter(s => !this.blocked.has(s))
      .reduce((n, s) => n + this.outbox.countOf(s), 0);
  }

  private maybeExit(): void {
    if (!this.idleExpired || !this.running || this.conns.size > 0 || this.deliverable() > 0 || this.machineOutbox.size > 0 || this.machineOutbox.busy || this.alwaysOn()) return;
    if (this.outbox.size) this.log.info(`no plugins connected — exiting; ${this.outbox.size} queued piece(s) wait on disk until the setup is fixed`);
    else this.log.info("no plugins connected — exiting");
    this.spawn(this.stop().then(() => this.opts.onExit()));
  }

  private send(ws: WS, msg: HubToPlugin): void {
    try {
      if (ws.send(JSON.stringify(msg)) !== 0) this.messagesTo.set(ws, (this.messagesTo.get(ws) ?? 0) + 1);
    } catch {}
  }

  private connOf(sessionId: string): WS | undefined {
    let found: WS | undefined;
    for (const ws of this.conns) if (ws.data.sessionId === sessionId) found = ws;
    return found;
  }

  private onHook(body: HookBody): void {
    if (!body.messagingSocket || !body.session_id || !body.transcript_path) return;
    // /cleanup edits this file; only one named after the session is trusted.
    if (basename(body.transcript_path) === `${body.session_id}.jsonl`) this.store.setTranscript(body.session_id, body.transcript_path);
    for (const ws of this.conns) {
      if (ws.data.windowKey === body.messagingSocket) {
        this.forwardHook(ws, body);
        return;
      }
    }
    this.pendingHooks.set(body.messagingSocket, { body, at: this.timers.now() });
  }

  private forwardHook(ws: WS, body: HookBody): void {
    this.send(ws, { type: "switchSession", sessionId: body.session_id, transcriptPath: body.transcript_path, cwd: body.cwd });
  }

  // --- plugin messages -----------------------------------------------------

  private onMessage(ws: WS, raw: string): void {
    this.messagesFrom.set(ws, (this.messagesFrom.get(ws) ?? 0) + 1);
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return;
    }
    const parsed = pluginToHub.safeParse(json);
    if (!parsed.success) {
      this.log.warn(`unknown message from window ${ws.data.windowKey ?? "?"}: ${raw.slice(0, LOGGED_MESSAGE_CHARS)}`);
      return;
    }
    const msg = parsed.data;
    try {
      this.dispatch(ws, msg);
    } catch (e) {
      this.log.error(`handling ${msg.type} failed: ${e}`);
    }
  }

  private dispatch(ws: WS, msg: PluginToHub): void {
    const sid = ws.data.sessionId;
    switch (msg.type) {
      case "hello": {
        if (msg.v !== PROTOCOL_VERSION) this.log.warn(`plugin protocol v${msg.v}, hub v${PROTOCOL_VERSION}`);
        ws.data = { ...ws.data, windowKey: msg.windowKey, busy: msg.busy, reportsSeen: msg.reportsSeen };
        // First, so nothing the window renders afterwards is in the wrong language.
        this.send(ws, { type: "language", language: this.lang });
        this.attachSession(ws, msg);
        this.log.info(`window ${msg.windowKey} connected, session ${msg.sessionId}, entrypoint ${msg.entrypoint ?? "not given"}, account ${ws.data.account ?? "not named"}`);
        this.askDefaultAccount(ws, msg.configDir);
        this.giveHeldResults(ws, msg.sessionId);
        const pending = this.pendingHooks.get(msg.windowKey);
        this.pendingHooks.delete(msg.windowKey);
        if (pending && this.timers.now() - pending.at < HOOK_TTL_MS) this.forwardHook(ws, pending.body);
        this.launched(ws, msg.sessionId);
        if (msg.busy) this.showTyping(ws);
        return;
      }
      case "session": {
        this.attachSession(ws, msg);
        this.log.info(`window ${ws.data.windowKey} switched to session ${msg.sessionId}`);
        this.launched(ws, msg.sessionId);
        return;
      }
      case "req":
        this.spawn(this.handleRequest(ws, msg));
        return;
      // The plugin sends only text written while the mode was on, so it is
      // delivered whatever the mode is now. The ack goes once it is on disk.
      case "send": {
        const target = msg.sessionId ?? sid;
        if (target) this.enqueue(target, msg.id, msg.text, msg.notify);
        else this.log.warn(`text from a window that has not said hello, not sent:
${msg.text}`);
        this.send(ws, { type: "ack", id: msg.id });
        return;
      }
      case "sendFiles":
        this.enqueueFiles(msg, ws);
        this.send(ws, { type: "ack", id: msg.id });
        return;
      case "permission":
        if (sid && this.store.get(sid)?.enabled) this.askPermission(sid, msg);
        return;
      case "title":
        if (sid) this.spawn(this.chain(sid, () => this.retitle(sid, msg.title)));
        return;
      case "card":
        this.onCard(msg);
        return;
      case "seen":
        for (const id of msg.messageIds) this.seen(id);
        return;
      // Shown at once, then renewed by the typing timer.
      case "busy":
        ws.data.busy = msg.busy;
        if (!msg.busy) {
          // Completed turns may have had their permission answered in the terminal.
          // Keep the cached card for existing button behavior, but it no longer blocks an update.
          if (sid && ![...this.conns].some(connection => connection.data.sessionId === sid && connection.data.busy)) {
            for (const permission of this.permissions.values()) if (permission.sessionId === sid) permission.settled = true;
          }
          return;
        }
        this.showTyping(ws);
        if (sid) this.dropLaunchNotices(sid);
        return;
      case "caughtUp":
        this.catchUps.get(msg.id)?.();
        return;
      case "dialog":
        this.onDialog(ws, msg.toolUseId, msg.questions);
        return;
    }
  }

  // "typing…" in the topic of a busy window's session while the mode is on.
  private showTyping(ws: WS): void {
    const sid = ws.data.sessionId;
    if (sid) this.showSessionTyping(sid);
  }

  private showSessionTyping(sid: string): void {
    const rec = sid ? this.store.get(sid) : undefined;
    const topicId = rec?.topicId;
    const api = this.opts.api;
    const groupId = this.opts.config().groupId;
    // A session with no topic yet has nothing to show typing in.
    if (!sid || !rec?.enabled || topicId === undefined || !api || !groupId || this.typingQueued.has(sid)) return;
    this.typingQueued.add(sid);
    this.typingQueue = this.typingQueue.then(() => {
      this.typingQueued.delete(sid);
      return api.sendTyping(groupId, topicId).then(
        () => {
          const failures = this.typingFailed.get(sid);
          if (!failures) return;
          this.typingFailed.delete(sid);
          this.log.info(`typing in the topic of session ${sid} works again after ${failures} failed attempt(s)`);
        },
        e => {
          const failures = this.typingFailed.get(sid) ?? 0;
          if (!failures) this.log.warn(`showing typing in the topic of session ${sid} failed: ${e}`);
          this.typingFailed.set(sid, failures + 1);
        },
      );
    });
    // The queued request is work that ends by itself, so `busy` counts it.
    this.spawn(this.typingQueue);
  }

  private async handleRequest(ws: WS, msg: Extract<PluginToHub, { type: "req" }>): Promise<void> {
    const sid = ws.data.sessionId;
    try {
      let result: unknown;
      if (!sid) throw new Error("window has not said hello");
      if (msg.op === "enable") result = await this.chain(sid, () => this.enable(sid, ws.data.cwd ?? "", ws.data.account, msg.title));
      else if (msg.op === "disable") result = this.setEnabled(sid, false, true);
      else result = await this.requireApi().downloadFile(msg.fileId, this.opts.inboxDir);
      this.send(ws, { type: "res", id: msg.id, ok: true, result });
    } catch (e) {
      this.send(ws, { type: "res", id: msg.id, ok: false, error: e instanceof TelegramError ? e.message : e instanceof Error ? e.message : String(e) });
    }
  }

  // Serializes everything that touches one session's topic.
  private chain<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(sessionId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.chains.set(sessionId, next.catch(() => {}));
    return next;
  }

  private requireApi(): TelegramApi {
    if (!this.opts.api) throw new SetupError("TELEGRAM_BOT_TOKEN is not set — put it into .env in the telegram-hub state dir and restart the hub");
    return this.opts.api;
  }

  private requireGroup(): string {
    const groupId = this.opts.config().groupId;
    if (!groupId) {
      throw new SetupError('groupId is not configured — set "groupId" in config.json in the telegram-hub state dir; hub.log lists the ids of chats the bot receives messages from');
    }
    return groupId;
  }

  private async enable(sessionId: string, cwd: string, account: string | undefined, title: string): Promise<EnableResult> {
    const api = this.requireApi();
    const groupId = this.requireGroup();
    // A renewed session has no topic of its own: it shows the one its successor took, and never makes another.
    const holder = this.store.topicHolder(sessionId);
    const held = holder === sessionId ? undefined : this.store.get(holder);
    if (held) return { topicTitle: topicName(held.project, held.title, this.m()), created: false };
    const existing = this.store.get(sessionId);
    if (existing) {
      if (title && existing.title !== title) await this.renameTopic(api, groupId, sessionId, existing, title);
      // A session that has no topic yet gets its topic now, not at its first message.
      const created = existing.topicId === undefined;
      if (created) await this.createTopic(api, groupId, sessionId);
      this.setEnabled(sessionId, true);
      return { topicTitle: topicName(existing.project, title || existing.title, this.m()), created };
    }
    const project = projectName(cwd);
    const topic = await api.createForumTopic(groupId, topicName(project, title, this.m()));
    this.store.set(sessionId, { topicId: topic.message_thread_id, title, project, enabled: true, ...(cwd ? { cwd } : {}), ...(account ? { account } : {}) });
    this.log.info(`created topic ${topic.message_thread_id} "${topic.name}" for session ${sessionId}`);
    this.pushState(sessionId);
    return { topicTitle: topicName(project, title, this.m()), created: true };
  }

  private async retitle(sessionId: string, title: string): Promise<void> {
    const rec = this.store.get(sessionId);
    if (!rec || !title || rec.title === title) return;
    // No topic yet: the title is only stored, and the topic is named with it when it is made.
    if (rec.topicId === undefined) {
      this.store.setTitle(sessionId, title);
      return;
    }
    if (!this.opts.api) return;
    const groupId = this.opts.config().groupId;
    if (!groupId) return;
    try {
      await this.renameTopic(this.opts.api, groupId, sessionId, rec, title);
    } catch (e) {
      this.log.warn(`renaming topic of ${sessionId} failed: ${e}`);
    }
  }

  private async renameTopic(api: TelegramApi, groupId: string, sessionId: string, rec: SessionRecord, title: string): Promise<void> {
    if (rec.topicId !== undefined) await api.editForumTopic(groupId, rec.topicId, topicName(rec.project, title, this.m()));
    this.store.setTitle(sessionId, title);
  }

  // Makes the topic of a session that has none, named with the stored title.
  private async createTopic(api: TelegramApi, groupId: string, sessionId: string): Promise<number> {
    const rec = this.store.get(sessionId);
    if (!rec) throw new Error(`session ${sessionId} is not known`);
    const topic = await api.createForumTopic(groupId, topicName(rec.project, rec.title, this.m()));
    this.store.setTopicId(sessionId, topic.message_thread_id);
    this.log.info(`created topic ${topic.message_thread_id} "${topic.name}" for session ${sessionId}`);
    return topic.message_thread_id;
  }

  // Every attachment applies the same window default to its session; topics remain lazy until the first text.
  private attachSession(ws: WS, msg: { sessionId: string; cwd: string; configDir?: string; entrypoint?: string; title?: string; successorOf?: string }): void {
    const account = accountOf(msg.configDir, this.opts.platform ?? PLATFORM) ?? ws.data.account;
    const entrypoint = msg.entrypoint ?? ws.data.entrypoint;
    const transcript = this.transcriptOf(msg.sessionId);
    const attachedOffset = transcript ? statSync(transcript).size : undefined;
    const left = ws.data.sessionId;
    ws.data = { ...ws.data, sessionId: msg.sessionId, cwd: msg.cwd, account, configDir: msg.configDir ?? ws.data.configDir, entrypoint, attachedOffset, launchedMode: undefined };
    // A window that moves on is gone from the session it left, as if it had disconnected; a resume of the same session is no move.
    if (left && left !== msg.sessionId) this.releaseSession(left);
    this.applyDefaultMode({ sessionId: msg.sessionId, cwd: msg.cwd, entrypoint, title: msg.title });
    this.store.setWhere(msg.sessionId, msg.cwd, account);
    if (msg.successorOf) this.inheritTopic(msg.sessionId, msg.successorOf, msg.cwd, account, msg.title);
    const title = msg.title;
    if (title) this.spawn(this.chain(msg.sessionId, () => this.retitle(msg.sessionId, title)));
    this.pushState(msg.sessionId);
  }

  // Session renewal: a session started with RAF_SUCCESSOR_OF takes the topic of the session it renews, so the
  // conversation goes on in the same topic. Accepted only for a known predecessor that has a topic and ran in the
  // same directory; any other claim is logged and the session gets a topic as usual. Done when the window says
  // hello, before the session writes anything, so the topic is never made twice; asking again changes nothing,
  // because the session then has the topic already.
  private inheritTopic(sessionId: string, predecessorId: string, cwd: string, account: string | undefined, title: string | undefined): void {
    if (this.store.get(sessionId)?.topicId !== undefined) return;
    const refuse = (reason: string): void => this.log.warn(`session ${sessionId} claims to renew ${predecessorId}, but ${reason}; it gets a topic of its own`);
    const pred = this.store.get(predecessorId);
    if (predecessorId === sessionId) return refuse("that is itself");
    if (!pred) return refuse("that session is not known");
    if (pred.topicId === undefined) return refuse("that session has no topic");
    if (!pred.cwd || !(this.opts.platform ?? PLATFORM).samePath(pred.cwd, cwd)) return refuse(`it runs in ${cwd}, not in ${pred.cwd ?? "an unknown directory"}`);
    this.store.moveTopic(predecessorId, sessionId, {
      title: title ?? "",
      project: pred.project,
      enabled: pred.enabled,
      ...(pred.disabledByUser ? { disabledByUser: true } : {}),
      cwd,
      ...(account ? { account } : {}),
    });
    this.log.info(`session ${sessionId} renews ${predecessorId}: topic ${pred.topicId} moved to it`);
    this.enqueue(sessionId, `renewed-${predecessorId}`, this.m().sessionRenewed({ id: sessionId.slice(0, SHORT_ID_CHARS) }), false, false);
  }

  // A terminal window is on by default; a record the user turned off stays off.
  private applyDefaultMode(msg: { sessionId: string; cwd: string; entrypoint?: string; title?: string }): void {
    if (msg.entrypoint !== CLI_ENTRYPOINT) return;
    const rec = this.store.get(msg.sessionId);
    if (!rec) {
      this.store.set(msg.sessionId, { title: msg.title ?? "", project: projectName(msg.cwd), enabled: true });
      return;
    }
    if (!rec.enabled && !rec.disabledByUser) this.store.setEnabled(msg.sessionId, true);
  }

  // byUser: the user's own tg_disable, which keeps the mode off across window restarts.
  private setEnabled(sessionId: string, on: boolean, byUser = false): boolean {
    this.store.setEnabled(sessionId, on, byUser);
    this.pushState(sessionId);
    // With the mode off the user answers in the terminal. The calls become dialogs there, so they are no
    // longer calls the hub has taken.
    if (!on) {
      const ids = this.taken.get(sessionId);
      for (const p of this.endPolls(sessionId, { decision: "none" }, this.m().pollMovedToTerminal).polls) if (p.toolUseId !== undefined) ids?.delete(p.toolUseId);
    }
    return on;
  }

  // The mode of a session whose owner wrote in its topic (a message or a command that runs) is on.
  private turnModeOn(sessionId: string): void {
    if (this.store.get(sessionId)?.enabled === false) this.setEnabled(sessionId, true);
  }

  private pushState(sessionId: string): void {
    const ws = this.connOf(sessionId);
    if (!ws) return;
    const rec = this.store.get(sessionId);
    this.send(ws, { type: "state", enabled: rec?.enabled ?? false, ...(rec ? { topicTitle: topicName(rec.project, rec.title, this.m()) } : {}) });
  }

  // --- permissions ----------------------------------------------------------

  // A prompt with a request id gets buttons; call details go below the head.
  private askPermission(sessionId: string, msg: Extract<PluginToHub, { type: "permission" }>): void {
    const f: Formatted = formatPermission(this.m(), msg.toolName, msg.inputPreview, MAX_PREVIEW_CHARS);
    if (!msg.requestId) return this.enqueue(sessionId, `perm-${randomUUID()}`, f.text, notifies("action"), false);
    const key = randomUUID().replaceAll("-", "").slice(0, PERMISSION_KEY_CHARS);
    this.permissions.set(key, { sessionId, requestId: msg.requestId, ...f });
    for (const old of this.permissions.keys()) {
      if (this.permissions.size <= MAX_PERMISSIONS) break;
      this.permissions.delete(old);
    }
    const buttons = [
      [
        { text: this.m().permissionAllow, data: `p:${key}:allow` },
        { text: this.m().permissionDeny, data: `p:${key}:deny` },
      ],
    ];
    if (this.outbox.add(`perm-${key}`, sessionId, [{ text: f.text, silent: !notifies("action"), buttons, ...(f.entities.length ? { entities: f.entities } : {}) }])) this.spawn(this.pump(sessionId));
  }

  // A button under a permission prompt: the answer goes to the session's
  // window, and the message shows it instead of the buttons.
  private async onPermissionPress(api: TelegramApi, groupId: string, press: { id: string; data: string; messageId: number; fromId: string }): Promise<void> {
    const m = press.data.match(/^p:(\w+):(allow|deny)$/);
    const behavior = m?.[2] === "allow" || m?.[2] === "deny" ? m[2] : undefined;
    const p = m?.[1] ? this.permissions.get(m[1]) : undefined;
    if (!m?.[1] || !behavior || !p) {
      await api.answerCallbackQuery(press.id, this.m().permissionStale).catch(e => this.log.warn(`answering a button press failed: ${e}`));
      await api.removeKeyboard(groupId, press.messageId).catch(e => this.log.warn(`removing the buttons failed: ${e}`));
      return;
    }

    const ws = this.connOf(p.sessionId);
    const delivered = ws !== undefined;
    const outcome = delivered ? (behavior === "allow" ? this.m().permissionAllowed : this.m().permissionDenied) : this.m().permissionNotDelivered;
    if (delivered) {
      this.permissions.delete(m[1]);

      this.send(ws, { type: "permissionReply", requestId: p.requestId, behavior });
      this.log.info(`permission ${p.requestId} of session ${p.sessionId}: ${behavior} by ${press.fromId}`);
    }
    await api.answerCallbackQuery(press.id, outcome).catch(e => this.log.warn(`answering a button press failed: ${e}`));
    await api.editMessageText(groupId, press.messageId, `${p.text}\n\n${outcome}`, p.entities).catch(e => this.log.warn(`editing a permission message failed: ${e}`));
  }

  // --- questions ------------------------------------------------------------

  // An AskUserQuestion call from the PreToolUse hook: the questions go to the
  // topic one at a time, and the promise settles with the topic's answer, or
  // with "none" when the call goes back to the terminal (the owner turned the
  // mode off, the hook gave up, the session ends), or with a deny when the
  // topic cannot take it (see askAgainReason). The agent can call
  // AskUserQuestion again while an earlier call still waits, so polls of one
  // session are served one after another: a later one waits unseen until the
  // earlier one ends, and an older poll is never ended by a newer one.
  // stream: where each accepted answer goes at once, for a hook that reads them (see QuestionFrame).
  private askQuestion(sessionId: string, questions: AskQuestion[], signal: AbortSignal, toolUseId?: string,
    stream?: (frame: QuestionFrame) => boolean, codexTurnKey?: string): Promise<QuestionDecision> {
    const key = randomUUID().replaceAll("-", "").slice(0, PERMISSION_KEY_CHARS);
    return new Promise(resolve => {
      const p: Poll = { key, sessionId, toolUseId, codexTurnKey, started: false, questions, answers: {}, index: 0, checked: new Set(), messageIds: [], outcomes: [], taken: [], heldIds: [], stream, done: false, resolve };
      this.polls.set(key, p);
      this.takeCall(sessionId, toolUseId);
      if (signal.aborted) {
        this.spawn(this.finishPoll(p, { decision: "none" }, this.m().pollHookEnded));
        return;
      }
      signal.addEventListener("abort", () => this.spawn(this.finishPoll(p, { decision: "none" }, this.m().pollHookEnded)), { once: true });
      this.log.info(`question poll ${key} for session ${sessionId}: ${questions.length} question(s)`);
      this.startNext(sessionId);
    });
  }

  // The session a question belongs to. The window's current session may differ from the hook's after a
  // session switch; the window knows the one with the topic.
  private questionSession(messagingSocket: string | undefined, hookSession: string): string {
    let target: WS | undefined;
    for (const ws of this.conns) if (messagingSocket !== undefined && ws.data.windowKey === messagingSocket) target = ws;
    return (target ?? this.connOf(hookSession))?.data.sessionId ?? hookSession;
  }

  // Notes that the hub handled a tool call of the session; a call without an id cannot be told apart later.
  private takeCall(sessionId: string, toolUseId: string | undefined): void {
    if (toolUseId === undefined) this.anonymousAsk.add(sessionId);
    else this.rememberCall(this.taken, sessionId, toolUseId);
    this.forgetDialogs(sessionId);
  }

  // Adds a call id to the session's set in `calls`, newest last. Past MAX_CALL_IDS the oldest ids go, but never
  // the id of an open poll of the session, which must stay taken until its poll ends.
  private rememberCall(calls: Map<string, Set<string>>, sessionId: string, toolUseId: string): void {
    const ids = calls.get(sessionId) ?? new Set<string>();
    ids.delete(toolUseId);
    ids.add(toolUseId);
    calls.set(sessionId, ids);
    this.trimCalls(calls, sessionId);
  }

  // Brings the session's set in `calls` back to MAX_CALL_IDS, oldest first, never dropping the id of an open poll
  // of the session. Runs whenever an id is added and whenever a poll ends, since ids kept only because their
  // polls were open stay over the bound until then.
  private trimCalls(calls: Map<string, Set<string>>, sessionId: string): void {
    const ids = calls.get(sessionId);
    if (!ids || ids.size <= MAX_CALL_IDS) return;
    const open = new Set(this.pollsOf(sessionId).map(p => p.toolUseId));
    for (const old of ids) {
      if (ids.size <= MAX_CALL_IDS) break;
      if (!open.has(old)) ids.delete(old);
    }
  }

  // A window reported an AskUserQuestion call that has no result in the transcript. When the hub did not
  // take the call, nothing has asked the owner: the session waits on a dialog in its terminal, and the
  // topic's messages wait behind it. The owner is told once per call.
  //
  // Every call the hub took is in `taken` before its hook returns, so before its tool_use is written to the
  // transcript: a call missing from `taken` is no hub poll, however short ago it was written. A supervised
  // session shows its terminal itself, and only a terminal (cli) session has a dialog to wait on.
  //
  // Whether a supervisor owns the session is a synchronous local check (its descriptor and a live supervisor
  // pid), not a request to it: a request that fails for a moment would give a false warning. With nothing
  // awaited between the checks and the notice, the call is marked warned exactly when the notice is sent.
  private onDialog(ws: WS, toolUseId: string, questions: string[]): void {
    const sid = ws.data.sessionId;
    if (!sid || ws.data.entrypoint !== CLI_ENTRYPOINT || !this.store.get(sid)?.enabled) return;
    if (this.taken.get(sid)?.has(toolUseId) || this.anonymousAsk.has(sid) || this.pollsOf(sid).length > 0) return;
    if (this.warnedDialogs.get(sid)?.has(toolUseId)) return;
    if (this.terminals?.supervised(sid)) return;
    this.rememberCall(this.warnedDialogs, sid, toolUseId);
    this.notice(sid, dialogWarning(this.m(), questions), "warning");
  }

  // The polls of a session in the order they came; the first is the shown one.
  private pollsOf(sessionId: string): Poll[] {
    return [...this.polls.values()].filter(p => p.sessionId === sessionId);
  }

  // The poll the owner sees now, if it is still the one a terminal key was made for.
  private shownPoll(sessionId: string, key: string, index: number): Poll {
    const p = this.polls.get(key);
    if (!p || p.sessionId !== sessionId || p.done || !p.started || p.index !== index || this.pollsOf(sessionId)[0] !== p) throw new Error("Question changed; use /terminal");
    return p;
  }

  // What the Codex /terminal screen shows: the conversation's command output and the question Codex waits on.
  private codexTerminalState(sessionId: string): CodexTerminalState {
    const status = this.engineers?.terminal(sessionId) ?? { active: false };
    const p = this.pollsOf(sessionId)[0];
    const q = p?.started && !p.done ? p.questions[p.index] : undefined;
    const active = status.active || this.codexRunning.has(sessionId);
    return { active, connected: active || status.output !== undefined, output: status.output ?? "",
      ...(p && q ? { question: { key: p.key, index: p.index, total: p.questions.length, header: q.header, question: q.question,
        options: q.options.map(o => ({ label: o.label, ...(o.description ? { description: o.description } : {}) })) } } : {}) };
  }

  // Starts the first poll of the session when it has not started yet: the window is asked for the text
  // the agent wrote before the call, then the question is queued.
  private startNext(sessionId: string): void {
    const p = this.pollsOf(sessionId)[0];
    if (!p || p.started) return;
    p.started = true;
    this.spawn(this.catchUp(sessionId, p.key).then(() => {
      if (!p.done) this.queueQuestion(p);
    }));
  }

  // Ends every poll of the session with one decision, the waiting ones too, without starting any of them.
  // `settled` is when their messages show the outcome.
  private endPolls(sessionId: string, decision: QuestionDecision | Refusal, outcome: string): { polls: Poll[]; settled: Promise<void> } {
    const polls = this.pollsOf(sessionId);
    const settled = Promise.all(polls.map(p => this.finishPoll(p, decision, outcome, false))).then(() => {});
    this.spawn(settled);
    return { polls, settled };
  }

  // The agent's text before the tool call reaches the hub only when the
  // window's tailer next reads the transcript, so the window is asked to
  // send it now; the question then queues behind it. Settles when the
  // window answers, or after catchUpMs: an older window never does.
  private catchUp(sessionId: string, key: string): Promise<void> {
    if (this.engineers?.provider() === "codex") return Promise.resolve();
    const ws = this.connOf(sessionId);
    if (!ws) return Promise.resolve();
    return new Promise(resolve => {
      const timer = this.setTimer(() => done(), this.opts.catchUpMs ?? CATCH_UP_MS);
      const done = () => {
        this.clearTimer(timer);
        this.catchUps.delete(key);
        resolve();
      };
      this.catchUps.set(key, done);
      this.send(ws, { type: "catchUp", id: key });
    });
  }

  private queueQuestion(p: Poll): void {
    const f = questionText(this.m(), p.questions, p.index);
    const piece = { text: f.text, silent: !notifies("action"), buttons: questionButtons(this.m(), p), ...(f.entities.length ? { entities: f.entities } : {}) };
    if (this.outbox.add(`poll:${p.key}:${p.index}`, p.sessionId, [piece])) this.spawn(this.pump(p.sessionId));
  }

  // Ends one poll. By default the next poll of the session, if any, starts; a bulk end of the session's
  // polls passes advance=false, since none is left to start. Every end goes through here, so this is the one
  // place that hands the poll's waiting text answer to the agent as ordinary messages: they were sent before
  // whatever the owner sends next, and go into the session's batch in this same tick, ahead of it.
  //
  // A Refusal is a deny for a technical end (the hub stopping, the window gone, the question not shown): its
  // reason is built here from the answers the poll already got, so the agent gets them with the reason and asks
  // only the rest. Whoever receives the deny prints it as it is: this is the one place that adds the answers
  // to such an end, for an old hook and a new one alike. The owner's cancel, the mode turned off and a session
  // restart carry nothing, since they drop the answers.
  private async finishPoll(p: Poll, ending: QuestionDecision | Refusal, outcome: string, advance = true): Promise<void> {
    if (p.done) return;
    const carried = typeof ending === "function" && Object.keys(p.answers).length > 0;
    const decision: QuestionDecision = typeof ending === "function" ? { decision: "deny", reason: ending(p.answers) } : ending;
    if (p.codexTurnKey && (decision.decision === "allow" || (decision.decision === "deny" && decision.reason === CANCEL_REASON))) {
      this.saveCodexPoll(p, decision.decision === "allow" ? p.answers : undefined, true);
    }
    p.done = true;
    // The poll has no more answers to stream; what it holds goes with it.
    p.stream = undefined;
    // Words kept in the inbox for the answers of this poll: the answers are with the agent (or dropped by the
    // owner's own word) now, so the next hub must not deliver them.
    this.markHeldSeen(p);
    this.polls.delete(p.key);
    this.forgetDialogs(p.sessionId);
    this.trimCalls(this.taken, p.sessionId);
    this.trimCalls(this.warnedDialogs, p.sessionId);
    this.catchUps.get(p.key)?.();
    const flushed = this.takeAnswer(p.key);
    if (advance) this.startNext(p.sessionId);
    p.outcomes[p.index] = outcome;
    p.resolve(decision);
    // The agent has the answers now (in the allow, or in the reason of a technical deny); with none, it never gets them.
    if (decision.decision === "allow" || carried) for (const id of p.taken) this.clearTaken(id);
    this.log.info(`question poll ${p.key} of session ${p.sessionId}: ${decision.decision}`);
    await Promise.all([flushed, this.showOutcome(p, p.index)]);
  }

  // A sent question shows its outcome instead of the buttons; one still in
  // the queue takes its outcome along when it goes.
  private async showOutcome(p: Poll, i: number): Promise<void> {
    const id = p.messageIds[i];
    const outcome = p.outcomes[i];
    const api = this.opts.api;
    const groupId = this.opts.config().groupId;
    if (id === undefined || outcome === undefined || !api || !groupId) return;
    const f = withOutcome(questionText(this.m(), p.questions, i), outcome);
    await api.editMessageText(groupId, id, f.text, f.entities).catch(e => this.log.warn(`editing a question message failed: ${e}`));
  }

  // The words of the answers a poll took stay in the terminal inbox (a killed hub does not lose them) until
  // they reached the agent: they are marked seen once the answer is with the hook (see answerPoll) or the poll
  // ends. What is written to the hook leaves the hub only after the step that writes it, so the mark comes a turn
  // of the event loop later. A kill between the two leaves the words in the inbox, so the next hub may deliver
  // them once more: an answer can come twice in that instant, never get lost.
  private markHeldSeen(p: Poll): void {
    const ids = p.heldIds;
    if (!ids?.length) return;
    p.heldIds = [];
    this.spawn(new Promise<void>(resolve => setImmediate(resolve)).then(() => this.terminalInbox?.seen(ids)));
  }

  private async answerPoll(p: Poll, answer: string): Promise<void> {
    const q = p.questions[p.index];
    const answers = { ...p.answers, [q.question]: answer };
    if (p.codexTurnKey) {
      this.saveCodexPoll(p, answers);
      this.markHeldSeen(p);
    }
    p.answers = answers;
    // A hook that reads the stream has the answer the moment it is accepted, so a hub killed after this cannot
    // take it back. The frame goes first, then the words are marked seen: the other order could lose them.
    if (p.stream?.({ answered: { question: q.question, answer } })) this.markHeldSeen(p);
    if (p.index + 1 < p.questions.length) {
      const i = p.index;
      p.outcomes[i] = answerLine(answer);
      p.index++;
      p.checked = new Set();
      // A text answer waiting for the question just answered is no answer to the next one: it goes to the
      // agent now, ahead of whatever the owner sends while the next question is not shown yet. When this
      // answer came from the group itself, the group is already taken and this does nothing.
      const flushed = this.takeAnswer(p.key);
      this.queueQuestion(p);
      await Promise.all([flushed, this.showOutcome(p, i)]);
      return;
    }
    await this.finishPoll(p, { decision: "allow", answers: { ...p.answers } }, answerLine(answer));
  }

  private saveCodexPoll(p: Poll, answers?: Record<string, string>, complete = false): void {
    if (!p.codexTurnKey) return;
    const pending = { ...this.store.get(p.sessionId)?.codexPollAnswers };
    if (answers) pending[p.key] = { turnKey: p.codexTurnKey, answers, complete };
    else delete pending[p.key];
    this.store.patch(p.sessionId, { codexPollAnswers: Object.keys(pending).length ? pending : undefined });
  }

  // A button under a question. The poll changes before any await, so a
  // second press right after sees the new state; every press gets one answer.
  private async onPollPress(api: TelegramApi, groupId: string, press: { id: string; data: string; messageId: number; fromId: string }): Promise<void> {
    const warn = (what: string) => (e: unknown) => this.log.warn(`${what} failed: ${e}`);
    const ack = (text?: string) => api.answerCallbackQuery(press.id, text).catch(warn("answering a button press"));
    const parsed = parsePollPress(press.data);
    const known = parsed ? this.polls.get(parsed.key) : undefined;
    // Nobody is left to take the answer: the session's polls are refused with a request to ask again and the button is stale.
    const closed = known && !this.isConnected(known.sessionId);
    if (known && closed) this.endPolls(known.sessionId, answers => askAgainReason("windowGone", answers), this.m().pollAskedAgain);
    // Only the shown poll of a session takes presses; a waiting one has no message.
    const p = closed || !known?.started ? undefined : known;
    const q = p?.questions[p.index];
    const action = parsed?.action;
    const valid = p && q && parsed?.index === p.index && action !== undefined && (typeof action === "number" ? action >= 1 && action <= q.options.length : action !== "done" || q.multiSelect);
    if (!valid || !p || !q || action === undefined) {
      await ack(this.m().pollStale);
      await api.removeKeyboard(groupId, press.messageId).catch(warn("removing the buttons"));
      return;
    }
    if (action === "cancel") {
      this.log.info(`question poll ${p.key} cancelled by ${press.fromId}`);
      // The button ends the shown poll only, and the next waiting one is then shown; the "!" message ends them all.
      const done = this.finishPoll(p, { decision: "deny", reason: CANCEL_REASON }, this.m().pollCancelled);
      await ack();
      await done;
      return;
    }
    if (action === "custom") {
      this.enqueue(p.sessionId, `qhint-${p.key}-${p.index}-${randomUUID()}`, this.m().pollCustomHint, notifies("info"), false);
      await ack();
      return;
    }
    if (action === "done") {
      if (!p.checked.size) {
        await ack(this.m().pollPickOne);
        return;
      }
      const done = this.answerPoll(p, checkedLabels(q, p.checked));
      await ack();
      await done;
      return;
    }
    if (!q.multiSelect) {
      const done = this.answerPoll(p, q.options[action - 1].label);
      await ack();
      await done;
      return;
    }
    if (p.checked.has(action)) p.checked.delete(action);
    else p.checked.add(action);
    const f = questionText(this.m(), p.questions, p.index);
    const buttons = questionButtons(this.m(), p);
    await ack();
    await api.editMessageText(groupId, press.messageId, f.text, f.entities, buttons).catch(warn("editing a question message"));
  }

  // A question's turn in the queue. A poll that ended meanwhile is not sent
  // when it never showed; a question answered or ended while queued goes
  // with its outcome and without buttons.
  private async sendQuestion(api: TelegramApi, groupId: string, sessionId: string, item: OutItem, key: string, i: number): Promise<void> {
    const p = this.polls.get(key);
    const outcome = p?.outcomes[i];
    if (!p) {
      this.log.info(`question poll ${key} ended before its question ${i + 1} was sent; skipping it`);
      return;
    }
    const { text } = item;
    const buttons = outcome === undefined ? questionButtons(this.m(), p) : undefined;
    const body = outcome === undefined ? text : `${text}\n\n${outcome}`;
    const { promise: settled, resolve: settle } = Promise.withResolvers<void>();
    const mine = { index: i, settled };
    p.sending = mine;
    try {
      const sent = await this.sendToTopic(api, groupId, sessionId, thread => api.sendMessage(groupId, thread, body, item.silent, item.entities, buttons));
      p.messageIds[i] = sent.message_id;
    } finally {
      if (p.sending === mine) p.sending = undefined;
      settle();
    }
    if (outcome === undefined && p.outcomes[i] !== undefined) await this.showOutcome(p, i);
  }

  // --- subagent cards -------------------------------------------------------

  // The first version of a card is queued like any text, so it keeps its place
  // among the session's messages; later versions edit that message, at most
  // every CARD_EDIT_MS.
  private onCard(msg: Extract<PluginToHub, { type: "card" }>): void {
    // A window started before cards carried entities still sends Markdown.
    const f = msg.entities ? { text: msg.text, entities: msg.entities } : toTelegram(msg.text);
    this.upsertCard(msg.sessionId, msg.id, f.text, f.entities, msg.final, undefined, msg.reopen, msg.replyTo);
  }

  // A subagent's card or a topic command's: buttons, when given, go under it.
  private upsertCard(sessionId: string, cardId: string, text: string, entities: Entity[], final: boolean, buttons?: Button[][], reopen = false, replyTo?: string, kind?: MessageKind): void {
    if (!this.store.get(sessionId)) return;
    const key = `${sessionId}:${cardId}`;
    const card = this.cards.get(key);
    // Only an explicit continuation may change a finished card.
    if (card?.done && !reopen) return;
    if (card) {
      const reopened = card.done && reopen;
      if (reopened) card.done = false;
      card.text = text;
      card.entities = entities;
      card.final = final;
      card.buttons = buttons;
      if (reopened) this.saveCards();
      if (card.messageId !== undefined) this.scheduleCardEdit(key, card);
      return;
    }
    this.cards.set(key, { text, entities, final, done: false, lastEdit: 0, editing: false, ...(buttons ? { buttons } : {}) });
    for (const old of this.cards.keys()) {
      if (this.cards.size <= MAX_CARDS) break;
      this.cards.delete(old);
    }
    this.saveCards();
    const [first] = formattedPieces({ text, entities });
    // The outbox remembers sent ids: a card sent anew needs a new one.
    if (first && this.outbox.add(`card-${randomUUID()}`, sessionId, [{ ...first, ...(kind ? { silent: !notifies(kind) } : {}), card: key, ...(replyTo ? { cardReplyTo: `${sessionId}:${replyTo}` } : {}) }])) this.spawn(this.pump(sessionId));
  }

  // On the card's creation, first send and end: its text in between is the
  // plugin's to send again.
  private saveCards(): void {
    if (!this.opts.cardsFile) return;
    try {
      saveCards(
        this.opts.cardsFile,
        [...this.cards].map(([key, c]) => [key, { text: c.text, entities: c.entities, done: c.done, ...(c.messageId !== undefined ? { messageId: c.messageId } : {}), ...(c.buttons ? { buttons: c.buttons } : {}) }]),
      );
    } catch (e) {
      this.log.warn(`saving subagent cards failed: ${e}`);
    }
  }

  private scheduleCardEdit(key: string, card: Card): void {
    if (card.timer || card.editing) return;
    if (card.shown && sameFormatted(card.shown, card) && JSON.stringify(card.shown.buttons ?? []) === JSON.stringify(card.buttons ?? [])) {
      if (card.final && !card.done) {
        card.done = true;
        this.saveCards();
      }
      return;
    }
    this.cardTimer(key, card, card.lastEdit + (this.opts.cardEditMs ?? CARD_EDIT_MS));
  }

  // Takes the next free slot for a card edit, no earlier than `earliest` and
  // not during a flood wait.
  private cardTimer(key: string, card: Card, earliest: number): void {
    const at = Math.max(earliest, this.nextCardEdit, this.opts.api?.floodEndsAt() ?? 0);
    this.nextCardEdit = at + (this.opts.cardGapMs ?? CARD_GAP_MS);
    card.timer = this.setTimer(
      () => {
        card.timer = undefined;
        this.spawn(this.editCard(key, card));
      },
      Math.max(0, at - this.timers.now()),
    );
  }

  private async editCard(key: string, card: Card): Promise<void> {
    if (!this.running || card.messageId === undefined || !this.opts.api) return;
    // The session's text goes first; the card takes a later slot.
    if (this.pumping.size || this.opts.api.floodEndsAt() > this.timers.now()) return this.cardTimer(key, card, this.timers.now());
    const shownVersion = { text: card.text, entities: card.entities, buttons: card.buttons };
    const f = cardFormat(shownVersion);
    card.editing = true;
    try {
      await this.opts.api.editMessageText(this.requireGroup(), card.messageId, f.text, f.entities, card.buttons);
      card.shown = shownVersion;
    } catch (e) {
      if (e instanceof TelegramError && /message is not modified/i.test(e.description)) card.shown = shownVersion;
      else if (e instanceof TelegramError && /message to edit not found/i.test(e.description)) {
        this.cards.delete(key);
        this.saveCards();
        return;
      } else if (e instanceof TelegramError && e.code !== TOO_MANY_REQUESTS) {
        // Retrying the same version cannot help; the next one may.
        this.log.warn(`Telegram did not take an edit of subagent card ${key}: ${e.description}`);
        card.shown = shownVersion;
      } else this.log.warn(`editing subagent card ${key} failed, retrying: ${e instanceof Error ? e.message : e}`);
    } finally {
      card.editing = false;
      card.lastEdit = this.timers.now();
    }
    if (this.cards.get(key) === card) this.scheduleCardEdit(key, card);
  }

  // --- delivery -------------------------------------------------------------

  // Puts text for a session's topic into the queue on disk and starts its
  // delivery. Throws only if the queue cannot be written; then the plugin gets
  // no ack and sends the text again. Agent text is Markdown: long formatted
  // text and tables go as rich messages, the rest as ordinary ones with
  // entities. The hub's own texts go as they are.
  private enqueue(sessionId: string, sourceId: string, text: string, notify: boolean, markdown = true, replaces?: { id: string; kind: ResolutionKind }, awaitsResult?: true): void {
    if (!this.store.get(sessionId)) {
      this.log.warn(`session ${sessionId} has no topic, text not sent:\n${text}`);
      return;
    }
    const pieces = (markdown ? markdownPieces(text) : textPieces(text, false)).map((p, i) => ({ ...p, silent: !(notify && i === 0), ...(i === 0 && replaces ? { resolution: { id: `cmd-${replaces.id}#0`, kind: replaces.kind } } : {}), ...(i === 0 && awaitsResult ? { keepId: true as const } : {}) }));
    if (pieces.length && this.outbox.add(sourceId, sessionId, pieces)) this.spawn(this.pump(sessionId));
  }

  // One queue item per Telegram send, so a retry never repeats an album that
  // already went out. The caption and the sound go with the first send.
  private enqueueFiles(msg: Extract<PluginToHub, { type: "sendFiles" }>, ws?: WS): void {
    const fail = (error: string) => {
      this.dropFiles(msg.files.filter(f => this.inFilesDir(f.path)));
      this.filesSent(msg.id, msg.sessionId, [error], ws);
    };
    const outside = msg.files.filter(f => !this.inFilesDir(f.path));
    if (outside.length) {
      this.log.error(`files outside ${this.opts.filesDir} refused for session ${msg.sessionId}: ${outside.map(f => f.path).join(", ")}`);
      return fail(`the hub sends only copies from ${this.opts.filesDir}`);
    }
    if (!this.store.get(msg.sessionId)) {
      this.log.warn(`session ${msg.sessionId} has no topic, files not sent: ${msg.files.map(f => f.name).join(", ")}`);
      return fail("This session has no Telegram topic yet — call tg_enable first.");
    }
    const formatted = toTelegram(msg.caption);
    const caption = hasVisibleText(formatted.text) ? formatted : undefined;
    const pieces = albums(msg.files.map(f => ({ ...f, kind: msg.asDocument ? "document" : kindOf(f.name, f.size) }))).map((files, i) => filesPiece(files, i === 0 ? caption : undefined, msg.notify && i === 0));
    if (this.outbox.add(msg.id, msg.sessionId, pieces)) {
      this.fileMessages.set(msg.id, { errors: [], ws });
      this.spawn(this.pump(msg.sessionId));
    } else if (!this.outbox.hasMessage(msg.id)) {
      // Sent before; the plugin re-sent it after a reconnect.
      this.filesSent(msg.id, msg.sessionId, [], ws);
    } else {
      const entry = this.fileMessages.get(msg.id);
      if (entry) entry.ws = ws;
    }
  }

  private inFilesDir(path: string): boolean {
    return isInside(this.opts.filesDir, path);
  }

  // Removes queued copies, their thumbnails and the message folder once it is empty.
  private dropFiles(files: { path: string }[]): void {
    for (const f of files) {
      if (!this.inFilesDir(f.path)) continue;
      try {
        rmSync(f.path, { force: true });
        rmSync(thumbPath(f.path), { force: true });
        rmdirSync(dirname(f.path));
      } catch {}
    }
  }

  private filesSent(id: string, sessionId: string, errors: string[], ws?: WS): void {
    const msg: HubToPlugin = { type: "filesSent", id, ...(errors.length ? { error: errors.join("; ") } : {}) };
    const target = ws && this.conns.has(ws) ? ws : this.connOf(sessionId);
    if (target) return this.send(target, msg);
    this.heldResults.set(sessionId, [...(this.heldResults.get(sessionId) ?? []), msg]);
  }

  private giveHeldResults(ws: WS, sessionId: string): void {
    for (const msg of this.heldResults.get(sessionId) ?? []) this.send(ws, msg);
    this.heldResults.delete(sessionId);
  }

  // A piece left the queue: its files are no longer needed, and the window
  // hears when the last send of its files is done.
  private settled(item: OutItem): void {
    if (item.files) this.dropFiles(item.files);
    const id = messageOf(item.id);
    const entry = this.fileMessages.get(id);
    if (!entry || this.outbox.hasMessage(id)) return;
    this.fileMessages.delete(id);
    this.filesSent(id, item.sessionId, entry.errors, entry.ws);
  }

  // Delivers a session's queue strictly in order: a piece leaves the queue
  // only after Telegram accepted it. Network and server failures are retried
  // for as long as it takes; a piece Telegram rejects is replaced by a notice.
  private async pump(sessionId: string): Promise<void> {
    if (this.pumping.has(sessionId)) return;
    this.pumping.add(sessionId);
    const base = this.opts.sendRetryBaseMs ?? SEND_RETRY_BASE_MS;
    const max = this.opts.sendRetryMaxMs ?? SEND_RETRY_MAX_MS;
    let failures = 0;
    try {
      while (this.running) {
        const item = this.outbox.head(sessionId);
        if (!item) break;
        try {
          await this.sendItem(sessionId, item);
          this.outbox.remove(item.id);
          if (!item.silent) this.log.info(`sent ${item.id} to session ${sessionId} with sound${item.rich ? " (rich)" : ""}`);
          this.settled(item);
          if (failures) this.log.info(`delivery to session ${sessionId} works again after ${failures} failed attempt(s)`);
          failures = 0;
          this.blocked.delete(sessionId);
          continue;
        } catch (e) {
          if (!this.running) break;
          const kind = classify(e);
          if (kind === "rejected") {
            this.onRejected(item, e);
            continue;
          }
          failures++;
          if (failures === 1) {
            const waiting = `${this.outbox.countOf(sessionId)} piece(s) wait`;
            this.log.warn(
              kind === "setup"
                ? `delivery to session ${sessionId} is blocked: ${e instanceof Error ? e.message : e} — fix the bot or group setup; ${waiting}, retrying every ${max / 1000} s`
                : `delivery to session ${sessionId} failed (${e instanceof Error ? e.message : e}); ${waiting}, retrying`,
            );
          }
          if (kind === "setup") {
            this.blocked.add(sessionId);
            this.maybeExit();
          }
          await this.sleep(kind === "setup" ? max : Math.min(base * 2 ** (failures - 1), max));
        }
      }
    } finally {
      this.pumping.delete(sessionId);
      if (!this.outbox.head(sessionId)) this.blocked.delete(sessionId);
      this.maybeExit();
    }
  }

  private async sendItem(sessionId: string, item: OutItem): Promise<void> {
    if (!this.store.get(sessionId)) {
      this.log.error(`session ${sessionId} lost its topic record, ${item.files ? `files not sent: ${names(item.files)}` : `text not sent:\n${item.text}`}`);
      return;
    }
    const api = this.requireApi();
    const groupId = this.requireGroup();
    const { rich, files: queued } = item;
    if (item.resolution) {
      const isProgress = item.resolution.kind === "progress";
      const messageId = isProgress ? this.outbox.peekMessageId(item.resolution.id) : this.outbox.takeMessageId(item.resolution.id);
      if (messageId !== undefined) {
        if (item.resolution.kind === "success" || isProgress) {
          try {
            await api.editMessageText(groupId, messageId, item.text, item.entities);
            return;
          } catch (e) {
            if (e instanceof TelegramError && e.code === 400 && /message is not modified/i.test(e.description)) return;
            this.log.warn(`editing queued ${isProgress ? "progress" : "result"} message ${messageId} failed: ${e}`);
            if (isProgress) return;
          }
        } else {
          await api.deleteMessage(groupId, messageId).catch(e => this.log.warn(`deleting queued notice ${messageId} failed: ${e}`));
        }
      }
      if (isProgress) return;
      const sent = await this.sendToTopic(api, groupId, sessionId, thread => api.sendMessage(groupId, thread, item.text, item.silent, item.entities, item.buttons));
      if (item.keepId) this.outbox.recordMessageId(item.id, sent.message_id);
      return;
    }
    if (rich) {
      const sent = await this.sendToTopic(api, groupId, sessionId, thread => api.sendRichMessage(groupId, thread, rich, item.silent));
      if (item.keepId) this.outbox.recordMessageId(item.id, sent.message_id);
      return;
    }
    const card = item.card ? this.cards.get(item.card) : undefined;
    if (item.card && card) {
      // The card may have changed while it waited in the queue.
      const shownVersion = { text: card.text, entities: card.entities, buttons: card.buttons };
      const f = cardFormat(shownVersion);
      const buttons = card.buttons;
      const replyTo = item.cardReplyTo ? this.cards.get(item.cardReplyTo)?.messageId : undefined;
      const sent = await this.sendToTopic(api, groupId, sessionId, thread => api.sendMessage(groupId, thread, f.text, item.silent, f.entities, buttons, replyTo));
      card.messageId = sent.message_id;
      card.shown = shownVersion;
      card.lastEdit = this.timers.now();
      this.saveCards();
      this.scheduleCardEdit(item.card, card);
      return;
    }
    // A notice that replaced a rejected question keeps its id but is plain text.
    const poll = item.notice ? null : POLL_ITEM.exec(item.id);
    if (!queued && poll) {
      const send = this.sendQuestion(api, groupId, sessionId, item, poll[1], Number(poll[2]));
      const tracked: Promise<void> = send.catch(() => undefined).finally(() => this.questionSends.delete(tracked));
      this.questionSends.add(tracked);
      return send;
    }
    if (!queued) {
      const { text } = item;
      const sent = await this.sendToTopic(api, groupId, sessionId, thread => api.sendMessage(groupId, thread, text, item.silent, item.entities, item.buttons));
      if (item.keepId) this.outbox.recordMessageId(item.id, sent.message_id);
      if (item.id.startsWith(LAUNCH_NOTICE)) this.launchNoticeSent(sessionId, item.id, sent.message_id, text);
      return;
    }
    const lost = queued.filter(f => !existsSync(f.path));
    if (lost.length) throw new LostFileError(`the queued copy is gone: ${lost.map(f => f.path).join(", ")}`);
    const files = await this.probeVideos(item.id, queued);
    await this.sendToTopic(api, groupId, sessionId, thread => api.sendFiles(groupId, thread, files, item.text, item.entities, item.silent));
  }

  // Videos are probed once, before their first send, and the result stays
  // with the queued piece; a thumbnail gone from disk is just not sent.
  private async probeVideos(itemId: string, queued: OutFile[]): Promise<OutFile[]> {
    let files = queued;
    if (files.some(f => f.kind === "video" && !f.video)) {
      const tools = this.opts.videoTools ?? DEFAULT_VIDEO_TOOLS;
      const probed: OutFile[] = [];
      for (const f of files) probed.push(f.kind === "video" && !f.video ? { ...f, video: await probeVideo(f.path, f.name, tools, this.log) } : f);
      this.outbox.setFiles(itemId, probed);
      files = probed;
    }
    return files.map(f => (f.video?.thumb && !existsSync(f.video.thumb) ? { ...f, video: { ...f.video, thumb: undefined } } : f));
  }

  // Before giving a piece up: a rich message Telegram cannot take goes as
  // plain text with entities, photos as documents, and formatting Telegram
  // cannot take is dropped.
  private onRejected(item: OutItem, e: unknown): void {
    const why = e instanceof TelegramError ? e.message : e instanceof Error ? e.message : String(e);
    if (item.rich) {
      this.log.warn(`Telegram rejected a rich message for session ${item.sessionId} (${why}); sending it as plain formatted text`);
      this.outbox.replace(item.id, textPieces(item.text, true).map((p, i) => ({ ...p, silent: item.silent || i > 0 })));
      return;
    }
    if (item.files?.some(f => f.kind === "photo") && e instanceof TelegramError && /PHOTO_|IMAGE_PROCESS_FAILED/i.test(e.description)) {
      this.log.warn(`Telegram rejected photos for session ${item.sessionId} (${why}); sending them as documents`);
      const files = item.files.map(f => (f.kind === "photo" ? { ...f, kind: "document" as const } : f));
      const caption = { text: item.text, entities: item.entities ?? [] };
      this.outbox.replace(item.id, albums(files).map((g, i) => filesPiece(g, i === 0 ? caption : undefined, !item.silent && i === 0)));
      return;
    }
    if (item.files && item.files.length > 1 && e instanceof TelegramError && e.code === TOO_LARGE) {
      this.log.warn(`Telegram rejected an album for session ${item.sessionId} as too large (${why}); sending its files one by one`);
      const caption = { text: item.text, entities: item.entities ?? [] };
      this.outbox.replace(item.id, item.files.map((f, i) => filesPiece([f], i === 0 ? caption : undefined, !item.silent && i === 0)));
      return;
    }
    if (item.entities?.length) {
      this.log.warn(`Telegram rejected a formatted message for session ${item.sessionId} (${why}); sending it without formatting`);
      this.outbox.dropEntities(item.id);
      return;
    }
    this.reject(item, e instanceof TelegramError ? e.description : why);
  }

  // Explicit beats silent: the topic learns that a message is missing, the
  // log keeps its text. Files the agent sent are the agent's to fix: it hears
  // of them through filesSent, the topic does not.
  private reject(item: OutItem, reason: string): void {
    if (item.files) {
      this.log.error(`Telegram did not take files for session ${item.sessionId}: ${reason}\n--- files ---\n${names(item.files)}\n--- end ---`);
      this.fileMessages.get(messageOf(item.id))?.errors.push(`${names(item.files)}: ${reason}`);
      this.outbox.remove(item.id);
      this.settled(item);
      return;
    }
    this.log.error(`Telegram rejected a message for session ${item.sessionId}: ${reason}\n--- text ---\n${item.text}\n--- end ---`);
    // A question the topic cannot show is refused, not left to a terminal dialog the owner cannot see; the
    // next poll of the session, if any, is shown.
    const pollKey = item.notice ? undefined : POLL_ITEM.exec(item.id)?.[1];
    const poll = pollKey ? this.polls.get(pollKey) : undefined;
    if (poll) this.spawn(this.finishPoll(poll, answers => notShownReason(answers), this.m().pollNotShown));
    if (item.notice) {
      this.outbox.remove(item.id);
      this.settled(item);
    } else { const f = toTelegram(this.m().telegramRejected({ reason: literal(reason) })); this.outbox.replaceWithNotice(item.id, f.text, f.entities); }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => {
      const onAbort = () => {
        this.clearTimer(timer);
        resolve();
      };
      const timer = this.setTimer(() => {
        this.abort.signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      this.abort.signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  // Text a window could not hand to a hub before it closed.
  private ingestSpool(): void {
    const dir = this.opts.spoolDir;
    if (!dir) return;
    let files: string[];
    try {
      files = readdirSync(dir).filter(f => f.endsWith(".json"));
    } catch {
      return;
    }
    for (const f of files) {
      const path = join(dir, f);
      try {
        const items = spoolItems.parse(JSON.parse(readFileSync(path, "utf8")));
        for (const it of items) {
          if (it.type === "sendFiles") this.enqueueFiles(it);
          else this.enqueue(it.sessionId, it.id, it.text, it.notify);
        }
        unlinkSync(path);
        this.log.info(`took ${items.length} message(s) from ${path}`);
      } catch (e) {
        const aside = `${path}.corrupt-${Date.now()}`;
        try {
          renameSync(path, aside);
        } catch {}
        this.log.error(`spool file ${path} is unreadable (${e}); kept as ${aside}`);
      }
    }
  }

  private async sendToTopic<T>(api: TelegramApi, groupId: string, session: string, send: (threadId: number) => Promise<T>): Promise<T> {
    // A renewed session that still writes (its last turn) writes into the topic its successor took, never into a new one.
    const sessionId = this.store.topicHolder(session);
    const rec = this.store.get(sessionId);
    if (!rec) throw new Error(`session ${sessionId} has no topic`);
    // A session with no topic yet gets one at its first message. The chain makes concurrent first messages share it.
    const threadId = rec.topicId ?? (await this.chain(sessionId, async () => this.store.get(sessionId)?.topicId ?? (await this.createTopic(api, groupId, sessionId))));
    try {
      return await send(threadId);
    } catch (e) {
      if (!isThreadNotFound(e)) throw e;
      // The topic was deleted by hand: give the session a new one.
      const newId = await this.createTopic(api, groupId, sessionId);
      this.log.warn(`topic ${threadId} of session ${sessionId} is gone, created ${newId}`);
      return await send(newId);
    }
  }

  // --- Telegram polling ----------------------------------------------------

  // getMe is a short request with a quick timeout, so it is what fights its way
  // through a flaky network; the long poll then reuses the warm connection.
  // A failed connect inside the long poll would otherwise hang for the whole
  // poll timeout.
  private async pollLoop(api: TelegramApi): Promise<void> {
    let offset = 0;
    let online = false;
    let wasOnline = false;
    let failures = 0;
    while (this.running) {
      if (!online) {
        try {
          const me = await api.getMe(this.abort.signal);
          this.log.info(wasOnline ? "Telegram polling works again" : `polling Telegram as @${me.username ?? me.id}`);
          if (!wasOnline) {
            this.botUsername = me.username;
            this.botId = me.id;
            // Updates before it were handled by an earlier hub; Telegram would send them again.
            if (this.opts.pollOffsetFile) offset = loadPollOffset(this.opts.pollOffsetFile, me.id);
            this.spawn(this.registerCommands(api));
          }
          online = wasOnline = true;
          this.botReady = true;
          if (!failures) this.spawn(this.resumeCodexInbox(api));
          if (this.terminals) this.spawn(this.terminals.scan());
          this.rigLifecycle?.ready();
          failures = 0;
        } catch (e) {
          if (!this.running) return;
          if (e instanceof TelegramError && e.code === 401) {
            this.log.error("bot token rejected by Telegram (401 Unauthorized) — fix TELEGRAM_BOT_TOKEN in .env and restart the hub; not polling");
            return;
          }
          this.log.warn(`Telegram unreachable (${e}); still trying`);
          await this.timers.sleep(this.opts.pollRetryBaseMs ?? POLL_RETRY_BASE_MS);
          continue;
        }
      }
      let updates: Update[];
      try {
        updates = await api.getUpdates(offset, this.opts.pollTimeoutSec ?? POLL_TIMEOUT_SEC, this.abort.signal);
        this.botReady = true;
        if (failures) this.log.info("Telegram polling works again");
        failures = 0;
      } catch (e) {
        if (!this.running) return;
        this.botReady = false;
        if (!(e instanceof TelegramError)) {
          this.log.warn(`getUpdates lost the connection (${e}); reconnecting`);
          online = false;
          this.botReady = false;
          continue;
        }
        failures++;
        const delay = Math.min((this.opts.pollRetryBaseMs ?? POLL_RETRY_BASE_MS) * failures, MAX_POLL_DELAY_MS);
        const conflict = e.code === 409;
        this.log.warn(`${conflict ? "getUpdates 409 Conflict — another poller uses this bot token" : `getUpdates failed: ${e}`}; retry in ${delay}ms`);
        await this.timers.sleep(delay);
        continue;
      }
      for (const u of updates) {
        // A stopping hub takes no more; the next one gets them again.
        if (!this.running) return;
        offset = Math.max(offset, u.update_id + 1);
        try {
          await this.handleUpdate(api, u);
        } catch (e) {
          // Not handled: the offset stays, and the next hub gets the update again.
          if (e instanceof DeliveryClosedError) return;
          this.log.error(`update ${u.update_id} failed: ${e}`);
        }
        this.savePollOffset(offset);
      }
    }
  }

  // Once an update is handled, which is also when the next getUpdates confirms it to Telegram.
  private savePollOffset(offset: number): void {
    if (!this.opts.pollOffsetFile || this.botId === undefined) return;
    try {
      savePollOffset(this.opts.pollOffsetFile, this.botId, offset);
    } catch (e) {
      this.log.warn(`saving the update offset failed: ${e}`);
    }
  }

  private async handleUpdate(api: TelegramApi, u: Update): Promise<void> {
    this.updatesInFlight++;
    try { await this.processUpdate(api, u); }
    finally { this.updatesInFlight--; }
  }

  private async processUpdate(api: TelegramApi, u: Update): Promise<void> {
    const cfg = this.opts.config();
    const press = routeCallback(u, cfg);
    if (press?.action === "ignore") {
      this.log.info(`ignored ${press.reason}`);
      if (press.id) await api.answerCallbackQuery(press.id).catch(e => this.log.warn(`answering a button press failed: ${e}`));
      return;
    }
    if (press?.data.startsWith("x:")) return this.onExecPress(api, press);
    if (press?.data.startsWith("t:")) {
      // A button answers only the relay that showed it: a Claude screen's button never reaches the Codex conversation.
      const outcome = this.engineers?.provider() === "codex"
        ? this.codexTerminals?.owns(press.data) ? await this.codexTerminals.press(press.data) : this.m().engineerPreviousTerminal
        : this.terminals ? await this.terminals.press(press.data) : "Terminal relay is not installed";
      await api.answerCallbackQuery(press.id, outcome).catch(error => this.log.warn(`terminal button: ${String(error)}`));
      return;
    }
    if (press?.data.startsWith("rig-disable:")) return this.onRigDisablePress(api, press);
    if (press?.data.startsWith("cm:")) return this.onCodexModePress(api, press);
    if (press?.data.startsWith("m:")) return this.onModePress(api, press);
    if (press?.data.startsWith(POLL_PREFIX) && cfg.groupId) return this.onPollPress(api, cfg.groupId, press);
    if (press && cfg.groupId) return this.onPermissionPress(api, cfg.groupId, press);
    const route = routeUpdate(u, cfg, this.store, id => this.isConnected(id), this.botUsername);
    const m = u.message;
    if (m) this.deliveryOrder(m);
    if (route.action === "ignore") {
      if (m) this.log.info(`ignored update from chat ${m.chat.id} (${m.chat.type}${m.chat.title ? ` "${m.chat.title}"` : ""}), sender ${m.from?.id}: ${route.reason}`);
      return;
    }
    if (!m) return;
    if (route.action === "machine") {
      const command = machineCommandOf(m.text ?? "", this.botUsername);
      if (command) this.runMachineCommand(command, m, { chatId: String(m.chat.id), topicId: route.topicId });
      return;
    }
    // Whether Telegram sent a reply's quote shows only in the raw update.
    const r = m.reply_to_message;
    if (r && !r.forum_topic_created && r.message_id !== m.message_thread_id) {
      const quote = m.quote ? `quote of ${Array.from(m.quote.text).length} chars${m.quote.is_manual ? "" : ", not manual"}` : "no quote";
      this.log.info(`message ${m.message_id} replies to ${r.message_id}: ${quote}; fields ${Object.keys(m).join(", ")}`);
    }
    const hubCmd = m.text !== undefined ? hubCommandOf(m.text, this.botUsername) : undefined;
    if (hubCmd && this.engineerSwitchDone) await this.engineerSwitchDone;
    if (hubCmd && this.engineers?.provider() === "codex" && ["run", "stop", "compact", "mode", "cleanup", "info", "terminal", "rename"].includes(hubCmd.name)) {
      return this.onCodexCommand(api, route.sessionId, hubCmd, m, this.engineers);
    }
    // Shell work is independent of the model's turn. Waiting for that turn here would
    // also block the Telegram updates that can answer its poll or stop it.
    if (hubCmd && this.engineers?.provider() === "codex" && ["pwsh", "cmd", "bash"].includes(hubCmd.name)) {
      return this.onHubCommand(route.sessionId, hubCmd, m);
    }
    if (hubCmd?.name === "terminal") {
      try {
        if (!this.terminals) throw new Error("Terminal relay is not installed");
        await this.terminals.command(route.sessionId, hubCmd.args);
      } catch (error) { this.notice(route.sessionId, error instanceof Error ? error.message : "Terminal unavailable; start it with /run", "warning"); }
      return;
    }
    if (hubCmd) {
      // The messages before the command reach the agent first.
      if (hubCmd.name !== "mode" && hubCmd.name !== "stop") await this.flushBatch(route.sessionId);
      if (hubCmd.name === "compact" && !hubCmd.args && await this.compactInTerminal(route.sessionId)) return;
      if (route.action === "inactive" && hubCmd.name === "cleanup") {
        return this.toInactive(api, route.sessionId, [m]);
      }
      return this.onHubCommand(route.sessionId, hubCmd, m);
    }
    // A message in the topic turns the mode on the moment it arrives, never at its delivery: a message that waits
    // in a batch, is held, replayed or handed over must not undo a tg_disable that came after it.
    this.turnModeOn(route.sessionId);
    const rest = await this.toPoll(api, route.sessionId, m);
    if (!rest) return;
    // Before the message is kept on disk: the next hub would otherwise get it from there and from Telegram.
    this.assertDeliveryOpen();
    this.terminalInbox?.add(route.sessionId, rest);
    if (this.engineerSwitchDone) await this.engineerSwitchDone;
    if (this.engineers?.provider() === "codex") return this.deliver(api, route.sessionId, rest);
    if (route.action === "inactive") {
      if (this.terminals && await this.terminals.running(route.sessionId)) {
        if (!this.hold(route.sessionId, { message: rest })) this.retainHeld(route.sessionId, [{ message: rest }]);
        await this.terminals.command(route.sessionId, "");
        return;
      }
    }
    if (route.action === "inactive") return this.toInactive(api, route.sessionId, [rest]);
    await this.deliver(api, route.sessionId, rest);
  }

  // A message sent after the open poll's question showed answers it; an
  // earlier one, or one sent while the question is not shown yet, reaches the
  // agent. A "!" message cancels the poll and goes on to the agent as an
  // ordinary message, since the agent waits for the answer and has no turn to
  // stop. Returns the message to deliver, or undefined when nothing is left of it.
  // A message belongs to the question shown when it came: while its photos download, the answer group it may
  // join waits, and if the question is over by then, the message goes to the agent.
  private async toPoll(api: TelegramApi, sessionId: string, m: Message): Promise<Message | undefined> {
    // The first poll of the session is the one shown; the others wait unseen and take no message.
    const p = this.pollsOf(sessionId)[0];
    if (!p) return m;
    const role = pollRole(m, this.botUsername);
    if (role === "pass") return m;
    if (role === "cancel") {
      // Ending the poll hands the answer messages still waiting to the agent, ahead of this one.
      this.endPolls(sessionId, { decision: "deny", reason: CANCEL_REASON }, this.m().pollCancelled);
      const plain = withoutInterrupt(m);
      return plain.text === "" ? undefined : plain;
    }
    let shownAs = p.messageIds[p.index];
    if (shownAs === undefined && p.sending?.index === p.index && !p.done) {
      // The question is on its way: its id is not known yet, and a reply may already be here. Whether the message
      // came after the question is for the ids to say, so wait for the send (a failed one leaves no id: ordinary message).
      const index = p.index;
      const resume = this.holdAnswer(p.key);
      try {
        await p.sending.settled;
      } finally {
        resume();
      }
      if (p.done || p.index !== index) return m;
      shownAs = p.messageIds[index];
    }
    if (shownAs === undefined || m.message_id <= shownAs || p.done) return m;
    const index = p.index;
    const resume = this.holdAnswer(p.key);
    let part: string;
    try {
      const text = m.text ?? m.caption ?? (m.rich_message ? await this.richContent(api, m.rich_message) : undefined);
      part = [text, await this.fileMark(api, m)].filter(s => s !== undefined && s !== "").join(" ");
    } finally {
      resume();
    }
    if (!part || p.done || p.index !== index) return m;
    this.addAnswer(api, p, m, part);
    return undefined;
  }

  // Stops the wait of an answer; the returned function starts it anew if the answer still waits. The time
  // held does not count towards the answer's age.
  private holdAnswer(key: string): () => void {
    const g = this.answerGroups.get(key);
    if (g) this.clearTimer(g.timer);
    const heldAt = this.timers.now();
    return () => {
      if (!g || this.answerGroups.get(key) !== g) return;
      g.deadline += this.timers.now() - heldAt;
      g.timer = this.answerTimer(key, g.deadline);
    };
  }

  // Like a batch, an answer goes once no message came for the quiet window, or once it is old enough.
  private answerTimer(key: string, deadline: number): ReturnType<typeof setTimeout> {
    const wait = Math.min(this.opts.batchQuietMs ?? BATCH_QUIET_MS, Math.max(0, deadline - this.timers.now()));
    return this.setTimer(() => this.spawn(this.takeAnswer(key)), wait);
  }

  // An answer message waits for the ones sent with it, like a batch.
  private addAnswer(api: TelegramApi, p: Poll, m: Message, part: string): void {
    // Before anything changes, like every other way a message is kept: a stopped hub neither groups nor keeps it.
    this.assertDeliveryOpen();
    // The words wait in memory up to the quiet window, so a hub killed meanwhile would lose them: they are kept
    // on disk like any topic message from the moment they join, and marked seen once they are an answer the hook
    // has (see markHeldSeen) or the agent has them.
    this.terminalInbox?.add(p.sessionId, m);
    const g = this.answerGroups.get(p.key);
    if (g && g.index === p.index) {
      g.messages.push(m);
      g.parts.push(part);
      this.clearTimer(g.timer);
      g.timer = this.answerTimer(p.key, g.deadline);
      return;
    }
    if (g) this.spawn(this.takeAnswer(p.key));
    const deadline = this.timers.now() + (this.opts.batchMaxMs ?? BATCH_MAX_MS);
    this.answerGroups.set(p.key, { api, poll: p, index: p.index, messages: [m], parts: [part], deadline, timer: this.answerTimer(p.key, deadline) });
  }

  // The waiting messages answer their question, their parts after blank
  // lines; when the question was answered or the poll ended meanwhile,
  // they go on to the agent instead.
  private async takeAnswer(key: string): Promise<void> {
    const g = this.answerGroups.get(key);
    if (!g) return;
    this.answerGroups.delete(key);
    this.clearTimer(g.timer);
    const p = g.poll;
    if (p.done || p.index !== g.index) {
      // All of them start in this tick, in order: none of the owner's later messages can slip between them.
      await Promise.all(g.messages.map(m => this.deliver(g.api, p.sessionId, m)));
      return;
    }
    this.log.info(`question poll ${key}: answered by message(s) ${g.messages.map(m => m.message_id).join(", ")}`);
    // Like an inbound message, an answer shows ✍ while the agent does not have it.
    if (this.connOf(p.sessionId)?.data.reportsSeen) {
      for (const m of g.messages) {
        this.reactLater(m.message_id);
        p.taken.push(m.message_id);
      }
    }
    // Kept in the inbox until the answer is out (answerPoll) or the poll ends.
    p.heldIds = [...(p.heldIds ?? []), ...g.messages.map(m => m.message_id)];
    // The answer words belong to the engineer that asked: the other one never takes them as a command.
    this.terminalInbox?.hand(g.messages.map(m => m.message_id), p.codexTurnKey ? "codex" : "claude");
    await this.answerPoll(p, g.parts.join("\n\n"));
  }

  // Messages for a session without a window: kept for its start under way,
  // else `rig session run` starts it with them held until it connects.
  private async toInactive(_api: TelegramApi, sessionId: string, messages: Message[]): Promise<void> {
    this.assertDeliveryOpen();
    const rest = messages.filter(m => !this.hold(sessionId, { message: m }));
    if (!rest.length) return;
    return this.launch(sessionId, undefined, rest.map(m => ({ message: m })));
  }

  private assertDeliveryOpen(): void {
    if (this.deliveryClosed) throw new DeliveryClosedError("the hub has stopped");
  }

  // A message handed to one chief engineer counts as delivered for the topic, whatever became of the turn: a restart
  // or a switch never gives it to the other engineer as a fresh command. Those messages are taken off the inbox here.
  // What the first engineer had of them reaches the other only as untrusted history (the next handoff).
  private withoutHandedOver(sessionId: string, messages: Message[]): Message[] {
    const inbox = this.terminalInbox;
    if (!inbox) return messages;
    let current: "claude" | "codex" | undefined;
    try { current = this.engineers?.provider(); } catch { return messages; }
    if (!current) return messages;
    const kept: Message[] = [];
    for (const message of messages) {
      const to = inbox.handedTo(message.message_id);
      if (!to || to === current) { kept.push(message); continue; }
      this.log.info(`message ${message.message_id} of session ${sessionId} was handed to ${to}: not given to ${current} again`);
      inbox.seen([message.message_id]);
      this.deliveredItems.add(message);
      if (to === "codex" && this.store.get(sessionId)) this.store.patch(sessionId, { claudeHandoffPending: true });
    }
    return kept;
  }

  // A topic message joins the session's waiting batch; a "!" message sends it
  // and starts its own.
  private async deliver(api: TelegramApi, sessionId: string, m: Message): Promise<void> {
    this.assertDeliveryOpen();
    if (this.engineerSwitchDone) {
      // The poll loop must keep accepting approvals and /stop while a model turn waits.
      this.spawn(this.queueBatch(sessionId, api, [m]));
      return;
    }
    // Codex has no window to wait for: its messages gather in the same quiet window as Claude's and go as one turn.
    if (this.engineers?.provider() === "codex") {
      if (this.codexRetries.get(sessionId)?.timer === undefined) this.codexRetries.delete(sessionId);
    } else {
      if (this.hold(sessionId, { message: m })) return;
      if (!this.connOf(sessionId)) return this.toInactive(api, sessionId, [m]);
      // Held messages are still being handed over: this one goes after the
      // older ones.
      const open = this.replays.get(sessionId);
      if (open) return void this.keepInOrder(open.held, { message: m });
    }
    if (isInterrupt(m)) this.spawn(this.flushBatch(sessionId));
    const quietMs = this.opts.batchQuietMs ?? BATCH_QUIET_MS;
    const b = this.batches.get(sessionId);
    if (b) {
      b.messages.push(m);
      this.clearTimer(b.quietTimer);
      b.quietTimer = this.setTimer(() => this.spawn(this.flushBatch(sessionId)), quietMs);
      return;
    }
    this.batches.set(sessionId, {
      api,
      messages: [m],
      quietTimer: this.setTimer(() => this.spawn(this.flushBatch(sessionId)), quietMs),
      maxTimer: this.setTimer(() => this.spawn(this.flushBatch(sessionId)), this.opts.batchMaxMs ?? BATCH_MAX_MS),
    });
  }

  // Sends the session's waiting batch after the batches sent before it;
  // resolves once all of them are in the window.
  private flushBatch(sessionId: string): Promise<void> {
    const b = this.batches.get(sessionId);
    if (b) {
      this.batches.delete(sessionId);
      this.clearTimer(b.quietTimer);
      this.clearTimer(b.maxTimer);
      this.queueBatch(sessionId, b.api, b.messages);
    }
    return this.batchSends.get(sessionId) ?? Promise.resolve();
  }

  private queueBatch(sessionId: string, api: TelegramApi, messages: Message[], retry = false): Promise<void> {
    for (const message of messages) this.deliveryOrder(message);
    const entry: QueuedBatch = { messages, captured: false, ...(retry ? { retry: true as const } : {}) };
    const items = this.batchItems.get(sessionId) ?? new Set<QueuedBatch>();
    items.add(entry);
    this.batchItems.set(sessionId, items);
    const prev = this.batchSends.get(sessionId) ?? Promise.resolve();
    const next = prev
      .then(() => entry.captured ? undefined : this.sendBatch(api, sessionId, messages, entry))
      .catch(e => this.log.error(`delivering messages ${messages.map(m => m.message_id).join(", ")} to session ${sessionId} failed: ${e}`));
    this.batchSends.set(sessionId, next);
    void next.then(() => {
      items.delete(entry);
      if (!items.size && this.batchItems.get(sessionId) === items) this.batchItems.delete(sessionId);
      if (this.batchSends.get(sessionId) === next) this.batchSends.delete(sessionId);
    });
    return next;
  }

  // One message goes as before, with its attachment in the meta; several go
  // as one notification, their texts after blank lines and their files named
  // in the text.
  private async sendBatch(api: TelegramApi, sessionId: string, messages: Message[], entry: QueuedBatch): Promise<void> {
    if (this.engineerSwitchDone) await this.engineerSwitchDone;
    messages = this.withoutHandedOver(sessionId, messages);
    if (!messages.length && !entry.retry) return;
    try {
      if (this.engineers?.provider() === "codex") {
        await this.runCodexBatch(api, sessionId, messages);
        return;
      }
      if (!messages.length) return;
    } catch (error) {
      this.notice(sessionId, this.m().engineerFailure({ reason: error instanceof Error ? error.message : String(error) }), "warning");
      // A turn that never started can be given again once the connection is back (see redelivery.ts).
      this.scheduleCodexRetry(sessionId);
      throw error;
    }
    const remaining = messages.filter(message => !this.hold(sessionId, { message }));
    if (!remaining.length) return;
    messages = remaining;
    const [first, ...rest] = messages;
    if (!first) return;
    const ws = this.connOf(sessionId);
    const ids = messages.map(m => m.message_id);
    // The window closed while the batch waited: the messages go the way of
    // ones for an inactive session, so none is lost.
    if (!ws) {
      const what = rest.length ? `messages ${ids.join(", ")}` : `message ${first.message_id}`;
      // A hub that stops starts no window: nobody would hand it the messages.
      if (!this.running) return this.log.warn(`session ${sessionId} has no window and the hub is stopping: ${what} not delivered`);
      this.log.info(`session ${sessionId} has no window for ${what}`);
      return this.toInactive(api, sessionId, messages);
    }
    // Only the first message of a batch can interrupt: a "!" message starts
    // its own batch. The agent gets the text without the "!".
    const interrupt = isInterrupt(first);
    const flag = interrupt ? { interrupt: true as const } : {};
    const head = interrupt ? withoutInterrupt(first) : first;
    if (!rest.length) {
      const { content, meta } = await this.inboundOf(api, head);
      if (entry.captured) return;
      if (this.rerouteBatch(sessionId, ws, messages)) return;
      if (ws.data.reportsSeen) this.reactLater(first.message_id);
      await this.sendEngineerInbound(ws, sessionId, { type: "inbound", content, meta, ...flag });
      this.handToWindow(ids, ws);
      for (const message of messages) this.deliveredItems.add(message);
      this.log.info(`message ${first.message_id} in topic ${first.message_thread_id} → session ${sessionId}: ${shapeOf(first, content)}`);
      return;
    }
    const parts: string[] = [];
    for (const m of [head, ...rest]) parts.push(await this.itemContent(api, m));
    // A lone "!" leaves an empty first part.
    const content = parts.filter(p => p !== "").join("\n\n");
    if (entry.captured) return;
    if (this.rerouteBatch(sessionId, ws, messages)) return;
    if (ws.data.reportsSeen) {
      for (const id of ids) this.reactLater(id);
      this.batchIds.set(first.message_id, rest.map(m => m.message_id));
      const oldest = this.batchIds.keys().next();
      if (this.batchIds.size > MAX_BATCH_IDS && !oldest.done) this.batchIds.delete(oldest.value);
    }
    await this.sendEngineerInbound(ws, sessionId, { type: "inbound", content, meta: { ...baseMeta(first), message_ids: ids.join(",") }, ...flag });
    this.handToWindow(ids, ws);
    for (const message of messages) this.deliveredItems.add(message);
    this.log.info(`messages ${ids.join(", ")} in topic ${first.message_thread_id} → session ${sessionId}: ${messages.map(kindOfMessage).join(", ")}, ${content.length} chars`);
  }

  // The messages of one quiet window are one turn of the Codex engineer, as they are one request to Claude, their texts
  // after blank lines in the order they were sent. A message a turn was already started for (before a restart) keeps
  // that turn: it is never run again. What an earlier failed connection left unread goes first.
  private async runCodexBatch(api: TelegramApi, sessionId: string, batch: Message[]): Promise<void> {
    const engineers = this.engineers!;
    const inbox = this.terminalInbox;
    const asked = new Set(batch.map(message => message.message_id));
    const messages = [...this.unread(sessionId, "codex").filter(message => !asked.has(message.message_id)), ...batch]
      .sort((a, b) => a.message_id - b.message_id);
    if (!messages.length) return;
    this.codexRunning.add(sessionId);
    this.showSessionTyping(sessionId);
    // From here the messages are Codex's, however the turns end: a failed turn keeps its checkpoint, and Claude never
    // gets them as a command (see withoutHandedOver). A turn that never started leaves them to be given again.
    const ids = messages.map(message => message.message_id);
    inbox?.hand(ids, "codex");
    for (const id of ids) this.codexInFlight.add(id);
    try {
      for (const { messages: group, key, text } of this.codexGroups(sessionId, messages)) {
        this.cancelCodexReview(sessionId);
        const groupIds = group.map(message => message.message_id);
        const images: string[] = [];
        // Only the first message of a batch can interrupt: a "!" message starts its own batch.
        const parts: string[] = [];
        if (text === undefined) for (const [index, message] of group.entries()) parts.push(await this.itemContent(api, index === 0 && isInterrupt(message) ? withoutInterrupt(message) : message, images));
        // A turn that was started before is asked again with its own words: the router answers from its checkpoint.
        const content = text ?? parts.filter(part => part !== "").join("\n\n");
        this.codexImages.set(sessionId, new Set(images));
        const questions = new AbortController();
        this.codexQuestionTurns.set(sessionId, { key, cancellation: questions });
        let answer: string | undefined;
        let completedTurn = false;
        try {
          answer = await engineers.run(sessionId, key, content, images,
            this.opts.rigDir ? () => { completedTurn = true; } : undefined,
            (itemId, text) => this.enqueue(sessionId, `codex-progress-${sessionId}-${key}-${itemId}`, text, false, true));
        } catch (error) {
          if (!(error instanceof CodexSessionStopped)) throw error;
          // The owner cancelled this turn. Later messages in the same batch still need delivery.
        } finally {
          questions.abort();
          this.codexQuestionTurns.delete(sessionId);
        }
        if (answer !== undefined) this.enqueue(sessionId, `codex-${sessionId}-${key}`, answer, true, true);
        inbox?.seen(groupIds);
        for (const id of groupIds) this.codexInFlight.delete(id);
        for (const message of group) this.deliveredItems.add(message);
        const review = completedTurn ? this.store.get(sessionId)?.codexReview : undefined;
        if (review?.ownerKey === key) this.spawn(this.reflectCodex(sessionId, review));
      }
      this.clearCodexRetry(sessionId);
    } finally {
      for (const id of ids) this.codexInFlight.delete(id);
      this.codexImages.delete(sessionId);
      this.codexRunning.delete(sessionId);
    }
  }

  // The turns of a batch: messages a turn was started for before stay in that turn, under its key and with its words,
  // whatever its state (the router answers from its checkpoint and never runs it again, however the messages are
  // regrouped); the others are one new turn, in order.
  private codexGroups(sessionId: string, messages: Message[]): { messages: Message[]; key: string; text?: string }[] {
    const record = this.store.get(sessionId);
    const checkpoints = [...Object.values(record?.codexCheckpoints ?? {}), ...(record?.codexCheckpoint ? [record.codexCheckpoint] : [])]
      .map(checkpoint => ({ checkpoint, ids: keyMessageIds(checkpoint.key) })).filter(({ ids }) => ids.length > 0);
    const turns: { messages: Message[]; key: string; text?: string }[] = [];
    let fresh: Message[] = [];
    const flush = () => { if (fresh.length) turns.push({ messages: fresh, key: turnKey(fresh.map(message => message.message_id)) }); fresh = []; };
    const placed = new Set<number>();
    for (const message of messages) {
      if (placed.has(message.message_id)) continue;
      const started = checkpoints.find(({ ids }) => ids.includes(message.message_id));
      if (!started) { fresh.push(message); continue; }
      flush();
      const group = messages.filter(other => started.ids.includes(other.message_id));
      for (const other of group) placed.add(other.message_id);
      turns.push({ messages: group, key: started.checkpoint.key, text: started.checkpoint.text });
    }
    flush();
    return turns;
  }

  // Codex opens its connection with a turn, so a connection that failed before the turn started has nothing that
  // comes back by itself: the hub opens one after growing pauses, silently (the owner was told of the failure), and
  // gives the unread messages again once it is open.
  private scheduleCodexRetry(sessionId: string): void {
    const known = this.codexRetries.get(sessionId);
    if (!this.running || known?.timer !== undefined) return;
    const pause = CODEX_RETRY_MS[known?.attempt ?? 0];
    if (pause === undefined || !this.unread(sessionId, "codex").length) return;
    const retry: { attempt: number; timer?: ReturnType<typeof setTimeout> } = { attempt: (known?.attempt ?? 0) + 1 };
    retry.timer = this.setTimer(() => { retry.timer = undefined; this.spawn(this.retryCodex(sessionId)); }, pause);
    this.codexRetries.set(sessionId, retry);
  }

  private async retryCodex(sessionId: string): Promise<void> {
    const engineers = this.engineers;
    const api = this.opts.api;
    if (!this.running || !engineers || !api || !this.unread(sessionId, "codex").length) return;
    try { await engineers.prepare(sessionId); }
    catch { return this.scheduleCodexRetry(sessionId); }
    // Queued behind whatever runs now; the unread messages are taken when its turn comes, none twice.
    await this.queueBatch(sessionId, api, [], true);
  }

  private clearCodexRetry(sessionId: string): void {
    const retry = this.codexRetries.get(sessionId);
    if (retry?.timer !== undefined) this.clearTimer(retry.timer);
    this.codexRetries.delete(sessionId);
  }

  // The messages are with the window. A plugin that reports what the agent has takes them off the inbox with that
  // report; one that does not has them as soon as they are sent.
  private handToWindow(ids: number[], ws: WS): void {
    this.terminalInbox?.hand(ids, "claude");
    if (!ws.data.reportsSeen) return this.terminalInbox?.seen(ids);
    for (const id of ids) this.handedWindows.set(id, ws);
  }

  private async resumeCodexInbox(api: TelegramApi): Promise<void> {
    if (this.engineers?.provider() !== "codex") return;
    for (const [sessionId, held] of this.retained) {
      const messages = held.flatMap(item => "message" in item ? [item.message] : []);
      if (!messages.length) continue;
      this.retained.delete(sessionId);
      this.spawn(this.queueBatch(sessionId, api, messages));
    }
  }

  private async sendEngineerInbound(ws: WS, sessionId: string, message: Extract<HubToPlugin, { type: "inbound" }>): Promise<void> {
    const pending = this.store.get(sessionId)?.claudeHandoffPending;
    const history = pending && this.engineers ? await this.engineers.handoff(sessionId) : "";
    if (this.connOf(sessionId) !== ws) throw new Error("Claude disconnected before the handoff was delivered");
    const before = this.messagesTo.get(ws) ?? 0;
    this.send(ws, history ? { ...message, content: `${this.m().engineerHistory}\n\n${history}\n\n${this.m().engineerCurrentMessage}\n${message.content}` } : message);
    if ((this.messagesTo.get(ws) ?? 0) === before) throw new Error("Claude did not accept the incoming message");
    if (pending) this.store.patch(sessionId, { claudeHandoffPending: false });
  }

  // A message of a batch: its own text first, then its files named.
  private async itemContent(api: TelegramApi, m: Message, images?: string[]): Promise<string> {
    const text = m.text ?? m.caption ?? (m.rich_message ? await this.richContent(api, m.rich_message, images) : undefined);
    const mark = await this.fileMark(api, m, images);
    return withContext(m, [text, mark].filter(s => s !== undefined && s !== "").join(" "), this.botId);
  }

  private async fileMark(api: TelegramApi, m: Message, images?: string[]): Promise<string | undefined> {
    const best = m.photo?.at(-1);
    if (best) {
      try {
        const path = await api.downloadFile(best.file_id, this.opts.inboxDir);
        if (!images) return `(photo: ${path})`;
        images.push(path);
        return m.caption ? undefined : "(photo)";
      } catch (e) {
        this.log.warn(`photo download failed: ${e}`);
        return media("photo", undefined, best.file_id);
      }
    }
    if (m.document) return media("document", safeName(m.document.file_name), m.document.file_id);
    if (m.voice) return media("voice", undefined, m.voice.file_id);
    if (m.audio) return media("audio", safeName(m.audio.title) ?? safeName(m.audio.file_name), m.audio.file_id);
    if (m.video) return media("video", safeName(m.video.file_name), m.video.file_id);
    if (m.video_note) return media("video note", undefined, m.video_note.file_id);
    if (m.sticker) return media("sticker", m.sticker.emoji, m.sticker.file_id);
    return undefined;
  }

  private reactLater(messageId: number): void {
    const timer = this.setTimer(() => {
      this.reactionTimers.delete(messageId);
      this.react(messageId, TAKEN_REACTION);
    }, this.opts.reactionDelayMs ?? REACTION_DELAY_MS);
    this.reactionTimers.set(messageId, timer);
  }

  // The agent has the message: ✍ comes off, or never goes on. A batch is
  // seen by its first message, so its other messages are cleared with it.
  private seen(messageId: number): void {
    const others = this.batchIds.get(messageId);
    for (const id of [messageId, ...(others ?? [])]) this.handedWindows.delete(id);
    this.terminalInbox?.seen([messageId, ...(others ?? [])]);
    this.batchIds.delete(messageId);
    for (const id of others ?? []) this.clearTaken(id);
    this.clearTaken(messageId);
  }

  private clearTaken(messageId: number): void {
    const timer = this.reactionTimers.get(messageId);
    if (timer === undefined) return this.react(messageId, undefined);
    this.clearTimer(timer);
    this.reactionTimers.delete(messageId);
  }

  // The bot's reaction on a topic message: set, or taken off without an
  // emoji. One message's changes go in the order they were asked for, so a
  // slow set cannot land after the clear that followed it.
  private react(messageId: number, emoji: string | undefined): void {
    const api = this.opts.api;
    const groupId = this.opts.config().groupId;
    if (!api || !groupId) return;
    const prev = this.reactions.get(messageId) ?? Promise.resolve();
    const next = prev
      .then(() => api.setMessageReaction(groupId, messageId, emoji))
      .then(
        () => {},
        e => this.log.warn(`${emoji ? "setting" : "clearing"} the reaction on message ${messageId} failed: ${e}`),
      );
    this.reactions.set(messageId, next);
    void next.then(() => {
      if (this.reactions.get(messageId) === next) this.reactions.delete(messageId);
    });
  }

  // --- starting and stopping sessions --------------------------------------

  // A starting session keeps what comes for it until it connects; false when
  // the session is not starting.
  private hold(sessionId: string, h: Held): boolean {
    if (this.deliveredItems.has("message" in h ? h.message : h.inbound)) return true;
    const pending = this.launches.get(sessionId);
    if (!pending) return false;
    this.keepInOrder(pending.held, h);
    return true;
  }

  // A bare /compact of a session a terminal supervisor owns: the supervisor's relay types /compact into the session
  // as soon as it is idle at its prompt, and the topic is told it is queued. False when no live supervisor owns the
  // session (or its descriptor is gone): the command then goes to rig as for any other session.
  private async compactInTerminal(sessionId: string): Promise<boolean> {
    if (!this.terminals?.supervised(sessionId)) return false;
    const msg = this.m();
    try {
      const result = await this.terminals.queueCommand(sessionId, "compact");
      if (result === "none") return false;
      this.notice(sessionId, result === "queued" ? msg.compactQueued : msg.compactPending, result === "queued" ? "info" : "warning");
    } catch (error) { this.notice(sessionId, msg.compactFailed({ error: error instanceof Error ? error.message : String(error) }), "warning"); }
    return true;
  }

  private async onCodexCommand(api: TelegramApi, sessionId: string, cmd: HubCommand, message: Message, engineer: NonNullable<HubOptions["engineerRouter"]>): Promise<void> {
    const m = this.m();
    const say = (text: string) => this.notice(sessionId, text, "info");
    const warn = (text: string) => this.notice(sessionId, text, "warning");
    const failed = (error: unknown) => warn(this.m().engineerFailure({ reason: literal(error instanceof Error ? error.message : String(error)) }));
    switch (cmd.name) {
      case "stop": {
        this.codexReviews.get(sessionId)?.abort();
        // A stopped session is not opened again behind the owner's back.
        this.clearCodexRetry(sessionId);
        try {
          const stopped = engineer.stop(sessionId);
          if (this.store.get(sessionId)?.codexReview) this.store.patch(sessionId, { codexReview: undefined });
          return say(stopped ? m.sessionEnded : m.sessionNotRunning);
        } catch (error) { return failed(error); }
      }
      case "run":
        // A cswap number names a Claude account; Codex has one login per host and no way to choose another by number.
        // Nothing starts and no other session is touched: the owner is told, never silently put on another account.
        if (cmd.args) return warn(this.hasAccounts() ? m.engineerCodexAccount({ account: literal(cmd.args) }) : m.noAccounts);
        return engineer.prepare(sessionId).then(() => say(this.m().engineerReady), failed);
      case "mode":
        return this.setCodexMode(sessionId, cmd.args.toLowerCase(), engineer);
      case "rename": {
        const name = cmd.args.replace(/\s+/g, " ").trim();
        if (!name) return say(m.renameHint);
        this.spawn(this.queueCodexControl(sessionId, async () => {
          await engineer.rename(sessionId, name);
          // The name is the conversation's and the topic's: it is saved here first, so a Telegram failure never
          // leaves the stored title behind the conversation's name.
          const record = this.store.get(sessionId);
          const groupId = this.opts.config().groupId;
          try {
            if (record && groupId) await this.renameTopic(api, groupId, sessionId, record, name);
            else if (record) this.store.setTitle(sessionId, name);
          } catch (error) {
            this.store.setTitle(sessionId, name);
            return warn(this.m().engineerCodexRenameTopicFailed({ name: literal(name), reason: literal(error instanceof Error ? error.message : String(error)) }));
          }
          say(this.m().renameDone({ name: literal(name) }));
        }).catch(failed));
        return;
      }
      case "info":
        this.spawn(engineer.info(sessionId).then(status => say(codexInfoText(status, this.timers.now(), this.m())), failed));
        return;
      case "terminal":
        try { await this.codexTerminals!.command(sessionId, cmd.args); }
        catch (error) { warn(literal(error instanceof Error ? error.message : String(error))); }
        return;
      case "compact":
      case "cleanup": {
        const autocompact = cmd.name === "compact" ? autocompactArg(cmd.args) : undefined;
        if (autocompact && ("refused" in autocompact || (autocompact.window !== "auto" && !Number.isSafeInteger(Number(autocompact.window))))) return warn(m.autocompactInvalid);
        const window = autocompact && "window" in autocompact ? autocompact.window : undefined;
        const cleanup = cmd.name === "cleanup";
        const prompt = window ? undefined : cmd.args;
        const input = { ...(cleanup ? { cleanup } : {}), ...(window ? { window } : prompt ? { prompt } : {}) };
        const start = window ? m.autocompactRunning : cleanup ? m.cleanupRunning : m.compactRunning;
        return this.sessionAction<CodexControlValue>(sessionId, start, async () => {
          try {
            const result = await this.queueCodexControl(sessionId, async () => {
              if (cleanup) this.codexReviews.get(sessionId)?.abort();
              const done = await engineer.compact(sessionId, input);
              // Only a cleanup that released the session ended the pending review with it.
              if (cleanup && this.store.get(sessionId)?.codexReview) this.store.patch(sessionId, { codexReview: undefined });
              return done;
            });
            return { ok: true, value: { kind: "done", result: result ?? {} } };
          }
          catch (error) {
            if (error instanceof CodexCleanupRefused) return { ok: true, value: { kind: "refused", error } };
            if (error instanceof CodexCleanupFailed) return { ok: true, value: { kind: "failed", error } };
            return { ok: false, error: { kind: "failure", message: error instanceof Error ? error.message : String(error) } };
          }
        }, (value, current) => codexControlOutcome(value, { cleanup, prompt: Boolean(prompt), ...(window ? { window } : {}) }, current));
      }
    }
  }

  private queueCodexControl<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
    const operation = this.flushBatch(sessionId).then(task);
    const barrier = operation.then(() => {}, () => {});
    this.batchSends.set(sessionId, barrier);
    this.spawn(barrier.then(() => { if (this.batchSends.get(sessionId) === barrier) this.batchSends.delete(sessionId); }));
    return operation;
  }

  private setCodexMode(sessionId: string, args: string, engineer: NonNullable<HubOptions["engineerRouter"]>): void {
    const requested = args === "plan" ? "plan" : ["default", "auto", "dontask"].includes(args) ? "default" : undefined;
    if (args && !requested) return this.notice(sessionId, this.m().engineerCodexModes, "info");
    this.spawn(this.queueCodexControl(sessionId, async () => {
      const current = await engineer.mode(sessionId, requested);
      const m = this.m();
      if (requested) return this.notice(sessionId, m.modeCurrent({ mode: current }), "info");
      const shown = toTelegram(`${m.modeCurrent({ mode: current })}\n${m.engineerCodexModes}`);
      const buttons = (["default", "plan"] as const).map(mode => [{ text: `${mode === current ? "✅ " : ""}${mode}`, data: `cm:${sessionId}:${mode}` }]);
      if (this.outbox.add(`codex-modes-${randomUUID()}`, sessionId, [{ text: shown.text, silent: true, buttons, entities: shown.entities }])) this.spawn(this.pump(sessionId));
    }).catch(error => this.notice(sessionId, this.m().engineerFailure({reason: literal(error instanceof Error ? error.message : String(error))}), "warning")));
  }

  private async onCodexModePress(api: TelegramApi, press: { id: string; data: string }): Promise<void> {
    const match = /^cm:([\da-f-]{36}):(default|plan)$/.exec(press.data);
    const sessionId = match?.[1];
    const mode = match?.[2];
    const engineer = this.engineers;
    if (sessionId && mode && engineer?.provider() === "codex" && !this.engineerSwitchDone && this.store.get(sessionId)) this.setCodexMode(sessionId, mode, engineer);
    await api.answerCallbackQuery(press.id).catch(error => this.log.warn(`answering a mode button failed: ${error}`));
  }

  // Every session action is one `rig session` call; rig does the work, the hub shows what it said.
  private onHubCommand(sessionId: string, cmd: HubCommand, m: Message): void {
    const msg = this.m();
    switch (cmd.name) {
      case "pwsh":
      case "cmd":
      case "bash":
        return this.onExecCommand(sessionId, cmd.name, cmd.args, m);
      case "run":
        if (cmd.args && !this.hasAccounts()) return this.notice(sessionId, msg.noAccounts, "warning");
        if (this.refuseWhileHolding(sessionId)) return;
        if (this.connOf(sessionId)) return this.notice(sessionId, msg.sessionAlreadyRunning, "info");
        return this.launch(sessionId, cmd.args || undefined, []);
      case "mode":
        return this.onModeCommand(sessionId, cmd.args);
      case "info":
        return this.spawn(this.rig.info(sessionId).then(result => {
          const m2 = this.m();
          if (result.ok) this.notice(sessionId, infoText(result.value, this.timers.now(), m2), "info");
          else this.notice(sessionId, literal(rigErrorText(result.error, m2)), "warning");
        }));
      case "stop": {
        // Whatever comes for the session meanwhile is held until its window is gone.
        const hold = this.beginEnding(sessionId);
        return this.sessionAction(sessionId, msg.stopRunning, onProgress => this.rig.stop(sessionId, onProgress), stopOutcome,
          result => this.endingDone(sessionId, hold, !result.ok ? "failed" : result.value.stopped ? "ended" : "not-running"));
      }
      case "cleanup": {
        const hold = this.beginEnding(sessionId);
        // A cleanup ends the process whenever it succeeds; one that refuses (not compacted) touched nothing.
        return this.sessionAction(sessionId, msg.cleanupRunning, onProgress => this.rig.cleanup(sessionId, onProgress), cleanupOutcome,
          result => this.endingDone(sessionId, hold, result.ok ? "ended" : "failed"));
      }
      case "compact": {
        const autocompact = autocompactArg(cmd.args);
        if (autocompact && "refused" in autocompact) return this.notice(sessionId, msg.autocompactInvalid, "warning");
        if (autocompact) {
          const window = autocompact.window;
          return this.sessionAction(sessionId, msg.autocompactRunning, onProgress => this.rig.autocompact(sessionId, window, onProgress), autocompactOutcome);
        }
        return this.sessionAction(sessionId, msg.compactRunning, onProgress => this.rig.compact(sessionId, cmd.args || undefined, onProgress), compactOutcome);
      }
      case "rename": {
        const name = cmd.args.replace(/\s+/g, " ").trim();
        if (!name) return this.enqueue(sessionId, `hub-${randomUUID()}`, msg.renameHint, notifies("info"), false);
        return this.sessionAction(sessionId, msg.renameRunning, onProgress => this.rig.rename(sessionId, name, onProgress), renameOutcome);
      }
    }
  }

  // One start message follows rig's waiting, running, compacting and terminating progress, then shows the outcome.
  // A rig failure is shown as rig worded it.
  private sessionAction<T>(
    sessionId: string,
    startText: string,
    call: (onProgress: (state: SessionProgress) => void) => Promise<RigResult<T>>,
    outcome: (value: T, m: Messages) => SessionOutcome,
    settle?: (result: RigResult<T>) => void,
  ): void {
    const id = randomUUID();
    const startId = `${id}.0`;
    this.enqueue(sessionId, `cmd-${startId}`, startText, notifies("info"), true, undefined, true);
    // Each change is its own queued edit: the outbox takes a source id once.
    let changes = 0;
    const progress = (state: SessionProgress) => {
      const m = this.m();
      const text = { waiting: m.sessionWaiting, running: startText, compacting: m.sessionCompacting, terminating: m.sessionTerminating }[state];
      this.enqueue(sessionId, `cmd-${id}.progress-${++changes}`, text, false, true, { id: startId, kind: "progress" });
    };
    this.spawn(call(progress).then(result => {
      settle?.(result);
      const m = this.m();
      if (!result.ok && result.error.kind === "rig") this.log.warn(`session ${sessionId}: rig refused (${result.error.code}): ${result.error.message}`);
      const done = result.ok ? outcome(result.value, m) : failureOutcome(result.error, m);
      this.enqueue(sessionId, `cmd-${id}.1`, done.text, notifies(done.kind), true, { id: startId, kind: done.kind === "info" ? "success" : "warning" });
    }));
  }

  private onModeCommand(sessionId: string, args: string): void {
    const msg = this.m();
    if (this.refuseWhileHolding(sessionId)) return;
    const requested = PERMISSION_MODES.find(mode => mode.toLowerCase() === args.toLowerCase());
    if (args && !requested) return this.notice(sessionId, msg.modeList({ modes: PERMISSION_MODES.join(", ") }), "info");
    if (!requested) return this.spawn(this.showModes(sessionId));
    if (this.knownMode(sessionId) === requested) return this.notice(sessionId, msg.modeAlready({ mode: requested }), "info");
    this.changeMode(sessionId, requested);
  }

  // One `rig session mode` call: rig restarts the session in the mode (or says it is in it already) and the
  // new window connects like one of a start. What comes meanwhile is held for that window.
  private changeMode(sessionId: string, mode: PermissionMode): void {
    const entry: Launch = { held: [], old: this.openConns(sessionId), mode, ...this.accountOf(sessionId) };
    this.launches.set(sessionId, entry);
    this.capturePending(sessionId);
    this.launchEnds.delete(sessionId);
    this.launchNotice(sessionId, this.m().restartingInMode({ mode }));
    // The mode record to look for later starts where the transcript is now.
    const transcript = this.transcriptOf(sessionId);
    const offset = transcript ? statSync(transcript).size : undefined;
    this.spawn(this.rig.mode(sessionId, mode, this.launchProgress(sessionId)).then(result => {
      const m = this.m();
      if (!result.ok) {
        this.abandonLaunch(sessionId, entry);
        return this.notice(sessionId, failureOutcome(result.error, m).text, "error");
      }
      if ("changed" in result.value) {
        this.abandonLaunch(sessionId, entry);
        return this.notice(sessionId, m.modeAlready({ mode }), "info");
      }
      this.store.setLaunchedMode(sessionId, mode, offset);
      entry.terminal = result.value.terminal;
      this.awaitWindow(sessionId, entry);
    }));
  }

  private accountOf(sessionId: string): { account?: string } {
    const account = this.connOf(sessionId)?.data.account;
    return account ? { account } : {};
  }

  private currentMode(sessionId: string): string | undefined {
    const rec = this.store.get(sessionId);
    const path = this.transcriptOf(sessionId);
    if (path && rec?.launchedMode && rec.launchedModeOffset !== undefined) {
      const later = transcriptMode(path, rec.launchedModeOffset);
      if (later) return later;
    }
    if (rec?.launchedMode) return rec.launchedMode;
    return path ? transcriptMode(path) : undefined;
  }

  private knownMode(sessionId: string): string | undefined {
    const ws = this.connOf(sessionId);
    if (!ws) return undefined;
    const path = this.transcriptOf(sessionId);
    const rec = this.store.get(sessionId);
    const offset = ws.data.launchedMode ? rec?.launchedModeOffset ?? ws.data.attachedOffset : ws.data.attachedOffset;
    return (path && offset !== undefined ? transcriptMode(path, offset) : undefined) ?? ws.data.launchedMode;
  }

  private async showModes(sessionId: string): Promise<void> {
    const api = this.opts.api;
    const cfg = this.opts.config();
    const rec = this.store.get(sessionId);
    if (!api || !cfg.groupId || rec?.topicId === undefined) return;
    const known = this.knownMode(sessionId);
    const current = known ?? this.currentMode(sessionId);
    const msg = this.m();
    const label = current === undefined ? msg.modeUnknown : literal(current);
    const buttons = PERMISSION_MODES.map(mode => [{ text: `${current === mode ? "✅ " : ""}${mode}`, data: `m:${sessionId}:${mode}` }]);
    const shown = toTelegram(known === undefined && current !== undefined ? msg.modeLastKnown({ mode: label }) : msg.modeCurrent({ mode: label }));
    if (this.outbox.add(`modes-${randomUUID()}`, sessionId, [{ text: shown.text, silent: true, buttons, ...(shown.entities.length ? { entities: shown.entities } : {}) }])) this.spawn(this.pump(sessionId));
  }

  // The start or mode change of a session is over without a window: its timer stops, the start notice goes
  // as a failed one, and the messages it held go to the open window or are kept for the next start. With
  // `entry` given, only that very start is ended.
  private abandonLaunch(sessionId: string, entry?: Launch): void {
    const l = this.launches.get(sessionId);
    if (!l || (entry && l !== entry)) return;
    this.clearTimer(l.timer);
    this.launches.delete(sessionId);
    if (!l.ending) this.launchEnded(sessionId, "failed");
    if (this.connOf(sessionId)) this.releaseHeld(sessionId, l.held);
    else this.retainHeld(sessionId, l.held);
  }

  // Every connection that could be the session's window now: the ones attached to it and the ones not named yet.
  private openConns(sessionId: string): Set<WS> {
    const open = new Set<WS>();
    for (const ws of this.conns) if (ws.data.sessionId === sessionId || ws.data.sessionId === undefined) open.add(ws);
    return open;
  }

  // A stop or a cleanup begins: everything of the session that is on its way to the window (open polls,
  // batches, an open replay) is taken into the hold, and what comes later joins it, until the old window
  // is gone. A start already under way keeps its own hold.
  private beginEnding(sessionId: string): Launch {
    let entry = this.launches.get(sessionId);
    if (!entry) {
      entry = { held: [], old: this.openConns(sessionId), ending: { actions: 0, stopped: false, failed: false, closing: false } };
      this.launches.set(sessionId, entry);
    }
    if (entry.ending) entry.ending.actions++;
    this.capturePending(sessionId);
    return entry;
  }

  // The rig call of a stop or a cleanup is over. Once none runs: a process that ended hands the held items
  // on when its window is gone; a failure keeps them for the next start (or gives them to a window still
  // open); a session that was not running just lets them go the way a new message would.
  private endingDone(sessionId: string, entry: Launch, result: EndingResult): void {
    const ending = entry.ending;
    if (!ending) {
      // A start under way that rig stopped is over: what it held goes back to the topic's queue.
      if (result === "ended") this.abandonLaunch(sessionId, entry);
      return;
    }
    ending.actions--;
    if (result === "ended") ending.stopped = true;
    if (result === "failed") ending.failed = true;
    if (ending.actions > 0 || this.launches.get(sessionId) !== entry) return;
    if (ending.stopped) {
      // The process has ended, so the OS closes its socket: the hold waits for that close (or for a different
      // window), however long it takes. A bound would have to deliver to the closing window or give up on the
      // items, and the process being gone means neither is needed.
      ending.closing = true;
      if (this.endingSettled(sessionId, entry.old)) this.finishEnding(sessionId, entry);
      return;
    }
    if (ending.failed) return this.abandonLaunch(sessionId, entry);
    this.finishEnding(sessionId, entry);
  }

  // The window being ended is settled: every connection that was open for the session when the action began is
  // closed (or went to another session), or a window that was not among them is attached to the session.
  private endingSettled(sessionId: string, old: Set<WS>): boolean {
    for (const ws of this.conns) if (ws.data.sessionId === sessionId && !old.has(ws)) return true;
    for (const ws of old) {
      if (this.conns.has(ws) && (ws.data.sessionId === undefined || ws.data.sessionId === sessionId)) return false;
    }
    return true;
  }

  // The hold of a stop or a cleanup ends: its items are handled as new topic messages would be now.
  private finishEnding(sessionId: string, entry: Launch): void {
    if (this.launches.get(sessionId) !== entry) return;
    this.launches.delete(sessionId);
    this.releaseHeld(sessionId, entry.held);
  }

  // What is on its way to the session's window is taken into its hold: open polls end (their answers go back
  // to the terminal and are not swallowed), batches queued or waiting and an open replay give their
  // messages up, so none reaches a window that is about to end.
  private capturePending(sessionId: string): void {
    // With the mode on the owner reads Telegram, so the polls are denied and no dialog opens; with it off they go to the terminal.
    const [decision, outcome]: [QuestionDecision, string] = this.store.get(sessionId)?.enabled
      ? [{ decision: "deny", reason: SESSION_RESTARTING_REASON }, this.m().pollSessionRestarting]
      : [{ decision: "none" }, this.m().pollMovedToTerminal];
    // Ending the polls hands their waiting answer messages to the batch below, so they are held with the rest.
    this.endPolls(sessionId, decision, outcome);
    for (const entry of this.batchItems.get(sessionId) ?? []) {
      entry.captured = true;
      for (const message of entry.messages) this.hold(sessionId, { message });
    }
    const batch = this.batches.get(sessionId);
    if (batch) {
      this.batches.delete(sessionId);
      this.clearTimer(batch.quietTimer);
      this.clearTimer(batch.maxTimer);
      for (const message of batch.messages) this.hold(sessionId, { message });
    }
    const replay = this.replays.get(sessionId);
    if (replay) {
      this.replays.delete(sessionId);
      for (const h of replay.inFlight) this.hold(sessionId, h);
      for (const h of replay.held.splice(0)) this.hold(sessionId, h);
    }
  }

  // rig has started the window; it has this long to say hello before the start counts as failed.
  private awaitWindow(sessionId: string, entry: Launch): void {
    if (this.launches.get(sessionId) !== entry) return;
    entry.timer = this.setTimer(() => {
      if (entry.terminal && this.terminals) {
        this.spawn(this.terminals.running(sessionId).then(running => {
          if (this.launches.get(sessionId) !== entry) return;
          if (running) { this.awaitWindow(sessionId, entry); return; }
          this.abandonLaunch(sessionId, entry);
          this.notice(sessionId, "Terminal exited before the session connected. Use /terminal to inspect it.", "error");
        }));
        return;
      }
      this.log.warn(`session ${sessionId} did not connect in ${CONNECT_WAIT_MS / MS_PER_SECOND} s; ${entry.held.length} held item(s) retained`);
      this.abandonLaunch(sessionId, entry);
      this.notice(sessionId, this.m().sessionDidNotStart({ seconds: CONNECT_WAIT_MS / MS_PER_SECOND }), "error");
    }, CONNECT_WAIT_MS);
  }

  // The topic messages the Claude transcript of the session names: what the agent has read, as the plugin's `seen`
  // reports it from the same record.
  private transcriptSeen(sessionId: string): number[] {
    const groupId = this.opts.config().groupId;
    const transcript = this.transcriptOf(sessionId);
    if (!transcript || !groupId) return [];
    try { return transcriptMessageIds(readFileSync(transcript, "utf8"), groupId); } catch { return []; }
  }

  private currentEngineer(): Engineer | undefined {
    try { return this.engineers?.provider(); } catch { return undefined; }
  }

  // The messages of the session that were handed to the chief engineer, are not known to have been read, and are not
  // on their way now: what may be handed to it again once its connection is back (the rule is in redelivery.ts).
  private unread(sessionId: string, engineer: Engineer): Message[] {
    const inbox = this.terminalInbox;
    if (!inbox || this.currentEngineer() !== engineer) return [];
    const handed = inbox.handed(sessionId, engineer);
    if (!handed.length) return [];
    const transcript = new Set(engineer === "claude" ? this.transcriptSeen(sessionId) : []);
    const evidence = { transcript, started: startedMessageIds(this.store.get(sessionId)) };
    const cfg = this.opts.config();
    const onItsWay = (id: number): boolean => {
      // A message of an open window, or of a turn that runs now, is that engineer's business.
      if (engineer === "codex") return this.codexInFlight.has(id);
      const window = this.handedWindows.get(id);
      return window === undefined || this.conns.has(window);
    };
    const owed = handed.filter(message => !mayHaveBeenRead(engineer, message.message_id, evidence) && !onItsWay(message.message_id)
      && String(message.chat.id) === cfg.groupId && cfg.allowFrom.includes(String(message.from?.id)));
    // What the transcript names is read: the inbox lets it go for good.
    inbox.seen([...transcript]);
    for (const id of transcript) this.handedWindows.delete(id);
    return owed;
  }

  // Messages the hub gives back go first among the held ones, in their own order, none twice.
  private giveBack(held: Held[], messages: Message[]): void {
    const fresh = messages.filter(message => !held.some(item => "message" in item && item.message.message_id === message.message_id));
    for (const message of [...fresh].sort((a, b) => b.message_id - a.message_id)) this.deliveryOrders.set(message, --this.earliestOrder);
    for (const message of fresh) this.keepInOrder(held, { message });
  }

  // The transcript the hook named, else the one found by the session id.
  private transcriptOf(sessionId: string): string | undefined {
    const known = this.store.get(sessionId)?.transcript;
    if (known && existsSync(known)) return known;
    return this.opts.projectsDir ? sessionTranscript(sessionId, this.opts.projectsDir) : undefined;
  }

  // The record has a Codex thread and neither a transcript the hook named nor one found by the id: Claude never ran
  // under this id, so `session run` would refuse it. A record with any trace of a Claude conversation is resumed.
  private needsNewClaudeSession(sessionId: string, rec: SessionRecord): boolean {
    return Boolean(rec.codexThreadId && rec.cwd && !rec.transcript && !this.transcriptOf(sessionId));
  }

  // Starts a session without a window with `rig session run`: the account given, else the one it ran on
  // last. The messages wait until the session connects; one start at a time.
  private launch(sessionId: string, account: string | undefined, held: Held[]): void {
    const saved = this.retained.get(sessionId) ?? [];
    this.retained.delete(sessionId);
    for (const h of held) this.keepInOrder(saved, h);
    held = saved;
    const existing = this.launches.get(sessionId);
    if (existing) {
      for (const h of held) this.keepInOrder(existing.held, h);
      return;
    }
    const rec = this.store.get(sessionId);
    if (!rec) return this.retainHeld(sessionId, held);
    // A window of the session is open: a second Claude Code on the same
    // transcript would break it.
    if (this.connOf(sessionId)) {
      this.log.warn(`session ${sessionId} has a window; not starting it, ${held.length} held message(s) go to it`);
      if (held.length) this.replay(sessionId, held);
      return;
    }
    const chosen = this.hasAccounts() ? account ?? rec.account : undefined;
    const entry: Launch = { held, old: new Set(), ...(chosen ? { account: chosen } : {}) };
    this.launches.set(sessionId, entry);
    this.capturePending(sessionId);
    this.launchEnds.delete(sessionId);
    this.launchNotice(sessionId, this.m().launching({ account: chosen ? literal(chosen) : undefined }));
    // A topic made while Codex was the chief engineer has no Claude conversation to resume: a new one starts under the
    // same id, and the Codex history goes to it with the first message like any handoff.
    const fresh = this.needsNewClaudeSession(sessionId, rec);
    this.log.info(`${fresh ? "starting a new Claude session" : "starting session"} ${sessionId} with rig${chosen ? `, account ${chosen}` : ""}`);
    if (fresh) this.store.patch(sessionId, { claudeHandoffPending: true });
    const progress = this.launchProgress(sessionId);
    const started = fresh && rec.cwd ? this.rig.start(sessionId, { cwd: rec.cwd, ...(chosen ? { account: chosen } : {}) }, progress)
      : this.rig.run(sessionId, chosen ? { account: chosen } : {}, progress);
    this.spawn(started.then(result => {
      if (!result.ok) {
        if (result.error.kind === "rig") this.log.warn(`session ${sessionId}: rig refused to start it (${result.error.code}): ${result.error.message}`);
        this.abandonLaunch(sessionId, entry);
        return this.notice(sessionId, failureOutcome(result.error, this.m()).text, "error");
      }
      this.store.setLaunchedMode(sessionId, undefined, undefined);
      entry.terminal = result.value.terminal;
      this.awaitWindow(sessionId, entry);
    }));
  }

  // A window of the session connected: a start it waited for is done, and
  // the held messages go once Claude Code is ready for them. A window that
  // does not name its account runs on the one it was started on.
  // Command results the agent has not got go after the held messages, so one
  // held for this start is not sent twice.
  private launched(ws: WS, sessionId: string): void {
    // What an earlier window of the session took and never read comes back with this one, before everything held.
    const owed = this.unread(sessionId, "claude");
    const l = this.launches.get(sessionId);
    if (!l) {
      const saved = [...(this.retained.get(sessionId) ?? [])];
      this.giveBack(saved, owed);
      if (saved.length) {
        this.retained.delete(sessionId);
        this.replay(sessionId, saved, () => this.execs?.connected(sessionId));
        return;
      }
      if (this.execs) this.whenReady(() => this.execs?.connected(sessionId));
      return;
    }
    // A window that says hello while a stop or a cleanup runs is the one being ended (its hello came late) or
    // a different one: the hold goes on until rig is done, then ends when the old connections are gone or a
    // window that was not among them is attached. Held items never go to a window of the old set.
    if (l.ending) {
      if (l.ending.closing && this.endingSettled(sessionId, l.old)) this.finishEnding(sessionId, l);
      return;
    }
    // A mode change: the old window's late hello (or its reconnect while rig stops it) is not the new window.
    if (l.old.has(ws)) return;
    this.clearTimer(l.timer);
    this.launches.delete(sessionId);
    ws.data.launchedMode = l.mode;
    if (l.mode && this.store.get(sessionId)?.launchedModeOffset === undefined && ws.data.attachedOffset !== undefined) {
      this.store.setLaunchedMode(sessionId, l.mode, ws.data.attachedOffset);
    }
    if (!ws.data.account && l.account) {
      ws.data.account = l.account;
      this.store.setWhere(sessionId, undefined, l.account);
    }
    this.giveBack(l.held, owed);
    this.log.info(`session ${sessionId} started, ${l.held.length} held message(s) to deliver`);
    this.launchEnded(sessionId, "started");
    if (!l.held.length && !this.execs) return;
    this.replay(sessionId, l.held, () => this.execs?.connected(sessionId));
  }

  // Hands held messages and command results to the session's window, in the
  // order they came. Consecutive messages go as one batch at once, cut where
  // a command, a command result or a "!" message comes. A batch waiting in the
  // window meanwhile joins them in the order of arrival, so neither the held
  // messages nor the newer ones jump the queue.
  private async sendHeld(sessionId: string, kept: Held[], wanted: () => boolean): Promise<void> {
    const held = [...kept];
    const waiting = this.batches.get(sessionId);
    if (waiting) {
      this.batches.delete(sessionId);
      this.clearTimer(waiting.quietTimer);
      this.clearTimer(waiting.maxTimer);
      for (const m of waiting.messages) this.keepInOrder(held, { message: m });
    }
    let run: Message[] = [];
    const flush = async () => {
      if (!run.length) return;
      const messages = run;
      run = [];
      await this.queueBatch(sessionId, this.requireApi(), messages);
    };
    for (const h of held) {
      try {
        if (!wanted()) return;
        if (this.hold(sessionId, h)) continue;
        if (!this.connOf(sessionId)) { this.releaseHeld(sessionId, [h]); continue; }
        if (!("message" in h)) {
          await flush();
          if (!wanted()) return;
          this.deliverInbound(sessionId, h.inbound);
          continue;
        }
        const m = h.message;
        const hubCmd = m.text !== undefined ? hubCommandOf(m.text, this.botUsername) : undefined;
        if (hubCmd) {
          await flush();
          if (!wanted()) return;
          if (this.hold(sessionId, h)) continue;
          // The command is taken: a stop or a cleanup it starts must not hold it again.
          this.deliveredItems.add(m);
          if (this.connOf(sessionId)) this.onHubCommand(sessionId, hubCmd, m);
          else this.log.warn(`session ${sessionId} has no window, message ${m.message_id} not delivered`);
          continue;
        }
        if (isInterrupt(m)) {
          await flush();
          if (!wanted()) return;
        }
        run.push(m);
      } catch (e) {
        this.log.error(`delivering held ${"message" in h ? `message ${h.message.message_id}` : "command result"} to session ${sessionId} failed: ${e}`);
      }
    }
    try {
      await flush();
    } catch (e) {
      this.log.error(`delivering held messages to session ${sessionId} failed: ${e}`);
    }
  }

  // Hands held messages to a window once Claude Code is ready. Topic messages
  // that come meanwhile join them in arrival order, so none jumps
  // ahead of an older held one; the window gets the next round if any came.
  private replay(sessionId: string, held: Held[], after?: () => void): void {
    for (const h of held) this.deliveryOrder("message" in h ? h.message : h.inbound);
    const open = this.replays.get(sessionId);
    if (open) {
      for (const h of held) this.keepInOrder(open.held, h);
      if (after) open.after.push(after);
      return;
    }
    const entry: Replay = { held: [...held], inFlight: [], after: after ? [after] : [] };
    this.replays.set(sessionId, entry);
    this.whenReady(async () => {
      if (this.replays.get(sessionId) !== entry) return;
      while (entry.held.length && this.replays.get(sessionId) === entry) {
        entry.inFlight = entry.held.splice(0);
        await this.sendHeld(sessionId, entry.inFlight, () => this.replays.get(sessionId) === entry);
        entry.inFlight = [];
      }
      if (this.replays.get(sessionId) !== entry) return;
      this.replays.delete(sessionId);
      for (const fn of entry.after) fn();
    });
  }

  // What a start or mode change gave up on is handled as a new topic message would be at this
  // moment: into the open window, else into a start under way, else it starts the session.
  private releaseHeld(sessionId: string, held: Held[]): void {
    if (this.engineers?.provider() === "codex" && this.opts.api) {
      const messages = held.flatMap(item => "message" in item ? [item.message] : []);
      if (messages.length) {
        const api = this.opts.api;
        this.whenReady(() => this.queueBatch(sessionId, api, messages));
        // Reports from work started by Claude keep their original recipient; owner messages do not.
        held = held.filter(item => !("message" in item));
      }
    }
    if (!held.length) {
      if (this.connOf(sessionId) && this.execs) this.whenReady(() => this.execs?.connected(sessionId));
      return;
    }
    const rest = held.filter(h => !this.hold(sessionId, h));
    if (!rest.length) return;
    if (this.connOf(sessionId)) return this.replay(sessionId, rest, () => this.execs?.connected(sessionId));
    this.launch(sessionId, undefined, rest);
  }

  // Runs once Claude Code is ready for channel messages.
  private whenReady(fn: () => void | Promise<void>): void {
    const t = this.setTimer(() => {
      this.readyTimers.delete(t);
      this.spawn(Promise.resolve(fn()));
    }, this.opts.readyDelayMs ?? READY_DELAY_MS);
    this.readyTimers.add(t);
  }

  // --- topic commands -------------------------------------------------------

  // One refresh runs at a time; requests that arrive meanwhile share one more run behind it,
  // so the final state is always read after the last request.
  private refreshFeatures(): Promise<void> {
    if (this.featureRefresh) {
      this.featureRefreshAgain = true;
      return this.featureRefresh;
    }
    this.machineQueries++;
    this.featureRefresh = (async () => {
      try {
        do {
          this.featureRefreshAgain = false;
          await this.rig.refresh();
          if (this.botReady && this.opts.api) await this.registerCommands(this.opts.api);
        } while (this.featureRefreshAgain && this.running);
      } finally {
        this.featureRefresh = undefined;
        this.endMachineQuery();
      }
    })();
    return this.featureRefresh;
  }

  private runMachineCommand(command: MachineCommand, message: Message, destination: MachineDestination): void {
    const task: Promise<void> = this.onMachineCommand(command, message, destination)
      .catch(error => this.log.error(`machine command failed: ${String(error)}`))
      .finally(() => { this.machineTasks.delete(task); });
    this.machineTasks.add(task);
  }

  // A finished query that kept the hub alive lets the idle timer start again.
  private endMachineQuery(): void {
    this.machineQueries--;
    this.armIdle();
  }

  // Runs work nobody awaits (a handler's follow-up, a timer's job). It is tracked so `busy` can tell
  // whether any is left. A failure is logged here once, whether or not the work also handles it itself.
  private spawn(work: Promise<unknown>): void {
    this.spawned.add(work);
    const done = (): void => { this.spawned.delete(work); };
    void work.then(done, error => {
      done();
      this.log.error(`background work failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  // Test hook: what the hub has exchanged since it started. A test compares it with its own side:
  // windows connected, messages taken from the open ones, messages written to them, and HTTP requests
  // taken (not the socket upgrade).
  intake(): { windows: number; messages: number; sent: number; requests: number } {
    let messages = 0;
    let sent = 0;
    for (const ws of this.conns) {
      messages += this.messagesFrom.get(ws) ?? 0;
      sent += this.messagesTo.get(ws) ?? 0;
    }
    return { windows: this.conns.size, messages, sent, requests: this.requestsTaken };
  }

  // Test hook: the work the hub still has under way that ends by itself and may still produce output;
  // empty when nothing is left. Waits on a user (an open poll, a busy window), on the connect deadline
  // of a starting session, and standing activity (spool scan, the typing timer) are not work in
  // this sense; a typing request already queued or sent is.
  busy(): string[] {
    const parts: [string, boolean][] = [
      ["spawned work", this.spawned.size > 0],
      ["chief engineer", this.engineers?.busy() === true],
      ["updates in flight", this.updatesInFlight > 0],
      ["machine commands", this.machineTasks.size > 0 || this.machineQueries > 0],
      ["catch-ups", this.catchUps.size > 0],
      ["question sends", this.questionSends.size > 0],
      ["message batches", this.batches.size > 0 || this.batchSends.size > 0],
      ["reactions", this.reactions.size > 0],
      ["answer groups", this.answerGroups.size > 0],
      ["pumps", this.pumping.size > 0],
      ["replays", this.replays.size > 0],
      ["card edits", [...this.cards.values()].some(card => card.editing)],
      ["exec starts", (this.execs?.starting() ?? 0) > 0],
    ];
    return parts.filter(([, on]) => on).map(([name]) => name);
  }

  // A question or permission request counts only while its window is open: after it closes nobody can answer.
  private rigIdle(): boolean {
    return ![...this.conns].some(ws => ws.data.busy)
      && !this.engineers?.busy()
      && ![...this.permissions.values()].some(permission => !permission.settled && this.isConnected(permission.sessionId))
      && ![...this.polls.values()].some(poll => !poll.done && this.isConnected(poll.sessionId))
      && !this.catchUps.size && !this.questionSends.size
      && !(this.execs?.running() ?? 0) && !this.machineQueries && !this.machineTasks.size && !this.updatesInFlight
      && !this.launches.size && !this.readyTimers.size
      && ![...this.retained.values(), ...this.heldResults.values()].some(items => items.length)
      && !this.replays.size && !this.batches.size && !this.batchSends.size && !this.answerGroups.size
      && this.deliverable() === 0 && !this.pumping.size && ![...this.cards.values()].some(card => card.editing)
      && !this.machineOutbox.size && !this.machineOutbox.busy && !this.rigEvents?.busy
      && ![...this.disableConfirmations.values()].some(item => item.recovery !== undefined);
  }

  private async rigStage(name: string, run: () => Promise<void>): Promise<void> {
    try { await run(); } catch (error) { this.log.warn(`rig ${name}: ${String(error)}`); }
  }

  private async rigTick(): Promise<void> {
    if (!this.running || this.rigTickRunning) return;
    this.rigTickRunning = true;
    try {
      // Events come first and each stage has its own guard: a failing Telegram call must not hold back
      // a service event, and a failing event must not hold back the queue.
      await this.rigStage("events", async () => { await this.rigEvents?.poll(); });
      await this.rigStage("queue", async () => {
        const api = this.opts.api;
        for (const [key, confirmation] of this.disableConfirmations) this.queueRigConfirmation(key, confirmation);
        if (api && this.botReady) {
          await this.registerCommands(api);
          await this.machineOutbox.flush(api);
        }
        if (!this.running) return;
        for (const [key, confirmation] of this.disableConfirmations) {
          if (!confirmation.recovery || !this.machineOutbox.delivered(confirmation.recovery)) continue;
          this.launchRig(["feature", "telegram", "disable"], confirmation.message, confirmation.destination);
          this.disableConfirmations.delete(key);
          this.machineOutbox.deleteConfirmation(key);
        }
      });
      if (this.running) await this.rigStage("lifecycle", async () => {
        this.rigLifecycle?.check();
        if (this.engineers?.provider() === "codex" && !this.engineers.busy()) this.execs?.retryCodexReports();
      });
      if (this.running) this.maybeExit();
    } catch (error) { this.log.warn(`rig tick: ${String(error)}`); }
    finally {
      this.rigTickRunning = false;
      if (this.running) this.rigTimer = this.setTimer(() => { this.spawn(this.rigTick()); }, RIG_POLL_MS);
    }
  }

  private async resumeCodexReviews(): Promise<void> {
    if (!this.opts.rigDir || this.engineers?.provider() !== "codex") return;
    await Promise.all(this.store.codexReviews().map(async ([id, review]) => {
      this.enqueue(id, `codex-${id}-${review.ownerKey}`, review.answer, true, true);
      await this.reflectCodex(id, review);
    }));
  }

  // The owner's new request makes the check of the earlier turn stale: it stops now, and the stored review goes
  // with it. Left in the store until the new turn could start (a connection may take a while to open), a hub
  // killed in between would run the paid check of the old turn again at its restart.
  private cancelCodexReview(sessionId: string): void {
    this.codexReviews.get(sessionId)?.abort();
    if (this.store.get(sessionId)?.codexReview) this.store.patch(sessionId, { codexReview: undefined });
  }

  private async reflectCodex(sessionId: string, review: CodexPendingReview): Promise<void> {
    const rigDir = this.opts.rigDir;
    const reflect = this.engineers?.reflect;
    const cwd = this.store.get(sessionId)?.cwd;
    const previous = this.codexReviews.get(sessionId);
    if (!this.running || !cwd || !rigDir || !reflect || (previous && !previous.signal.aborted)) return;
    const cancellation = new AbortController();
    this.codexReviews.set(sessionId, cancellation);
    const current = () => this.store.get(sessionId)?.codexReview?.turnId === review.turnId;
    try {
      const feedback = review.feedback ?? await runCodexReflection(rigDir, {
        cwd, session_id: sessionId, turn_id: review.turnId, owner_text: review.ownerText, last_assistant_message: review.answer,
        items: review.items, history: review.history, origin: "owner",
      }, invocation => (this.opts.runRig ?? runRig)(invocation, cancellation.signal));
      if (cancellation.signal.aborted || !this.running || !current() || this.codexRunning.has(sessionId)) return;
      if (feedback) {
        if (review.feedback === undefined) this.store.patch(sessionId, { codexReview: { ...review, feedback } });
        const followup = await reflect.call(this.engineers, sessionId, review.ownerKey, review.threadId, feedback);
        if (followup && this.running && current()) this.enqueue(sessionId, `codex-reflection-${sessionId}-${review.ownerKey}`, followup, true, true);
      }
      if (this.running && current()) this.store.patch(sessionId, { codexReview: undefined });
    } catch (error) {
      if (!cancellation.signal.aborted) {
        this.log.warn(`Codex reflection failed: ${error instanceof Error ? error.message : String(error)}`);
        if (error instanceof CodexReflectionInterrupted) {
          // The correction started and died: it is never run again, so the review is closed, and the owner is told once
          // (a review made stale by a newer request, or already closed, says nothing).
          if (this.running && current()) {
            this.store.patch(sessionId, { codexReview: undefined });
            this.notice(sessionId, this.m().reflectionInterrupted, "warning");
          }
        // A claimed review is never billed twice. Keep a saved verdict across a transport failure.
        } else if (current() && this.store.get(sessionId)?.codexReview?.feedback === undefined) {
          // The judge died with no verdict: the review is closed, and the owner is told once, as for an interrupted
          // correction. A stopped or stale review (the guards above) says nothing.
          this.store.patch(sessionId, { codexReview: undefined });
          if (this.running) this.notice(sessionId, this.m().reflectionNoVerdict, "warning");
        }
      }
    } finally {
      if (this.codexReviews.get(sessionId) === cancellation) this.codexReviews.delete(sessionId);
    }
  }

  private async codexFilesRequest(req: Request): Promise<Response> {
    const auth = req.headers.get("authorization");
    const token = auth?.startsWith("Bearer ") ? auth.slice(7) : "";
    const sessionId = this.codexFileClients.get(token);
    if (!sessionId) return new Response("Unauthorized", { status: 401 });
    if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
    const mcp = new McpServer({ name: "raf-telegram", version: "1.0.0" });
    const active = () => this.running && this.codexFileClients.get(token) === sessionId && this.engineers?.provider() === "codex";
    mcp.registerTool("tg_ask_user", {
      description: "Ask a question with buttons in the current Telegram topic and wait for the owner's answer. Use for decisions and explicit requests for a poll. Supports custom answers and selecting more than one option. Do not use for ordinary tool permissions.",
      inputSchema: { questions: z.array(askQuestion).min(1) },
    }, async ({ questions }, extra) => {
      const ownerTurn = this.codexQuestionTurns.get(sessionId);
      if (!active() || !ownerTurn || !this.store.get(sessionId)?.topicId) {
        return { isError: true, content: [{ type: "text", text: "No active Telegram turn." }] };
      }
      if (new Set(questions.map(question => question.question)).size !== questions.length) {
        return { isError: true, content: [{ type: "text", text: "Each question must have different wording." }] };
      }
      const signal = AbortSignal.any([ownerTurn.cancellation.signal, req.signal, extra.signal]);
      const answer = await this.askQuestion(sessionId, questions, signal, undefined, undefined, ownerTurn.key);
      return { content: [{ type: "text", text: JSON.stringify(answer) }] };
    });
    mcp.registerTool("tg_send_file", {
      description: "Attach local files, including photos, to the current Telegram topic when the owner asks to see them. Relative paths are resolved in the project.",
      inputSchema: { paths: z.array(z.string().min(1)).min(1), caption: z.string().optional(), as_document: z.boolean().optional() },
    }, args => {
      if (!active() || !this.codexImages.has(sessionId)) {
        return { isError: true, content: [{ type: "text", text: "No active Telegram turn." }] };
      }
      try {
        return { content: [{ type: "text", text: this.codexSendFiles(sessionId, args) }] };
      } catch (error) {
        return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] };
      }
    });
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    try {
      await mcp.connect(transport);
      return await transport.handleRequest(req);
    } finally { await mcp.close(); }
  }

  private codexSendFiles(sessionId: string, args: CodexSendFiles): string {
    const session = this.store.get(sessionId);
    if (!session?.cwd || !session.topicId || !this.opts.api || !this.opts.config().groupId) {
      throw new Error("The current project has no Telegram topic.");
    }
    const caption = toTelegram(args.caption ?? "");
    if (caption.text.length > MAX_CAPTION) throw new Error(`Telegram captions are limited to ${MAX_CAPTION} characters.`);
    const cwd = realpathSync(session.cwd);
    const files = args.paths.map(path => {
      const named = resolve(cwd, path);
      let actual: string;
      try { actual = realpathSync(named); } catch { throw new Error(`Cannot attach ${path}: no such file.`); }
      // The same rule as the Claude plugin's: anything readable except the hub's state and secret-like files.
      const refusal = attachmentRefusal(named, { cwd, stateDir: dirname(this.opts.outboxFile) });
      if (refusal) throw new Error(`Cannot attach ${path}: ${attachmentRefusalText(refusal)}.`);
      const stat = statSync(actual);
      if (!stat.isFile() || !stat.size || stat.size > MAX_UPLOAD) throw new Error(`Cannot attach ${path}: invalid file or Telegram upload size.`);
      return { path: actual, name: basename(path), size: stat.size };
    });
    const id = randomUUID();
    const dir = join(this.opts.filesDir, id);
    const copies: OutFile[] = [];
    try {
      mkdirSync(dir, { recursive: true });
      for (const [index, file] of files.entries()) {
        const path = join(dir, `${index}-${file.name}`);
        copies.push({ ...file, path, kind: args.as_document ? "document" : kindOf(file.name, file.size) });
        copyFileSync(file.path, path);
      }
      const pieces = albums(copies).map((group, index) => filesPiece(group, index === 0 && hasVisibleText(caption.text) ? caption : undefined, false));
      if (!this.outbox.add(id, sessionId, pieces)) throw new Error("Could not queue the Telegram attachment.");
    } catch (error) {
      this.dropFiles(copies);
      throw error;
    }
    this.spawn(this.pump(sessionId));
    return `Queued ${copies.length} file(s) for this Telegram topic.`;
  }

  private async onEngineerCommand(provider: "claude" | "codex" | undefined, message: Message, destination: MachineDestination): Promise<void> {
    const id = `machine-${destination.chatId}-${message.message_id}`;
    if (provider && this.machineOutbox.handled(id)) return;
    const answer = (text: string, error = false) => this.machineOutbox.post(id, destination, text, !error);
    if (!provider) {
      const current = await this.rig.engineer();
      answer(current.ok ? this.m().engineerStatus({ provider: current.value.provider }) : literal(rigErrorText(current.error, this.m())), !current.ok);
      return;
    }
    const sessionId = destination.topicId === undefined ? undefined : this.store.findByTopic(destination.topicId);
    if (!sessionId) { answer(this.m().engineerUseTopic, true); return; }
    if (!this.engineers) { answer(this.m().engineerUnavailable, true); return; }
    if (this.engineerSwitch || this.codexRunning.size || this.batches.size || this.batchSends.size || this.launches.size
      || this.engineers.busy() || [...this.conns].some(ws => ws.data.busy)
      || [...this.polls.values()].some(poll => !poll.done)
      || [...this.permissions.values()].some(permission => !permission.settled)) {
      answer(this.m().engineerBusy, true); return;
    }
    this.engineerSwitch = true;
    let release!: () => void;
    this.engineerSwitchDone = new Promise<void>(resolve => { release = resolve; });
    try {
      const previous = this.engineers.provider();
      if (previous !== provider) {
        if (provider === "codex") await this.engineers.prepare(sessionId);
        else if (!this.connOf(sessionId)) { answer(this.m().engineerClaudeUnavailable, true); return; }
        const selected = await this.rig.engineer(provider);
        if (!selected.ok) {
          if (provider === "codex") this.engineers.disconnect();
          answer(literal(rigErrorText(selected.error, this.m())), true); return;
        }
        if (provider === "claude") {
          for (const review of this.codexReviews.values()) review.abort();
          for (const [id] of this.store.codexReviews()) this.store.patch(id, { codexReview: undefined });
          // Each topic imports its own Codex history lazily on the next owner message.
          this.engineers.disconnect();
        }
      }
      this.machineOutbox.markHandled(id);
      answer(this.m().engineerSelected({ provider }));
      if (provider === "codex") this.execs?.retryCodexReports();
    } catch (error) {
      answer(this.m().engineerFailure({ reason: error instanceof Error ? error.message : String(error) }), true);
    } finally { this.engineerSwitch = false; this.engineerSwitchDone = undefined; release(); }
  }

  private async onMachineCommand(command: MachineCommand, message: Message, destination: MachineDestination): Promise<void> {
    const id = `machine-${destination.chatId}-${message.message_id}`;
    const answer = (text: string, error = false) => this.machineOutbox.post(id, destination, text, !error);
    const action = rigAction(command, this.m());
    if (!action.ok) answer(action.error, true);
    else if (action.value.kind === "engineer") {
      await this.onEngineerCommand(action.value.provider, message, destination);
    } else if (action.value.kind === "features" || action.value.kind === "status") {
      this.machineQueries++;
      try {
        if (action.value.kind === "features") {
          const result = await this.rig.refresh();
          answer(result.ok ? featureText(result.value, this.m()) : literal(rigErrorText(result.error, this.m())), !result.ok);
          if (this.opts.api) await this.registerCommands(this.opts.api);
        } else {
          const result = await this.rig.status();
          answer(result.ok ? statusText(result.value, this.m()) : literal(rigErrorText(result.error, this.m())), !result.ok);
        }
      } finally { this.endMachineQuery(); }
    } else if (this.machineOutbox.handled(id)) return;
    else if (!this.rig.invocation(action.value.args).ok) answer(this.rigInvocationError(action.value.args), true);
    else if (action.value.confirm) {
      // Duplicate updates do not create another active button for the same command.
      if (![...this.disableConfirmations.values()].some(item => item.message.message_id === message.message_id && item.destination.chatId === destination.chatId)) {
        const key = randomUUID();
        const confirmation = { message: { message_id: message.message_id }, destination, sentAt: message.date * MS_PER_SECOND };
        this.disableConfirmations.set(key, confirmation);
        this.machineOutbox.saveConfirmation(key, confirmation);
        this.queueRigConfirmation(key, confirmation);
      }
    } else this.launchRig(action.value.args, message, destination, message.date * MS_PER_SECOND);
    if (this.opts.api) await this.machineOutbox.flush(this.opts.api);
  }

  private rigInvocationError(args: string[]): string {
    const invocation = this.rig.invocation(args);
    return invocation.ok ? this.m().rigMissing : literal(rigErrorText(invocation.error, this.m()));
  }

  // `sentAt` (ms) is set for a command run straight from the user's message; a confirmed one was age-checked at the press.
  private launchRig(args: string[], message: Pick<Message, "message_id">, destination: MachineDestination, sentAt?: number): void {
    const id = `machine-${destination.chatId}-${message.message_id}`;
    if (this.machineOutbox.handled(id)) return;
    const invocation = this.rig.invocation(args);
    if (!invocation.ok || !this.execs) {
      this.machineOutbox.post(`rig-error-${destination.chatId}-${message.message_id}`, destination, invocation.ok ? this.m().execNotSet : literal(rigErrorText(invocation.error, this.m())), false);
      return;
    }
    this.execs.machine(args, `rig ${args.join(" ")}`, destination, message.message_id, sentAt);
    this.machineOutbox.markHandled(id);
  }

  private queueRigConfirmation(key: string, confirmation: RigConfirmation): void {
    if (confirmation.recovery) this.machineOutbox.post(confirmation.recovery, confirmation.destination, this.m().rigRecovery);
    else this.machineOutbox.post(confirmationPromptId(confirmation), confirmation.destination,
      this.m().rigDisableAsk, false, [[{ text: this.m().rigDisableButton, data: `rig-disable:${key}` }]]);
  }

  private async onRigDisablePress(api: TelegramApi, press: { id: string; data: string; messageId: number; fromId: string }): Promise<void> {
    const key = press.data.slice("rig-disable:".length);
    const confirmation = this.disableConfirmations.get(key);
    if (!confirmation || confirmation.recovery) {
      await api.answerCallbackQuery(press.id, this.m().rigConfirmHandled);
      return;
    }
    // Same age limit as /bash: an old button must not switch Telegram off. A confirmation without a time is from an older hub.
    const now = () => this.timers.now();
    if (confirmation.sentAt === undefined || now() - confirmation.sentAt > (this.opts.execMaxAgeMs ?? EXEC_MAX_AGE_MS)) {
      this.disableConfirmations.delete(key);
      this.machineOutbox.deleteConfirmation(key);
      await api.answerCallbackQuery(press.id, this.m().rigConfirmOutdated).catch(error => this.log.warn(`rig confirmation: ${String(error)}`));
      return;
    }
    const recovery = `rig-recovery-${key}`;
    confirmation.recovery = recovery;
    this.machineOutbox.saveConfirmation(key, confirmation);
    this.queueRigConfirmation(key, confirmation);
    await api.answerCallbackQuery(press.id, this.m().rigConfirmed).catch(error => this.log.warn(`rig confirmation: ${String(error)}`));
    await this.machineOutbox.flush(api);
    // Starting rig is deferred until the recovery message is accepted by Telegram.
    if (this.machineOutbox.delivered(recovery)) {
      this.launchRig(["feature", "telegram", "disable"], confirmation.message, confirmation.destination);
      this.disableConfirmations.delete(key);
      this.machineOutbox.deleteConfirmation(key);
    }
  }

  private hasAccounts(): boolean {
    return this.opts.accountsAvailable?.() ?? (Bun.which((this.opts.platform ?? PLATFORM).cswapName) !== null);
  }

  // /pwsh, /cmd or /bash: the text runs in the session's folder, with or
  // without its window.
  private onExecCommand(sessionId: string, name: "pwsh" | "cmd" | "bash", text: string, m: Message): void {
    // Whether the shell may run is rig's answer: the start goes to rig and its refusal is shown as it is.
    if (!this.execs) return this.notice(sessionId, this.m().execNotSet, "error");
    if (!text) return this.enqueue(sessionId, `hub-${randomUUID()}`, this.m().execUsage({ name }), notifies("info"));
    // cmd /c runs only up to the first line break.
    if (name === "cmd" && /[\r\n]/.test(text)) return this.notice(sessionId, this.m().execCmdOneLine, "error");
    const rec = this.store.get(sessionId);
    const cwd = rec?.cwd ?? (this.opts.projectsDir ? sessionCwd(sessionId, this.opts.projectsDir) : undefined);
    if (!cwd) return this.notice(sessionId, this.m().execNoCwd, "warning");
    const originProvider = this.engineers?.provider() ?? "claude";
    this.log.info(`/${name} for session ${sessionId}, message ${m.message_id}`);
    this.turnModeOn(sessionId);
    this.execs.command(sessionId, name, text, cwd, { chatId: String(m.chat.id), messageId: m.message_id, date: m.date }, originProvider);
  }

  private async onExecPress(api: TelegramApi, press: { id: string; data: string; fromId: string }): Promise<void> {
    const m = press.data.match(/^x:(\w+):(stop|run)$/);
    const action = m?.[2] === "stop" || m?.[2] === "run" ? m[2] : undefined;
    // A stop is a rig call: tracked, so the hub is busy until rig has answered.
    const pressed = !m?.[1] || !action ? Promise.resolve(this.m().execNotFound) : this.execs ? this.execs.press(m[1], action) : Promise.resolve(this.m().execNotSet);
    this.spawn(pressed);
    const answer = await pressed;
    if (m?.[1] && action) this.log.info(`exec ${m[1]}: ${action} pressed by ${press.fromId}: ${answer}`);
    await api.answerCallbackQuery(press.id, answer).catch(e => this.log.warn(`answering a button press failed: ${e}`));
  }

  private async onModePress(api: TelegramApi, press: { id: string; data: string; messageId: number; fromId: string }): Promise<void> {
    const match = /^m:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(manual|auto|acceptEdits|plan|dontAsk)$/i.exec(press.data);
    const sessionId = match?.[1];
    const mode = match?.[2] ? PERMISSION_MODES.find(value => value.toLowerCase() === match[2]?.toLowerCase()) : undefined;
    const cfg = this.opts.config();
    if (!sessionId || !mode || this.engineers?.provider() === "codex" || this.engineerSwitchDone || !this.store.get(sessionId)) {
      this.log.info(`malformed or stale mode button pressed by ${press.fromId}`);
      await api.answerCallbackQuery(press.id).catch(e => this.log.warn(`answering a mode button failed: ${e}`));
      return;
    }
    const wasStarting = this.isStarting(sessionId);
    this.onModeCommand(sessionId, mode);
    if (!wasStarting && this.isStarting(sessionId) && cfg.groupId) this.spawn(api.removeKeyboard(cfg.groupId, press.messageId).catch(e => this.log.warn(`removing mode buttons failed: ${e}`)));
    await api.answerCallbackQuery(press.id).catch(e => this.log.warn(`answering a mode button failed: ${e}`));
  }

  // A command's result reaches the agent as a topic message would: at once
  // with a window, after the start with a session starting or startable.
  private reportExec(sessionId: string, inbound: Inbound): void {
    this.deliveryOrder(inbound);
    const replay = this.replays.get(sessionId);
    if (this.hold(sessionId, { inbound })) {
      // The starting window must not receive this result yet.
    } else if (replay) {
      this.keepInOrder(replay.held, { inbound });
    } else if (this.connOf(sessionId)) {
      this.deliverInbound(sessionId, inbound);
    } else this.launch(sessionId, undefined, [{ inbound }]);
    // The last command ended: the hub may go idle again.
    if (!this.execs?.running()) this.armIdle();
  }

  private async reportExecToCodex(sessionId: string, execId: string, content: string): Promise<boolean> {
    if (!this.engineers) return false;
    this.machineQueries++;
    try {
      if (this.engineerSwitchDone) await this.engineerSwitchDone;
      if (!this.running) return false;
      const answer = await this.engineers.runSystemReport?.(sessionId, execId, content);
      if (answer === undefined || !this.running) return false;
      if (answer) this.enqueue(sessionId, `codex-${sessionId}-exec-${execId}`, answer, true);
      return true;
    } finally {
      this.endMachineQuery();
    }
  }

  private deliverInbound(sessionId: string, inbound: Inbound): void {
    if (this.hold(sessionId, { inbound })) return;
    const ws = this.connOf(sessionId);
    if (!ws) {
      this.releaseHeld(sessionId, [{ inbound }]);
      return;
    }
    this.send(ws, { type: "inbound", content: inbound.content, meta: inbound.meta });
    this.deliveredItems.add(inbound);
    inbound.onSent();
    this.log.info(`command result ${inbound.meta.exec_id ?? "?"} → session ${sessionId}`);
  }

  // A rig session action holds the session: a start or a mode change, or a stop or a cleanup.
  private isStarting(sessionId: string): boolean {
    return this.launches.has(sessionId);
  }

  // /run and /mode wait for nothing: while a start or a mode change is under way they say it is starting, while
  // a stop or a cleanup is under way they say that. True when refused.
  private refuseWhileHolding(sessionId: string): boolean {
    const held = this.launches.get(sessionId);
    if (!held) return false;
    this.notice(sessionId, held.ending ? this.m().sessionEnding : this.m().sessionAlreadyStarting, "info");
    return true;
  }

  private setTimer(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
    return this.timers.setTimer(fn, ms);
  }

  private clearTimer(timer: ReturnType<typeof setTimeout> | undefined): void {
    if (timer !== undefined) this.timers.clearTimer(timer);
  }

  private retainHeld(sessionId: string, held: Held[]): void {
    const saved = this.retained.get(sessionId) ?? [];
    for (const h of held) this.keepInOrder(saved, h);
    if (!saved.length) return;
    this.retained.set(sessionId, saved);
    this.notice(sessionId, this.m().pendingDelivery({ count: saved.length }), "warning");
  }

  private rerouteBatch(sessionId: string, ws: WS, messages: Message[]): boolean {
    if (this.connOf(sessionId) === ws && !messages.some(message => this.hold(sessionId, { message }))) return false;
    this.releaseHeld(sessionId, messages.map(message => ({ message })));
    return true;
  }

  // The hub's own copy goes, as for files from a window.
  private sendExecFile(sessionId: string, path: string, name: string, kind: MessageKind): void {
    const id = randomUUID();
    const copy = join(this.opts.filesDir, id, name);
    mkdirSync(dirname(copy), { recursive: true });
    copyFileSync(path, copy);
    const file: OutFile = { path: copy, name, size: statSync(copy).size, kind: "document" };
    if (this.outbox.add(`exec-${id}`, sessionId, [filesPiece([file], undefined, notifies(kind))])) this.spawn(this.pump(sessionId));
  }

  // A window on the default login does not name its account in its config
  // dir; cswap tells which account that login is.
  private askDefaultAccount(ws: WS, configDir: string | undefined): void {
    if (!this.hasAccounts() || !configDir || !isDefaultConfigDir(configDir, this.opts.defaultConfigDir ?? DEFAULT_CONFIG_DIR, this.opts.platform ?? PLATFORM)) return;
    this.spawn((this.opts.defaultAccount ?? defaultLoginAccount)().then(account => {
      const sid = ws.data.sessionId;
      if (!account || !sid) return this.log.warn(`window ${ws.data.windowKey}: the account of the default login is unknown`);
      this.log.info(`window ${ws.data.windowKey} runs on the default login, account ${account}`);
      ws.data.account = account;
      this.store.setWhere(sid, undefined, account);
    }));
  }

  // The hub's own word in a session's topic, in order with the rest.
  private notice(sessionId: string, text: string, kind: MessageKind): void {
    this.enqueue(sessionId, `hub-${randomUUID()}`, text, notifies(kind));
  }

  // A silent notice needed only until the session's agent starts working; returns its source id.
  private launchNotice(sessionId: string, text: string): string {
    const source = `${LAUNCH_NOTICE}${randomUUID()}`;
    this.enqueue(sessionId, source, text, notifies("info"));
    return source;
  }

  // A start whose rig request waits for the session (a turn of the window it restarts) says so in a notice of its
  // own, taken away once rig reports any subsequent non-waiting state.
  private launchProgress(sessionId: string): (state: SessionProgress) => void {
    let waiting: string | undefined;
    return state => {
      if (state === "waiting") waiting = this.launchNotice(sessionId, this.m().sessionWaiting);
      else if (waiting !== undefined) {
        this.retractLaunchNotice(sessionId, waiting);
        waiting = undefined;
      }
    };
  }

  // A queued notice leaves the queue; one in the topic is deleted. One being sent right now has left the queue by
  // the time it is sent, and launchNoticeSent deletes it then.
  private retractLaunchNotice(sessionId: string, source: string): void {
    const notices = this.launchNotices.get(sessionId) ?? [];
    const sent = notices.filter(n => n.item.startsWith(`${source}#`));
    for (const item of this.outbox.items().filter(i => i.id.startsWith(`${source}#`))) this.outbox.remove(item.id);
    if (!sent.length) return;
    this.launchNotices.set(sessionId, notices.filter(n => !sent.includes(n)));
    for (const { id } of sent) this.deleteLaunchNotice(id);
  }

  private launchNoticeSent(sessionId: string, item: string, messageId: number, text: string): void {
    // The pump removes an item after sending it, so one gone already was taken out of the queue while it was sent.
    if (!this.outbox.items().some(i => i.id === item)) return this.deleteLaunchNotice(messageId);
    const notice = { id: messageId, text, item };
    this.launchNotices.set(sessionId, [...(this.launchNotices.get(sessionId) ?? []), notice]);
    const end = this.launchEnds.get(sessionId);
    if (this.connOf(sessionId)?.data.busy || end === "failed") this.dropLaunchNotices(sessionId);
    else if (end === "started") this.editLaunchNotice(notice);
  }

  // The start notice is one message: a queued one changes in place, one in
  // the topic is edited, and a failed start takes it away.
  private launchEnded(sessionId: string, end: "started" | "failed"): void {
    this.launchEnds.set(sessionId, end);
    for (const item of this.outbox.items().filter(i => i.sessionId === sessionId && i.id.startsWith(LAUNCH_NOTICE))) {
      if (end === "started") this.outbox.setText(item.id, this.m().sessionLaunched);
      else this.outbox.remove(item.id);
    }
    if (end === "failed") return this.dropLaunchNotices(sessionId);
    for (const notice of this.launchNotices.get(sessionId) ?? []) this.editLaunchNotice(notice);
  }

  private editLaunchNotice(notice: { id: number; text: string }): void {
    const api = this.opts.api;
    const groupId = this.opts.config().groupId;
    const launched = this.m().sessionLaunched;
    if (notice.text === launched || !api || !groupId) return;
    notice.text = launched;
    this.spawn(api.editMessageText(groupId, notice.id, launched).catch(e => this.log.warn(`editing start notice ${notice.id} failed: ${e}`)));
  }

  private dropLaunchNotices(sessionId: string): void {
    const notices = this.launchNotices.get(sessionId);
    if (!notices) return;
    this.launchNotices.delete(sessionId);
    for (const { id } of notices) this.deleteLaunchNotice(id);
  }

  private deleteLaunchNotice(messageId: number): void {
    const api = this.opts.api;
    const groupId = this.opts.config().groupId;
    if (!api || !groupId) return;
    this.spawn(api.deleteMessage(groupId, messageId).catch(e => this.log.warn(`deleting start notice ${messageId} failed: ${e}`)));
  }

  // Photos inside are downloaded like a photo message; a photo that fails keeps
  // its file_id in the text, as other files do.
  private async richContent(api: TelegramApi, rich: RichMessage, images?: string[]): Promise<string> {
    const paths = new Map<string, string>();
    for (const id of richPhotos(rich)) {
      try {
        const path = await api.downloadFile(id, this.opts.inboxDir);
        paths.set(id, path);
        images?.push(path);
      } catch (e) {
        this.log.warn(`photo download failed: ${e}`);
      }
    }
    return richToMarkdown(rich, paths);
  }

  // Same meta shape as the official telegram plugin.
  private async inboundOf(api: TelegramApi, m: Message): Promise<{ content: string; meta: ChannelMeta }> {
    const meta = baseMeta(m);
    const attach = (kind: string, f: { file_id: string; file_size?: number; mime_type?: string }, name?: string) => {
      meta.attachment_kind = kind;
      meta.attachment_file_id = f.file_id;
      if (f.file_size != null) meta.attachment_size = String(f.file_size);
      if (f.mime_type) meta.attachment_mime = f.mime_type;
      if (name) meta.attachment_name = name;
    };
    let content = m.text ?? m.caption ?? (m.rich_message ? await this.richContent(api, m.rich_message) : undefined);
    const best = m.photo?.at(-1);
    if (best) {
      content ??= "(photo)";
      try {
        meta.image_path = await api.downloadFile(best.file_id, this.opts.inboxDir);
      } catch (e) {
        this.log.warn(`photo download failed: ${e}`);
        attach("photo", best);
      }
    } else if (m.document) {
      const name = safeName(m.document.file_name);
      content ??= `(document: ${name ?? "file"})`;
      attach("document", m.document, name);
    } else if (m.voice) {
      content ??= "(voice message)";
      attach("voice", m.voice);
    } else if (m.audio) {
      const name = safeName(m.audio.file_name);
      content ??= `(audio: ${safeName(m.audio.title) ?? name ?? "audio"})`;
      attach("audio", m.audio, name);
    } else if (m.video) {
      content ??= "(video)";
      attach("video", m.video, safeName(m.video.file_name));
    } else if (m.video_note) {
      content ??= "(video note)";
      attach("video_note", m.video_note);
    } else if (m.sticker) {
      content ??= `(sticker${m.sticker.emoji ? ` ${m.sticker.emoji}` : ""})`;
      attach("sticker", m.sticker);
    }
    return { content: withContext(m, content ?? "", this.botId), meta };
  }

  // Puts a held message before the held ones that came after it: a batch
  // rerouted when its window closed is older than what was held meanwhile.
  // Arrival order also covers results and attachment preparation in flight.
  private keepInOrder(held: Held[], h: Held): void {
    if (held.some(x => "message" in h ? "message" in x && x.message === h.message : "inbound" in x && x.inbound === h.inbound)) return;
    const order = this.deliveryOrder("message" in h ? h.message : h.inbound);
    const at = held.findIndex(x => this.deliveryOrder("message" in x ? x.message : x.inbound) > order);
    if (at < 0) held.push(h);
    else held.splice(at, 0, h);
  }

  private deliveryOrder(item: object): number {
    const existing = this.deliveryOrders.get(item);
    if (existing !== undefined) return existing;
    const order = this.nextDeliveryOrder++;
    this.deliveryOrders.set(item, order);
    return order;
  }
}

// Queue item ids are `<plugin message id>#<n>`, replacements add `.<m>`.
function messageOf(itemId: string): string {
  return itemId.slice(0, itemId.lastIndexOf("#"));
}

function names(files: OutFile[]): string {
  return files.map(f => f.name).join(", ");
}

// Text in pieces of at most one plain message, silent; markdown: formatted
// with entities.
function textPieces(text: string, markdown: boolean): Piece[] {
  return formattedPieces(markdown ? toTelegram(text) : { text, entities: [] });
}

function formattedPieces(f: Formatted): Piece[] {
  return chunk(f).map(p => ({ text: p.text, silent: true, ...(p.entities.length ? { entities: p.entities } : {}) }));
}

// A card is one message: its first chunk, should it ever outgrow one.
function sameFormatted(a: Formatted, b: Formatted): boolean {
  return a.text === b.text && JSON.stringify(a.entities) === JSON.stringify(b.entities);
}

function cardFormat(f: Formatted): Formatted {
  return chunk(f)[0] ?? { text: f.text, entities: f.entities };
}

function markdownPieces(md: string): Piece[] {
  if (messageKind(md) === "plain") return textPieces(md, true);
  return richPieces(md).flatMap(p => (p.blocks ? [{ text: p.text, silent: true, rich: p.blocks }] : textPieces(p.text, true)));
}

function filesPiece(files: OutFile[], caption: Formatted | undefined, loud: boolean): Piece {
  return {
    text: caption?.text ?? "",
    silent: !loud,
    files,
    ...(caption?.entities.length ? { entities: caption.entities } : {}),
  };
}

// What a delivered message was, for the log: its kind, length and formatting,
// never its text.
function shapeOf(m: Message, content: string): string {
  const types = [...new Set((m.entities ?? m.caption_entities ?? []).map(e => e.type))];
  return `${kindOfMessage(m)}, ${content.length} chars${types.length ? `, entities ${types.join(", ")}` : ""}`;
}

function kindOfMessage(m: Message): string {
  return (["rich_message", "photo", "document", "voice", "audio", "video", "video_note", "sticker"] as const).find(k => m[k]) ?? "text";
}

// A message that interrupts the agent: its own text starts with "!". A
// forward carries someone else's text, so it never does.
function isInterrupt(m: Message): boolean {
  return !m.forward_origin && (m.text ?? m.caption ?? "").trimStart().startsWith(INTERRUPT_PREFIX);
}

// What a topic message does to an open poll: a command works as usual and
// leaves it open, a "!" message cancels it, anything else is the answer.
function pollRole(m: Message, botUsername: string | undefined): "pass" | "cancel" | "answer" {
  if (m.text !== undefined && hubCommandOf(m.text, botUsername)) return "pass";
  return isInterrupt(m) ? "cancel" : "answer";
}

// The message as the agent gets it: the "!" is a signal for the hub only. A
// caption left empty goes, so a photo is still named.
function withoutInterrupt(m: Message): Message {
  if (m.text !== undefined) return { ...m, text: m.text.replace(INTERRUPT_MARK, "") };
  return { ...m, caption: m.caption?.replace(INTERRUPT_MARK, "") || undefined };
}

// Who sent a topic message and when; a batch carries its first message's.
function baseMeta(m: Message): ChannelMeta {
  return {
    chat_id: String(m.chat.id),
    message_id: String(m.message_id),
    user: m.from?.username ?? String(m.from?.id),
    user_id: String(m.from?.id),
    ts: new Date(m.date * MS_PER_SECOND).toISOString(),
  };
}

// Uploader-controlled names land inside the <channel> tag; strip delimiters.
function safeName(s: string | undefined): string | undefined {
  return s?.replace(/[<>\[\]\r\n;"]/g, "_");
}

export function projectName(cwd: string): string {
  return cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd;
}
