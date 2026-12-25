/**
 * A change set is the unit the AI proposes and the user approves: a list of
 * settings to write, each classified by how much damage getting it wrong can
 * do. Nothing reaches the flight controller except through one of these.
 */
import {
  findScope,
  getSetting,
  scopeKey,
  type BetaflightConfig,
  type ProfileKind,
  type Scope,
} from "./config";
import { DANGEROUS_COMMANDS, MODERATE_COMMANDS, lineProblem } from "./cliPolicy";

export type Risk = "safe" | "moderate" | "dangerous" | "blocked";

export interface ProposedChange {
  /** `set` writes a setting; `feature` toggles one; `command` is a raw CLI line. */
  kind: "set" | "feature" | "command";
  key: string;
  newValue: string;
  scope: Scope;
  oldValue?: string;
  reason: string;
  risk: Risk;
  /** Set when the change is refused outright, explaining why. */
  blockedReason?: string;
  /** What the new value means in plain units, where the CLI number misleads. */
  hint?: string;
}

export interface ChangeSet {
  id: string;
  title: string;
  summary: string;
  changes: ProposedChange[];
  createdAt: number;
  /**
   * The profiles the board was flying on. Writing to another profile selects
   * it, and `save` would keep that selection, so these are selected again.
   */
  active?: Record<ProfileKind, number>;
}

/**
 * Tuning knobs, named exactly: wrong values fly badly but do nothing on the
 * bench, and restoring the backup undoes them. Prefixes are not enough here —
 * `yaw_expo` is a rate, `yaw_motors_reversed` flips the quad on take-off.
 */
const SAFE_SETTINGS = [
  /^[pidfs]_(roll|pitch|yaw)$/,
  /^d_(min|max)_/,
  /^gyro_(lpf\d|lowpass\d?|notch\d)_/,
  /^dyn_notch_/,
  /^dterm_/,
  /^rpm_filter_/,
  /^(roll|pitch|yaw)_(rc_rate|srate|expo|rate_limit)$/,
  /^yaw_lowpass_hz$/,
  /^thr_(mid|expo|hover)$/,
  /^quickrates_rc_expo$/, // Not rates_type: it gives every stored rate another meaning.
  /^tpa_/,
  /^anti_gravity_/,
  /^iterm_/,
  /^feedforward_/,
  /^throttle_boost/,
  /^thrust_linear$/,
  /^vbat_sag_compensation$/,
  /^abs_control_/,
  /^(angle|horizon|acro_trainer)_/,
];

/** Ordinary setup that neither moves a motor nor decides what happens on signal loss. */
const MODERATE_SETTINGS = [
  /^(osd|vtx|blackbox|beeper|led|ledstrip|vcd|displayport|telemetry_disabled)_/,
  /^frsky_(default_lat|default_long|gps_format|unit|vfas_precision)$/,
  /^rc_smoothing/,
  /^(craft|pilot|profile|rateprofile)_name$/,
  /^name$/,
];

/**
 * Everything else — motor output, ESC protocol, failsafe, GPS, arming,
 * receiver, voltage limits, sensor alignment, and any setting this app has
 * never heard of — always waits for a person, in every mode.
 */
export function classifyKey(key: string): Risk {
  const lower = key.toLowerCase();
  if (lower.endsWith("_uart")) return "dangerous"; // Can take the receiver's port away.
  if (SAFE_SETTINGS.some((pattern) => pattern.test(lower))) return "safe";
  if (MODERATE_SETTINGS.some((pattern) => pattern.test(lower))) return "moderate";
  return "dangerous";
}

/** Commands not on an allowlist are blocked: new firmware adds commands no blocklist knows. */
export function classifyCommand(line: string): Risk {
  const head = line.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  if (MODERATE_COMMANDS.has(head)) return "moderate";
  if (DANGEROUS_COMMANDS.has(head)) return "dangerous";
  return "blocked";
}

export function riskOf(changes: ProposedChange[]): Risk {
  const order: Risk[] = ["safe", "moderate", "dangerous", "blocked"];
  return changes.reduce<Risk>(
    (worst, change) => (order.indexOf(change.risk) > order.indexOf(worst) ? change.risk : worst),
    "safe",
  );
}

/** Fills in `oldValue`, `scope` and `risk` from the live config. */
export function resolveChange(
  config: BetaflightConfig,
  input: { kind: ProposedChange["kind"]; key: string; value: string; reason?: string; scope?: Scope },
): ProposedChange {
  const key = input.key.trim().toLowerCase();
  const newValue = input.value.trim();
  const scope = input.scope ?? findScope(config, key) ?? defaultScopeFor(config, key);
  const change: ProposedChange = {
    kind: input.kind,
    key,
    newValue: input.kind === "feature" ? newValue.toLowerCase() : newValue,
    scope: input.kind === "set" ? scope : { kind: "master" },
    oldValue: input.kind === "set" ? getSetting(config, key, scope) : undefined,
    reason: input.reason ?? "",
    risk: input.kind === "command" ? classifyCommand(key) : input.kind === "set" ? classifyKey(key) : "dangerous",
  };
  const problem = problemWith(change);
  if (problem) {
    change.risk = "blocked";
    change.blockedReason = problem;
  }
  return change;
}

/** Forms whose effect the diff could not show and the read-back could not confirm. */
const WHOLE_TABLE = /^(mmix|smix|rxrange) +(reset|load)\b|^beeper +-?all\b/i;

/** Why a change must not reach the board at all, or null. */
function problemWith(change: ProposedChange): string | null {
  if (!/^[a-z0-9_]+$/.test(change.key)) {
    return `"${change.key.slice(0, 40)}" is not a single setting, feature or command name.`;
  }
  if (change.kind === "command" && change.risk === "blocked") {
    return (
      `The copilot never issues "${change.key}": only configuration commands are allowed. Motor spin, ` +
      "erase, bootloader, passthrough and reset commands are for you to run in Betaflight Configurator."
    );
  }
  if (change.kind === "command" && WHOLE_TABLE.test(renderCommand(change))) {
    return (
      `"${renderCommand(change).slice(0, 40)}" changes many entries at once and cannot be shown or checked line by line. ` +
      "Write each entry separately, or use Betaflight Configurator."
    );
  }
  if (change.key.startsWith("simplified_")) {
    return (
      `${change.key} does nothing by itself: the tuning sliders only act through a command that rewrites ` +
      "every profile, which the diff could not show. Set the PID and filter values directly."
    );
  }
  if (change.kind === "feature" && change.newValue !== "on" && change.newValue !== "off") {
    return `Feature ${change.key} needs the value "on" or "off".`;
  }
  if (!change.newValue) return `${change.key} has no value.`;
  const problem = lineProblem(renderCommand(change));
  return problem ? `The value for ${change.key} ${problem}.` : null;
}

function renderCommand(change: ProposedChange): string {
  if (change.kind === "set") return `set ${change.key} = ${change.newValue}`;
  if (change.kind === "feature") {
    return `feature ${change.newValue === "off" ? "-" : ""}${change.key.toUpperCase()}`;
  }
  return `${change.key} ${change.newValue}`;
}

/**
 * A key we have never seen in this config still has to land somewhere. PID and
 * rate keys are per-profile; everything else defaults to master.
 */
function defaultScopeFor(config: BetaflightConfig, key: string): Scope {
  if (/^(p|i|d|f)_(roll|pitch|yaw)$/.test(key) || key.startsWith("d_max_") || key.startsWith("dterm_")) {
    return { kind: "profile", index: config.activeProfile };
  }
  if (/^(roll|pitch|yaw)_(rc_rate|srate|expo)$/.test(key) || key.startsWith("rates_") || key.startsWith("thr_")) {
    return { kind: "rateprofile", index: config.activeRateProfile };
  }
  return { kind: "master" };
}

/** True when the change would write the value the board already holds. */
export function isNoop(change: ProposedChange): boolean {
  return change.oldValue !== undefined && change.oldValue === change.newValue;
}

/**
 * Renders a change set as the exact CLI lines that will be sent, including the
 * `profile` / `rateprofile` switches needed to put each `set` in the right
 * section, the switch back to the active profiles, and a final `save`.
 */
export function toCliCommands(changeSet: ChangeSet, options: { save?: boolean } = {}): string[] {
  const applicable = changeSet.changes.filter((c) => c.risk !== "blocked" && !isNoop(c));
  const commands: string[] = [];
  let currentScope = "master";
  const selected = new Map<ProfileKind, number>();

  // Group by scope so we switch profiles once, not once per setting.
  const ordered = [...applicable].sort(
    (a, b) => scopeKey(a.scope).localeCompare(scopeKey(b.scope)),
  );

  for (const change of ordered) {
    const key = scopeKey(change.scope);
    if (key !== currentScope) {
      if (change.scope.kind !== "master") {
        commands.push(key);
        selected.set(change.scope.kind, change.scope.index);
      }
      currentScope = key;
    }
    commands.push(renderCommand(change));
  }

  for (const [kind, index] of selected) {
    const active = changeSet.active?.[kind];
    if (active !== undefined && active !== index) commands.push(`${kind} ${active}`);
  }

  if (options.save !== false && commands.length) commands.push("save");
  return commands;
}

export interface DiffLine {
  scope: string;
  text: string;
  risk: Risk;
  /** True when the board already holds this value, so nothing will be written. */
  unchanged: boolean;
}

function describe(change: ProposedChange): string {
  const name = change.kind === "feature" ? `feature ${change.key.toUpperCase()}` : change.key;
  if (isNoop(change)) return `${name}: ${change.newValue}`;
  const unknown = change.kind === "command" ? "(nothing set)" : "(default)";
  return `${name}: ${change.oldValue ?? unknown} → ${change.newValue}${change.hint ? ` (${change.hint})` : ""}`;
}

/** Human-readable diff lines for the approval panel. */
export function renderDiff(changeSet: ChangeSet): DiffLine[] {
  return changeSet.changes.map((change) => ({
    scope: scopeKey(change.scope),
    risk: change.risk,
    unchanged: isNoop(change),
    text: describe(change),
  }));
}

export function newChangeSet(title: string, summary: string, changes: ProposedChange[]): ChangeSet {
  return {
    id: `cs_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    title,
    summary,
    changes,
    createdAt: Date.now(),
  };
}
