/**
 * Application state and orchestration. Owns the flight controller link, the
 * chat transcript, the AI provider selection, and the approval queue that sits
 * between the model and the board.
 */
import { reactive, computed, ref, shallowRef } from "vue";
import { FcLink, CliCommandError, SaveRefusedError, type FcIdentity } from "../msp/connection";
import { DEMO_CRAFT_NAME, SimulatedFlightController } from "../msp/simulator";
import { parseConfig, summarizeForModel, type BetaflightConfig } from "./config";
import { toCliCommands, renderDiff, type ChangeSet } from "./changeset";
import { decide, type PermissionMode } from "./permissions";
import {
  saveBackup, loadBackups, restoreCommands, checkRestoreTarget, type Backup, type RestoreTarget,
} from "./backup";
import { checkAgainstBoard, findDrift, parseSettingInfo, readBack, restoreMismatches, settingId, type SettingInfo } from "./verify";
import { cleanText, isCompleteDiff } from "./cliPolicy";
import { analyzeFile, type BlackboxAnalysis } from "../blackbox/analyze";
import { storage } from "./storage";
import { runAgent } from "../ai/agent";
import { buildSystemPrompt } from "../ai/prompts";
import type { ToolContext } from "../ai/tools";
import type { AiProvider, ChatMessage, ModelInfo } from "../ai/types";
import { OpenRouterProvider } from "../ai/providers/openrouter";
import { PuterProvider } from "../ai/providers/puter";
import { ByokProvider } from "../ai/providers/byok";
import { ChromeAiProvider } from "../ai/providers/chromeAi";

export type TranscriptEntry =
  | { id: string; kind: "user"; text: string }
  | { id: string; kind: "assistant"; text: string; streaming: boolean }
  | { id: string; kind: "tool"; label: string; detail: string; state: "running" | "done" | "error" }
  | { id: string; kind: "changeset"; changeSet: ChangeSet; status: ApprovalStatus; note: string }
  | { id: string; kind: "system"; text: string; level: "info" | "warn" | "error" };

/** `unverified`: `save` was sent, but the board could not be read back afterwards. */
export type ApprovalStatus = "pending" | "applied" | "rejected" | "failed" | "refused" | "unverified";

export type BoardJob = "reading" | "checking a proposal" | "writing changes" | "restoring a backup";

interface PendingApproval {
  entryId: string;
  resolve: (outcome: string) => void;
}

type ChangeSetEntry = Extract<TranscriptEntry, { kind: "changeset" }>;

let idCounter = 0;
const nextId = () => `e${++idCounter}`;

export const link = new FcLink();

export const providers: Record<string, AiProvider> = {
  puter: new PuterProvider(),
  openrouter: new OpenRouterProvider(),
  byok: new ByokProvider(),
  "chrome-ai": new ChromeAiProvider(),
};

export const state = reactive({
  // Connection
  connected: false,
  connecting: false,
  linkMode: "closed" as "closed" | "msp" | "cli",
  identity: null as null | Record<string, string>,
  connectionError: "",
  /** What the board is being used for right now; empty when it is free. */
  boardBusy: "" as BoardJob | "",
  /** True when the board on the other end is the built-in simulator. */
  demo: false,

  // Configuration
  config: null as BetaflightConfig | null,
  configLoading: false,

  // AI
  providerId: storage.get("bf-copilot.provider") ?? "puter",
  model: storage.get("bf-copilot.model") ?? "",
  models: [] as ModelInfo[],
  authenticated: false,
  providerError: "",

  // Agent
  busy: false,
  transcript: [] as TranscriptEntry[],
  history: [] as ChatMessage[],

  // Permissions
  mode: (storage.get("bf-copilot.mode") ?? "manual") as PermissionMode,

  // Extras
  backups: loadBackups() as Backup[],
  blackbox: null as BlackboxAnalysis | null,
  cliOutput: [] as string[],
});

export const pendingApproval = shallowRef<PendingApproval | null>(null);
export const abortController = ref<AbortController | null>(null);

export const activeProvider = computed(() => providers[state.providerId]);
export const currentModel = computed(() =>
  state.models.find((model) => model.id === state.model) ?? null,
);

link.onModeChange = (mode) => {
  state.linkMode = mode;
  state.connected = mode !== "closed";
  if (mode === "closed") {
    state.identity = null;
    state.config = null;
  }
};
link.onDisconnect = (reason) => {
  // A proposal was checked against this board; it must not reach the next one.
  rejectPending("The flight controller was disconnected, so this proposal no longer applies.");
  pushSystem(`Flight controller disconnected: ${reason ?? "unknown reason"}`, "warn");
};
link.onCliStream = (chunk) => {
  state.cliOutput.push(chunk);
  if (state.cliOutput.length > 400) state.cliOutput.shift();
};

// -------------------------------------------------------------- transcript

function push(entry: TranscriptEntry): TranscriptEntry {
  state.transcript.push(entry);
  // The reactive copy: changes made to the plain object would not be drawn.
  return state.transcript[state.transcript.length - 1];
}

export function pushSystem(text: string, level: "info" | "warn" | "error" = "info"): void {
  push({ id: nextId(), kind: "system", text, level });
}

export function clearTranscript(): void {
  rejectPending("The conversation was cleared.");
  state.transcript = [];
  state.history = [];
}

// -------------------------------------------------------------- connection

/** While a board restarts after a write it looks disconnected, but it is still being waited for. */
const cannotConnect = () => Boolean(state.boardBusy) || state.connecting || link.isConnected;

export async function connect(): Promise<void> {
  if (cannotConnect()) return;
  await openLink();
}

/**
 * Connects to the built-in simulated flight controller. Everything downstream —
 * MSP framing, CLI parsing, change sets, approvals — runs exactly as it does
 * against hardware; only the serial port is simulated.
 */
export async function connectDemo(): Promise<void> {
  if (cannotConnect()) return;
  simulator = new SimulatedFlightController();
  await openLink(simulator as unknown as SerialPort);
  if (state.connected) {
    pushSystem(
      "Demo mode: this is a simulated 5-inch 6S freestyle build, not a real aircraft. " +
        "Changes are applied to the simulation and nothing is written to hardware.",
    );
  }
}

let simulator: SimulatedFlightController | null = null;

/** The parts of the identity that are shown and quoted, without control characters. */
function shownIdentity(identity: FcIdentity): Record<string, string> {
  return Object.fromEntries(Object.entries(identity).map(([key, value]) => [key, cleanText(value, 60)]));
}

async function openLink(port?: SerialPort): Promise<void> {
  state.connecting = true;
  state.connectionError = "";
  try {
    const identity = await link.connect(undefined, port);
    state.demo = port !== undefined;
    state.identity = shownIdentity(identity);
    state.connected = true;
    pushSystem(
      `Connected to ${identity.variant} ${identity.firmwareVersion} on ${identity.targetName}` +
        (identity.craftName ? ` ("${cleanText(identity.craftName, 40)}")` : ""),
    );
    if (identity.variant !== "BTFL") {
      pushSystem(
        `This board reports firmware variant "${cleanText(identity.variant, 8)}". The copilot can read it ` +
          "and give advice, but only writes to Betaflight.",
        "warn",
      );
    }
    await refreshConfig(false);
  } catch (error) {
    state.connectionError = error instanceof Error ? error.message : String(error);
    pushSystem(state.connectionError, "error");
  } finally {
    state.connecting = false;
  }
}

export async function disconnect(): Promise<void> {
  if (state.boardBusy) return; // Never pull the link out from under a write.
  rejectPending("The flight controller was disconnected, so this proposal no longer applies.");
  await link.disconnect();
  state.connected = false;
  state.demo = false;
  simulator = null;
  state.identity = null;
  state.config = null;
}

/**
 * Runs one job on the board at a time. A restore started in the middle of a
 * write, or two reads mixing their answers, would leave the board in a state
 * nobody approved, so the second caller is turned away instead of queued.
 */
async function exclusive<T>(job: BoardJob, run: () => Promise<T>): Promise<T> {
  if (state.boardBusy) throw new Error(`The board is busy (${state.boardBusy}). Wait for that to finish.`);
  state.boardBusy = job;
  try {
    return await run();
  } finally {
    state.boardBusy = "";
  }
}

/** Reads `diff all` (or `dump all`) and parses it. */
export async function refreshConfig(full = false): Promise<BetaflightConfig> {
  if (!link.isConnected) throw new Error("Not connected");
  return exclusive("reading", () => readConfig(full));
}

async function readConfig(full = false): Promise<BetaflightConfig> {
  state.configLoading = true;
  try {
    await ensureCli();
    const config = parseConfig(await link.cli(full ? "dump all" : "diff all"));
    state.config = config;
    return config;
  } finally {
    state.configLoading = false;
  }
}

/** Every setting with its current value, defaults included. Does not touch `state.config`. */
async function readDump(): Promise<BetaflightConfig> {
  const text = await link.cli("dump all");
  if (!isCompleteDiff(text)) throw new Error("The board's full configuration did not arrive completely.");
  return parseConfig(text);
}

async function ensureCli(): Promise<void> {
  if (link.mode === "cli") return;
  if (link.mode === "msp" && (await link.isArmed())) {
    throw new Error("The aircraft is armed. Disarm it and take the props off first.");
  }
  await link.enterCli();
}

/**
 * Proof that the motors cannot be armed during a write. Opening the CLI makes
 * Betaflight block arming until the next reboot, and `status` shows that.
 */
async function assertCannotArm(): Promise<void> {
  const status = await link.cli("status");
  if (!/Arming disable flags:.*\bCLI\b/i.test(status)) {
    throw new Error("The board does not confirm that arming is blocked, so nothing was written.");
  }
}

async function takeBackup(label: string, origin: { byAssistant?: boolean; automatic?: boolean } = {}): Promise<Backup> {
  const text = await link.cli("diff all");
  if (!isCompleteDiff(text)) {
    throw new Error("The backup did not arrive completely, so nothing was written.");
  }
  const config = parseConfig(text);
  const earlier = loadBackups().filter((item) => !item.byAssistant);
  const backup = saveBackup({
    label: cleanText(label, 80),
    craftName: config.craftName || cleanText(link.identity?.craftName ?? "", 40),
    firmware: config.firmwareLine,
    text,
    uid: link.identity?.uid,
    demo: state.demo,
    ...origin,
  });
  state.backups = loadBackups();
  const dropped = earlier.filter((item) => !state.backups.some((kept) => kept.id === item.id));
  if (dropped.length) {
    pushSystem(
      `To make room, ${dropped.length} of the oldest backups ${dropped.length === 1 ? "was" : "were"} removed from this ` +
        "browser. Download the ones you want to keep.",
      "warn",
    );
  }
  return backup;
}

/** How long a board gets to restart. Tests shorten these. */
export const reboot = { waitMs: 3000, retryMs: 1500, attempts: 10 };

const sameBoard = (a: FcIdentity, b: FcIdentity) =>
  a.uid === b.uid && a.targetName === b.targetName && a.boardIdentifier === b.boardIdentifier;

/**
 * Reconnects after the flight controller reboots, which drops the USB device
 * for a few seconds. Returns false when that very board did not come back.
 */
async function reconnectAfterReboot(expected: FcIdentity, info: SerialPortInfo | null): Promise<boolean> {
  if (state.demo) {
    // The simulator closes its stream, standing in for a board that reboots and
    // re-enumerates. What was saved is still there afterwards.
    await new Promise((resolve) => setTimeout(resolve, 400));
    if (!simulator) return false;
    simulator = simulator.reboot();
    state.identity = shownIdentity(await link.connect(undefined, simulator as unknown as SerialPort));
    return true;
  }
  await new Promise((resolve) => setTimeout(resolve, reboot.waitMs));
  for (let attempt = 0; attempt < reboot.attempts; attempt++) {
    // Asked again each time: the board may come back as a new port object.
    for (const port of await navigator.serial.getPorts()) {
      const candidate = port.getInfo();
      if (info && (candidate.usbVendorId !== info.usbVendorId || candidate.usbProductId !== info.usbProductId)) {
        continue; // Some other serial device the user once allowed.
      }
      try {
        const identity = await link.connect(undefined, port);
        if (sameBoard(identity, expected)) {
          state.identity = shownIdentity(identity);
          return true;
        }
        await link.disconnect();
      } catch {
        // Board still enumerating.
      }
    }
    await new Promise((resolve) => setTimeout(resolve, reboot.retryMs));
  }
  return false;
}

/**
 * Drops everything written since the last `save`. The CLI edits the live
 * configuration in memory, so a half-applied batch left there would be made
 * permanent by the next `save`.
 */
async function discardUnsaved(expected: FcIdentity, info: SerialPortInfo | null): Promise<string> {
  if (!link.isConnected) {
    return (
      "The connection was lost before saving, so nothing is stored. Unplug the board from USB and battery " +
      "to drop the values still in its memory, then connect again."
    );
  }
  await link.exitCli();
  const back = await reconnectAfterReboot(expected, info).catch(() => false);
  if (!back) {
    return (
      "Nothing was saved. The board did not come back after the restart: unplug it from USB and battery, " +
      "then connect again."
    );
  }
  await readConfig().catch(() => undefined);
  return "Nothing was saved, and the board was restarted to drop the values it had already taken.";
}

type WriteOutcome = { status: "applied" | "unverified" | "failed"; note: string };

/**
 * The one procedure that changes a board: block arming, back up, write to
 * memory, read back, and only then save, restart and read back again. Any
 * doubt before `save` ends with the old configuration still in place.
 */
async function writeToBoard(job: {
  backupLabel: string;
  /** Applied under the permission mode, without a question. */
  automatic?: boolean;
  commands: string[];
  /** Runs before the first command, on the board's current state. */
  before?: (dump: BetaflightConfig) => string[];
  /** Reads the board and returns the differences from what was asked for. */
  check: () => Promise<string[]>;
}): Promise<WriteOutcome> {
  const identity = link.identity;
  if (!link.isConnected || !identity) return { status: "failed", note: "No flight controller is connected." };
  if (identity.variant !== "BTFL") {
    return { status: "failed", note: "The copilot only writes to boards running Betaflight. Nothing was written." };
  }
  const info = link.portInfo;
  const commands = job.commands.filter((command) => command !== "save");
  const few = (items: string[]) => items.slice(0, 5).join("; ") + (items.length > 5 ? `; and ${items.length - 5} more` : "");

  let backup: Backup;
  try {
    await ensureCli();
    await assertCannotArm();
    backup = await takeBackup(job.backupLabel, { automatic: job.automatic });
    const drift = job.before?.(await readDump()) ?? [];
    if (drift.length) {
      await readConfig();
      return {
        status: "failed",
        note: `The board no longer matches this diff (${few(drift)}). Nothing was written; ask for a new proposal.`,
      };
    }
  } catch (error) {
    return { status: "failed", note: `${messageOf(error)} Nothing was written.` };
  }

  try {
    await link.cliBatch(commands);
    const wrong = await job.check();
    if (wrong.length) throw new Error(`The board did not take the values as shown: ${few(wrong)}.`);
  } catch (error) {
    const cause =
      error instanceof CliCommandError
        ? `The flight controller rejected "${error.command}": ${cleanText(error.output, 200)}.`
        : messageOf(error);
    const result = await discardUnsaved(identity, info).catch(() => "Nothing was saved. Unplug the board and reconnect.");
    return { status: "failed", note: `${cause} ${result}` };
  }

  try {
    await link.saveAndReboot();
  } catch (error) {
    if (error instanceof SaveRefusedError) {
      const result = await discardUnsaved(identity, info).catch(() => "Unplug the board and reconnect.");
      return { status: "failed", note: `${error.message}. ${result}` };
    }
    // Anything else leaves it open whether `save` arrived. Reading back decides.
  }

  const unsure = `Backup ${backup.id} holds the previous configuration.`;
  try {
    if (!(await reconnectAfterReboot(identity, info))) {
      return {
        status: "unverified",
        note: `Save was sent, but the board did not come back, so the result is not confirmed. Reconnect and check before flying. ${unsure}`,
      };
    }
    await readConfig();
    const wrong = await job.check();
    if (wrong.length) {
      return {
        status: "unverified",
        note: `After the restart the board holds something else: ${few(wrong)}. Check before flying. ${unsure}`,
      };
    }
  } catch (error) {
    return {
      status: "unverified",
      note: `Save was sent, but reading back failed: ${messageOf(error)} Reconnect and check before flying. ${unsure}`,
    };
  }
  return { status: "applied", note: `Saved, and read back from the board after the restart. ${unsure}` };
}

function messageOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return /[.!)]$/.test(message) ? message : `${message}.`;
}

// -------------------------------------------------------------- approvals

/**
 * The single gate every proposal passes through. Returns a sentence describing
 * the outcome, which goes back to the model as the tool result.
 */
export async function submitChangeSet(proposed: ChangeSet): Promise<string> {
  // One question at a time; a second one would leave the first without an answer.
  if (pendingApproval.value) return "Refused: another proposal is still waiting for the user.";

  const entry = push({
    id: nextId(),
    kind: "changeset",
    changeSet: proposed,
    status: "pending",
    note: "Checking every value against the board…",
  }) as ChangeSetEntry;
  const refuse = (reason: string) => {
    entry.status = "refused";
    entry.note = reason;
    return `Refused: ${reason}`;
  };

  if (decide(state.mode, proposed).action === "refuse") {
    return refuse(decide(state.mode, proposed).reason);
  }

  try {
    const { changeSet, problems } = await exclusive("checking a proposal", () => checkProposal(proposed));
    entry.changeSet = changeSet;
    if (problems.length) return refuse(`${problems.join("; ")}. Nothing was written.`);
  } catch (error) {
    return refuse(`${messageOf(error)} Nothing was written.`);
  }

  const decision = decide(state.mode, entry.changeSet);
  entry.note = decision.reason;
  if (decision.action === "refuse") return refuse(decision.reason);
  // Stop pressed while the board was being read.
  if (abortController.value?.signal.aborted) return refuse("The user cancelled the turn.");
  if (decision.action === "apply") return applyChangeSet(entry, true);

  return new Promise<string>((resolve) => {
    pendingApproval.value = { entryId: entry.id, resolve };
  });
}

async function checkProposal(proposed: ChangeSet) {
  if (link.identity?.variant !== "BTFL") throw new Error("The copilot only writes to boards running Betaflight.");
  await ensureCli();
  const settings = new Map<string, SettingInfo | null>();
  for (const change of proposed.changes) {
    if (change.kind === "set" && !settings.has(change.key)) {
      settings.set(change.key, parseSettingInfo(await link.cli(`get ${change.key}`), change.key));
    }
  }
  const prefix = chosenPrefix();
  const chosen = new Map(
    [...chosenValues].filter(([id]) => id.startsWith(prefix)).map(([id, value]) => [id.slice(prefix.length), value]),
  );
  return checkAgainstBoard(proposed, await readDump(), settings, chosen);
}

export async function approvePending(): Promise<void> {
  const pending = pendingApproval.value;
  if (!pending) return;
  pendingApproval.value = null;
  const entry = state.transcript.find(
    (item) => item.id === pending.entryId,
  ) as ChangeSetEntry | undefined;
  if (!entry) return;
  pending.resolve(await applyChangeSet(entry));
}

export function rejectPending(reason = "The user declined these changes."): void {
  const pending = pendingApproval.value;
  if (!pending) return;
  pendingApproval.value = null;
  const entry = state.transcript.find(
    (item) => item.id === pending.entryId,
  ) as ChangeSetEntry | undefined;
  if (entry) {
    entry.status = "rejected";
    entry.note = reason;
  }
  pending.resolve(`Rejected: ${reason}`);
}

/** What each setting held before the first automatic change to it, or what the user last approved. */
const chosenValues = new Map<string, string>();
const chosenPrefix = () => `${link.identity?.uid ?? ""} `;

function rememberChoice(changeSet: ChangeSet, prefix: string, automatic: boolean): void {
  for (const change of changeSet.changes) {
    if (change.kind !== "set") continue;
    const id = prefix + settingId(change);
    if (!automatic) chosenValues.set(id, change.newValue);
    else if (!chosenValues.has(id) && change.oldValue !== undefined) chosenValues.set(id, change.oldValue);
  }
}

async function applyChangeSet(entry: ChangeSetEntry, automatic = false): Promise<string> {
  const changeSet = entry.changeSet;
  const commands = toCliCommands(changeSet);
  if (!commands.length) {
    entry.status = "applied";
    entry.note = "Every value was already set; nothing to write.";
    return "No changes needed: the board already holds these values.";
  }

  entry.note = "Writing. Do not unplug the board.";
  rememberChoice(changeSet, chosenPrefix(), automatic);
  let outcome: WriteOutcome;
  try {
    outcome = await exclusive("writing changes", () =>
      writeToBoard({
        backupLabel: `before: ${changeSet.title}`,
        automatic,
        commands,
        before: (dump) => findDrift(changeSet, dump),
        check: async () => readBack(changeSet, await readDump()),
      }),
    );
  } catch (error) {
    outcome = { status: "failed", note: `${messageOf(error)} Nothing was written.` };
  }

  entry.status = outcome.status;
  entry.note = outcome.note;
  const label = { applied: "Applied", unverified: "NOT CONFIRMED", failed: "Failed" }[outcome.status];
  return `${label}. ${entry.note}`;
}

/** What a restore would mean for the connected board; shown before asking the user to confirm it. */
export function previewRestore(backup: Backup): ReturnType<typeof checkRestoreTarget> {
  const target: RestoreTarget = {
    boardName: state.config?.boardName ?? "",
    uid: link.identity?.uid ?? "",
    firmware: state.config?.firmwareLine ?? "",
    demo: state.demo,
  };
  if (!link.isConnected || !state.config) return { refuse: "Connect the flight controller first." };
  if (!isCompleteDiff(backup.text)) return { refuse: "This backup is incomplete, so it cannot be restored safely." };
  // Backups from version 1.0 do not say that they came from the demo.
  return checkRestoreTarget({ ...backup, demo: backup.demo ?? backup.craftName === DEMO_CRAFT_NAME }, target);
}

/** Replays a backup. The caller has shown `previewRestore` and got the user's confirmation. */
export async function restoreBackup(backup: Backup): Promise<void> {
  const preview = previewRestore(backup);
  if ("refuse" in preview) {
    pushSystem(`Restore refused: ${preview.refuse}`, "error");
    return;
  }
  rejectPending("A backup is being restored, so this proposal no longer applies.");
  try {
    const commands = restoreCommands(backup);
    const outcome = await exclusive("restoring a backup", () =>
      writeToBoard({
        backupLabel: `before restoring: ${backup.label}`,
        commands,
        check: async () => {
          const text = await link.cli("diff all");
          if (!isCompleteDiff(text)) throw new Error("The restored configuration could not be read completely.");
          return restoreMismatches(backup.text, text);
        },
      }),
    );
    const when = new Date(backup.createdAt).toLocaleString();
    if (outcome.status === "applied") pushSystem(`Restored the backup from ${when}. ${outcome.note}`);
    else pushSystem(`Restoring the backup from ${when}: ${outcome.note}`, "error");
  } catch (error) {
    pushSystem(`Restore did not start: ${messageOf(error)}`, "error");
  }
}

// -------------------------------------------------------------- AI plumbing

export async function selectProvider(id: string): Promise<void> {
  state.providerId = id;
  storage.set("bf-copilot.provider", id);
  state.providerError = "";
  await refreshProviderState();
}

export async function refreshProviderState(): Promise<void> {
  const provider = activeProvider.value;
  if (!provider) return;
  await provider.prepare?.();
  state.authenticated = provider.isAuthenticated();
  if (!state.authenticated) {
    state.models = [];
    return;
  }
  try {
    state.models = await provider.listModels();
    if (!state.models.some((model) => model.id === state.model)) {
      state.model = state.models.find((model) => model.supportsTools)?.id ?? state.models[0]?.id ?? "";
      storage.set("bf-copilot.model", state.model);
    }
  } catch (error) {
    state.providerError = error instanceof Error ? error.message : String(error);
  }
}

export async function loginProvider(): Promise<void> {
  state.providerError = "";
  try {
    await activeProvider.value.login();
    await refreshProviderState();
  } catch (error) {
    state.providerError = error instanceof Error ? error.message : String(error);
  }
}

export function setModel(id: string): void {
  state.model = id;
  storage.set("bf-copilot.model", id);
}

export function setMode(mode: PermissionMode): void {
  state.mode = mode;
  storage.set("bf-copilot.mode", mode);
}

const toolContext: ToolContext = {
  isConnected: () => link.isConnected,
  getConfig: () => state.config,
  refreshConfig: (full) => refreshConfig(full),
  runReadOnlyCli: (command) =>
    exclusive("reading", async () => {
      await ensureCli();
      return link.cli(command);
    }),
  readTelemetry: () =>
    exclusive("reading", async () => (link.mode === "cli" ? link.cli("status") : link.readTelemetry())),
  getBlackbox: () => state.blackbox,
  submitChangeSet,
  saveBackup: (label) =>
    exclusive("reading", async () => {
      await ensureCli();
      return (await takeBackup(label, { byAssistant: true })).id;
    }),
};

export async function sendMessage(text: string): Promise<void> {
  const trimmed = text.trim();
  if (!trimmed || state.busy) return;

  const provider = activeProvider.value;
  if (!provider?.isAuthenticated()) {
    pushSystem("Connect an AI provider first — see the Provider panel.", "warn");
    return;
  }
  if (!state.model) {
    pushSystem("Pick a model first.", "warn");
    return;
  }

  push({ id: nextId(), kind: "user", text: trimmed });
  state.history.push({ role: "user", content: trimmed });
  state.busy = true;
  abortController.value = new AbortController();

  const startAnswer = () =>
    push({ id: nextId(), kind: "assistant", text: "", streaming: true }) as Extract<
      TranscriptEntry,
      { kind: "assistant" }
    >;
  let assistantEntry = startAnswer();

  const supportsTools = currentModel.value?.supportsTools ?? true;
  if (!supportsTools) {
    pushSystem(
      `${currentModel.value?.label} cannot call tools, so the copilot is in advisory mode: ` +
        "it will explain and suggest CLI lines, but cannot read or write the board itself.",
      "warn",
    );
  }

  const systemPrompt = buildSystemPrompt({
    mode: state.mode,
    connected: state.connected,
    hasTools: supportsTools,
    fcSummary: state.config
      ? `${JSON.stringify(state.identity)}\n\n${summarizeForModel(state.config)}`
      : state.identity
        ? JSON.stringify(state.identity)
        : undefined,
  });

  let toolEntry: Extract<TranscriptEntry, { kind: "tool" }> | null = null;

  try {
    const generator = runAgent(state.history, {
      provider,
      model: state.model,
      supportsTools,
      systemPrompt,
      context: toolContext,
      signal: abortController.value.signal,
    });

    let result = await generator.next();
    while (!result.done) {
      const event = result.value;
      if (event.type === "text" && event.text) {
        // Text after a tool call belongs below it, not above.
        if (state.transcript.at(-1)?.id !== assistantEntry.id) {
          assistantEntry.streaming = false;
          assistantEntry = startAnswer();
        }
        assistantEntry.text += event.text;
      } else if (event.type === "tool_start") {
        assistantEntry.streaming = false;
        toolEntry = push({
          id: nextId(),
          kind: "tool",
          label: event.toolName ?? "tool",
          detail: truncate(event.toolArgs ?? "", 200),
          state: "running",
        }) as Extract<TranscriptEntry, { kind: "tool" }>;
      } else if (event.type === "tool_end") {
        if (toolEntry) {
          toolEntry.state = event.result?.content.startsWith("Error") ? "error" : "done";
          toolEntry.detail =
            event.result?.display?.kind === "text"
              ? event.result.display.text
              : truncate(event.result?.content ?? "", 200);
        }
      } else if (event.type === "error") {
        pushSystem(event.message ?? "Unknown error", "error");
      }
      result = await generator.next();
    }

    state.history = result.value.filter((message) => message.role !== "system");
  } catch (error) {
    pushSystem(error instanceof Error ? error.message : String(error), "error");
  } finally {
    assistantEntry.streaming = false;
    state.busy = false;
    abortController.value = null;
  }
}

export function cancel(): void {
  abortController.value?.abort();
  rejectPending("The user cancelled the turn.");
}

export async function loadBlackbox(file: File): Promise<void> {
  try {
    state.blackbox = await analyzeFile(file);
    pushSystem(
      `Loaded blackbox log "${cleanText(file.name)}"` +
        (state.blackbox.headerOnly
          ? " — header only; export a CSV for full analysis."
          : `: ${state.blackbox.frameCount} frames over ${state.blackbox.durationSeconds.toFixed(1)}s.`),
      state.blackbox.headerOnly ? "warn" : "info",
    );
  } catch (error) {
    pushSystem(error instanceof Error ? error.message : String(error), "error");
  }
}

export { renderDiff };

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
