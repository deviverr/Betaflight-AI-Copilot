/**
 * Checks a change set against what the board itself says: whether a setting
 * exists on this firmware, which values it takes, what it holds now, and,
 * after a write, whether it holds what was asked for.
 *
 * The firmware cannot be relied on to refuse nonsense. It parses numbers with
 * `atoi`, so `set p_pitch = high` is accepted and stores 0.
 */
import {
  activeIndex,
  bucketsOf,
  getSetting,
  scopeKey,
  type BetaflightConfig,
  type ProfileKind,
  type Scope,
} from "./config";
import type { ChangeSet, ProposedChange } from "./changeset";
import { restoreLines } from "./cliPolicy";

export interface SettingInfo {
  section: Scope["kind"];
  range?: { min: number; max: number };
  allowed?: string[];
  arrayLength?: number;
  stringMax?: number;
}

/**
 * Reads one setting out of a `get` response. `get` matches substrings, so the
 * response may describe several settings; only the exact name counts.
 */
export function parseSettingInfo(output: string, key: string): SettingInfo | null {
  const lines = output.split(/\r?\n/).map((line) => line.trim());
  const start = lines.findIndex((line) => line.toLowerCase().startsWith(`${key} = `));
  if (start === -1) return null;

  const info: SettingInfo = { section: "master" };
  for (const line of lines.slice(start + 1)) {
    if (/^[a-z0-9_]+ = /i.test(line)) break; // The next matching setting.
    const profile = line.match(/^(profile|rateprofile|battery_profile) \d+$/);
    if (profile) info.section = profile[1] as ProfileKind;
    const range = line.match(/^Allowed range: (-?\d+) - (-?\d+)$/);
    if (range) info.range = { min: Number(range[1]), max: Number(range[2]) };
    const allowed = line.match(/^Allowed values: (.+)$/);
    if (allowed) info.allowed = allowed[1].split(",").map((value) => value.trim());
    const array = line.match(/^Array length: (\d+)$/);
    if (array) info.arrayLength = Number(array[1]);
    const text = line.match(/^String length: \d+ - (\d+)$/);
    if (text) info.stringMax = Number(text[1]);
  }
  return info;
}

/** The value as the board will print it back, or why the board cannot take it. */
export function normalizeValue(info: SettingInfo, value: string): { value: string } | { error: string } {
  if (info.range) {
    const { min, max } = info.range;
    if (!/^-?\d+$/.test(value)) return { error: `needs a whole number from ${min} to ${max}, not "${value}"` };
    const number = Number(value);
    if (number < min || number > max) return { error: `must be from ${min} to ${max}, not ${value}` };
    return { value: String(number) };
  }
  if (info.allowed) {
    const match = info.allowed.find((entry) => entry.toLowerCase() === value.toLowerCase());
    return match ? { value: match } : { error: `takes ${info.allowed.join(", ")}, not "${value}"` };
  }
  if (info.arrayLength !== undefined) {
    const parts = value.split(",").map((part) => part.trim());
    if (parts.length !== info.arrayLength || !parts.every((part) => /^-?\d+$/.test(part))) {
      return { error: `needs ${info.arrayLength} whole numbers separated by commas` };
    }
    return { value: parts.map((part) => String(Number(part))).join(",") };
  }
  if (info.stringMax !== undefined) {
    return value.length <= info.stringMax
      ? { value }
      : { error: `takes at most ${info.stringMax} characters` };
  }
  return { error: "has no value range this app understands, so it cannot be checked" };
}

/** How many leading arguments say which entry a command edits: `resource MOTOR 1`, `aux 0`. */
const ENTRY_ARGUMENTS: Record<string, number> = {
  map: 0, board_name: 0, manufacturer_id: 0, mixer: 0,
  aux: 1, serial: 1, adjrange: 1, rxrange: 1, rxfail: 1, led: 1, color: 1,
  vtx: 1, servo: 1, mmix: 1, smix: 1, timer: 1,
  resource: 2, dma: 2, mode_color: 2, vtxtable: 1, beeper: 1,
};

/** The words that say which entry a command line edits. */
function entryOf(command: string, args: string): string {
  const list = words(args);
  // `vtxtable band 3 ...` names one of several bands, `smix reverse 5 2 r` one servo and input;
  // `beeper -X` and `beeper X` are one switch.
  let count = ENTRY_ARGUMENTS[command] ?? list.length;
  if (command === "vtxtable" && list[0] === "band") count = 2;
  if (command === "smix" && list[0] === "reverse") count = 3;
  const entry = list.slice(0, count).join(" ");
  return command === "beeper" ? entry.replace(/^-/, "") : entry;
}

const words = (text: string) => text.trim().toLowerCase().split(/\s+/).filter(Boolean);

/** What a full dump holds for the thing a change would write. */
export function currentValue(config: BetaflightConfig, change: ProposedChange): string | undefined {
  if (change.kind === "set") return getSetting(config, change.key, change.scope);
  if (change.kind === "feature") {
    const enabled = config.features.get(change.key.toUpperCase());
    return enabled === undefined ? undefined : enabled ? "on" : "off";
  }
  if (change.key === "mixer") return config.mixer || undefined;
  if (change.key === "board_name") return config.boardName || undefined;
  if (change.key === "manufacturer_id") return config.manufacturerId || undefined;
  const entry = entryOf(change.key, change.newValue);
  return config.directives.find((line) => line.command === change.key && entryOf(line.command, line.args) === entry)?.args;
}

/** Switching a tuning value on or off, or more than doubling or halving it, is not fine tuning. */
function isLargeStep(before: string | undefined, after: string): boolean {
  if (before === after) return false;
  if (/^off$/i.test(after) || /^off$/i.test(before ?? "")) return true;
  const from = Math.abs(Number(before));
  const to = Math.abs(Number(after));
  if (!Number.isFinite(from) || !Number.isFinite(to)) return false;
  return from === 0 || to === 0 || to > from * 2 || to < from / 2;
}

/** Names one setting of one profile. */
export const settingId = (change: ProposedChange) => `${scopeKey(change.scope)} ${change.key}`;

/** ACTUAL and QUICK rates are stored in tens of deg/s, which is easy to get wrong by a factor of ten. */
function rateHint(change: ProposedChange, changes: ProposedChange[], dump: BetaflightConfig): string | undefined {
  const part = change.key.match(/^(?:roll|pitch|yaw)_(rc_rate|srate)$/)?.[1];
  if (!part || change.kind !== "set") return undefined;
  const chosen = changes.find((other) => other.key === "rates_type" && scopeKey(other.scope) === scopeKey(change.scope));
  const type = (chosen?.newValue ?? getSetting(dump, "rates_type", change.scope))?.toUpperCase();
  const rate = `${Number(change.newValue) * 10} deg/s`;
  if (part === "srate" && (type === "ACTUAL" || type === "QUICK")) return `${rate} at full stick`;
  return part === "rc_rate" && type === "ACTUAL" ? `${rate} around centre` : undefined;
}

/**
 * Fills in every change from the board: its real section, its current value and
 * the canonical form of the new one. Returns the problems found; a change set
 * with any of them must not be offered for approval.
 */
export function checkAgainstBoard(
  changeSet: ChangeSet,
  dump: BetaflightConfig,
  settings: Map<string, SettingInfo | null>,
  /** Values the user last had or chose, by `settingId`, so many small automatic steps add up. */
  chosen: Map<string, string> = new Map(),
): { changeSet: ChangeSet; problems: string[] } {
  const problems: string[] = [];
  const seen = new Set<string>();

  const changes = changeSet.changes.map((original): ProposedChange => {
    const change = { ...original };

    if (change.kind === "set") {
      const info = settings.get(change.key);
      if (!info) {
        problems.push(`${change.key} does not exist on this firmware`);
        return change;
      }
      if (info.section === "master") change.scope = { kind: "master" };
      else if (change.scope.kind !== info.section) {
        change.scope = { kind: info.section, index: activeIndex(dump, info.section) };
      }
      if (change.scope.kind !== "master" && !bucketsOf(dump, change.scope.kind).has(change.scope.index)) {
        problems.push(`${change.key}: this board has no ${scopeKey(change.scope)}`);
        return change;
      }
      const result = normalizeValue(info, change.newValue);
      if ("error" in result) {
        problems.push(`${change.key} ${result.error}`);
        return change;
      }
      change.newValue = result.value;
    }

    change.oldValue = currentValue(dump, change);
    if (change.kind === "feature" && change.oldValue === undefined) {
      problems.push(`feature ${change.key.toUpperCase()} does not exist on this firmware`);
    }
    if (change.kind === "set" && change.oldValue === undefined) {
      problems.push(`${change.key}: its current value could not be read`);
    }

    if (
      change.risk === "safe" &&
      change.oldValue !== change.newValue &&
      (isLargeStep(change.oldValue, change.newValue) ||
        isLargeStep(chosen.get(settingId(change)) ?? change.oldValue, change.newValue))
    ) {
      change.risk = "dangerous";
    }
    if (change.kind === "command" && change.key === "serial" && !dump.directives.some((line) => line.command === "serial")) {
      problems.push("this firmware assigns ports with the *_uart settings, not with serial lines");
    }

    // Two values for one setting would make the diff show both and keep one.
    const target =
      change.kind === "command"
        ? `${change.key} ${entryOf(change.key, change.newValue)}`
        : `${change.kind} ${scopeKey(change.scope)} ${change.key}`;
    if (seen.has(target)) problems.push(`${change.key} is listed more than once`);
    seen.add(target);
    return change;
  });

  for (const change of changes) change.hint = rateHint(change, changes, dump);

  return {
    changeSet: {
      ...changeSet,
      changes,
      active: {
        profile: dump.activeProfile,
        rateprofile: dump.activeRateProfile,
        battery_profile: dump.activeBatteryProfile,
      },
    },
    problems,
  };
}

/** Changes whose "before" value is no longer what the board holds. */
export function findDrift(changeSet: ChangeSet, dump: BetaflightConfig): string[] {
  return changeSet.changes
    .filter((change) => currentValue(dump, change) !== change.oldValue)
    .map((change) => `${change.key} is now ${currentValue(dump, change) ?? "unset"}, not ${change.oldValue ?? "unset"}`);
}

/**
 * Compares a full dump with what the change set asked for. Command lines count
 * too: the firmware takes `mixer QUAD` as QUADP and clears an `aux` line it does
 * not understand, both without an error.
 */
export function readBack(changeSet: ChangeSet, dump: BetaflightConfig): string[] {
  const wrong: string[] = [];
  for (const change of changeSet.changes) {
    const actual = currentValue(dump, change);
    const same =
      change.kind === "command"
        ? words(actual ?? "").join(" ") === words(change.newValue).join(" ")
        : actual === change.newValue;
    if (!same) wrong.push(`${change.key} is ${actual ?? "missing"}, not ${change.newValue}`);
  }
  const active = changeSet.active;
  if (active && active.profile !== dump.activeProfile) wrong.push(`the active profile is ${dump.activeProfile}`);
  if (active && active.rateprofile !== dump.activeRateProfile) {
    wrong.push(`the active rate profile is ${dump.activeRateProfile}`);
  }
  return wrong;
}

/** Every line of a `diff all`, each with the profile it belongs to, plus the profiles selected at the end. */
function scopedLines(text: string): Set<string> {
  const lines = new Set<string>();
  const selected = new Map<string, string>();
  let scope = "";
  for (const line of restoreLines(text)) {
    const profile = line.match(/^(profile|rateprofile|battery_profile) (\d+)$/i);
    if (profile) {
      selected.set(profile[1].toLowerCase(), profile[2]);
      scope = `${line.toLowerCase()}: `;
    } else lines.add(line.toLowerCase().startsWith("set ") ? scope + line : line);
  }
  for (const [kind, index] of selected) lines.add(`active ${kind} ${index}`);
  return lines;
}

/**
 * What differs between a backup and a `diff all` taken after replaying it. The
 * same firmware prints the same configuration the same way, so every line has
 * to match, in both directions.
 */
export function restoreMismatches(backupText: string, boardText: string): string[] {
  const wanted = scopedLines(backupText);
  const actual = scopedLines(boardText);
  return [
    ...[...wanted].filter((line) => !actual.has(line)).map((line) => `"${line}" is missing`),
    ...[...actual].filter((line) => !wanted.has(line)).map((line) => `"${line}" is not in the backup`),
  ];
}
