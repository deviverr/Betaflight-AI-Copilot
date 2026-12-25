/**
 * What may be typed into a flight controller's CLI, decided in one place.
 *
 * Everything here works by allowlist. The CLI is line based, so a value that
 * contains a line break is not a value but a second command, and firmware
 * versions keep adding commands (`dxw` writes raw memory, `serialpassthrough`
 * hands the port away) that a blocklist would not know about.
 */

/** Betaflight's CLI input buffer is 256 bytes, 128 on some older targets; longer lines are cut silently. */
const MAX_LINE = 120;

/**
 * Printable ASCII only. A line break would start a second command, `#` makes
 * the firmware drop the rest of the line, and `?` or a tab triggers completion.
 */
const PLAIN_TEXT = /^[\x20-\x7e]*$/;

/** Returns why a line cannot be sent exactly as shown, or null when it can. */
export function lineProblem(line: string): string | null {
  if (!PLAIN_TEXT.test(line)) return "contains a line break or a non-ASCII character";
  if (/[#?]/.test(line)) return "contains # or ?, which the CLI does not take literally";
  if (line.length > MAX_LINE) return `is longer than ${MAX_LINE} characters`;
  return null;
}

// ------------------------------------------------------------------ reading

const NO_ARGUMENT_READS = new Set([
  "status", "version", "tasks", "help", "sd_info", "flash_info", "vtx_info",
  "rc_smoothing_info", "dshot_telemetry_info", "mcu_id",
  // These write when given arguments and only list when given none.
  "feature", "map", "mixer", "serial", "aux", "adjrange", "beeper", "led",
  "rxrange", "rxfail", "vtx", "vtxtable", "profile", "rateprofile",
  "battery_profile", "resource", "timer", "dma",
]);

const READS_WITH_ARGUMENTS = [
  /^get [a-z0-9_]+$/,
  /^(diff|dump)( (all|master|hardware|profile|rates|defaults|bare))+$/,
  /^(diff|dump)$/,
  /^(feature|beeper|mixer|timer|dma) list$/,
  /^resource show( all)?$/,
  /^(timer|dma) show$/,
];

/** True only for command lines known to change nothing on the board. */
export function isReadOnlyCommand(command: string): boolean {
  if (lineProblem(command)) return false;
  const line = command.trim().toLowerCase().replace(/ +/g, " ");
  return NO_ARGUMENT_READS.has(line) || READS_WITH_ARGUMENTS.some((pattern) => pattern.test(line));
}

export const READ_ONLY_HELP =
  "get <name>, status, version, tasks, diff [all], dump [all], feature, serial, aux, map, mixer, " +
  "resource show, timer show, dma show, vtx, beeper, led, profile, rateprofile";

// ------------------------------------------------------------------ writing

/** Setup commands a change set may contain. They cannot disable the aircraft's basics. */
export const MODERATE_COMMANDS = new Set(["beeper", "led", "color", "mode_color", "vtx", "vtxtable"]);

/** Commands that remap hardware, arming, failsafe or controls. Always confirmed by a person. */
export const DANGEROUS_COMMANDS = new Set([
  "resource", "timer", "dma", "mixer", "mmix", "smix", "servo", "map", "serial",
  "aux", "adjrange", "rxrange", "rxfail", "board_name", "manufacturer_id",
]);

/** Heads that appear in a `diff all` and are replayed when a backup is restored. */
const RESTORE_COMMANDS = new Set([
  ...MODERATE_COMMANDS, ...DANGEROUS_COMMANDS,
  "set", "feature", "beacon", "profile", "rateprofile", "battery_profile", "waypoint",
]);

/** Part of a `diff all`, but handled by the restore itself or describing the board's identity. */
const RESTORE_SKIPPED = new Set(["batch", "defaults", "save", "mcu_id", "signature"]);

/**
 * The commands that replay a backup, without `defaults` and `save`, which the
 * caller sends itself. Throws when the text holds anything a real `diff all`
 * would not, since backups live in browser storage.
 */
export function restoreLines(text: string): string[] {
  return splitBackup(text).lines;
}

/**
 * Free-text names are the one place where a board may hold characters its own
 * CLI cannot take back. They are left out, and named so the user can be told,
 * rather than making the whole backup useless.
 */
const NAME_LINE = /^set [a-z0-9_]*name\s*=/i;

export function splitBackup(text: string): { lines: string[]; skippedNames: string[] } {
  const lines: string[] = [];
  const skippedNames: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const head = line.split(/\s+/)[0].toLowerCase();
    if (RESTORE_SKIPPED.has(head)) continue;
    if (!RESTORE_COMMANDS.has(head)) {
      throw new Error(`The backup contains "${line.slice(0, 60)}", which is not a configuration line.`);
    }
    // Long lines are legitimate here (vtxtable), so only the character set is checked.
    if (!PLAIN_TEXT.test(line) || /[#?]/.test(line)) {
      if (NAME_LINE.test(line)) {
        skippedNames.push(cleanText(line));
        continue;
      }
      throw new Error(`The backup line "${line.slice(0, 60)}" contains characters the CLI cannot take.`);
    }
    lines.push(line);
  }
  return { lines, skippedNames };
}

/** True when a `diff all` arrived whole. Betaflight ends it with `save`. */
export function isCompleteDiff(text: string): boolean {
  return /^#\s*Betaflight\s*\//im.test(text) && /(^|\n)save\s*$/.test(text.trim());
}

/** Makes text that came from a board, a log or a file safe to show and to quote. */
export function cleanText(text: string, max = 120): string {
  return text.replace(/[^\x20-\x7e\u00a0-\uffff]+/g, " ").trim().slice(0, max);
}
