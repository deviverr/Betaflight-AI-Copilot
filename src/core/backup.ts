/**
 * Automatic configuration backups.
 *
 * Every write is preceded by a full `diff all` snapshot stored in localStorage,
 * so any change the copilot makes can be reverted by replaying the snapshot.
 */
import { storage } from "./storage";
import { parseConfig } from "./config";
import { cleanText, restoreLines, splitBackup } from "./cliPolicy";

export interface Backup {
  id: string;
  createdAt: number;
  label: string;
  craftName: string;
  firmware: string;
  /** Raw `diff all` text. */
  text: string;
  /** Unique id of the board it came from; absent in backups from version 1.0. */
  uid?: string;
  /** Taken from the built-in simulator, not from an aircraft. */
  demo?: boolean;
  /** Asked for by the model, not taken before a write. Only a few of these are kept. */
  byAssistant?: boolean;
  /** Taken before a change that applied without a question. */
  automatic?: boolean;
}

const KEY = "bf-copilot.backups";
const MAX_BACKUPS = 25;
const MAX_BY_ASSISTANT = 3;

export function loadBackups(): Backup[] {
  try {
    const raw = storage.get(KEY);
    return raw ? (JSON.parse(raw) as Backup[]) : [];
  } catch {
    return [];
  }
}

/**
 * Removes the least useful backup: never the newest, and only as a last resort
 * the first one of a board, which is how it was before this app touched it.
 * Those before automatic changes go before those the user approved.
 */
function dropOne(backups: Backup[]): Backup[] {
  const first = new Map(backups.map((backup) => [backup.uid ?? "", backup.id])); // The list is newest first.
  const spare = backups.slice(1).filter((backup) => first.get(backup.uid ?? "") !== backup.id);
  const drop = spare.filter((backup) => backup.automatic).at(-1) ?? spare.at(-1) ?? backups.at(-1);
  return backups.filter((backup) => backup !== drop);
}

/** Stores the list, dropping entries when there are too many or the browser is out of space. */
function persist(backups: Backup[]): boolean {
  let keep = backups;
  while (keep.length > MAX_BACKUPS) keep = dropOne(keep);
  while (!storage.set(KEY, JSON.stringify(keep))) {
    if (keep.length <= 1) return false;
    keep = dropOne(keep);
  }
  return true;
}

/** Throws when the backup cannot be kept: a write must not go ahead without one. */
export function saveBackup(input: Omit<Backup, "id" | "createdAt">): Backup {
  const backup: Backup = {
    ...input,
    id: `bk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
    createdAt: Date.now(),
  };
  let others = loadBackups();
  if (input.byAssistant) {
    const same = others.find((other) => other.text === input.text && other.uid === input.uid);
    if (same) return same;
    // A model that keeps saving must not push out the backups taken before writes.
    const own = others.filter((other) => other.byAssistant).slice(0, MAX_BY_ASSISTANT - 1);
    others = others.filter((other) => !other.byAssistant || own.includes(other));
  }
  if (!persist([backup, ...others])) {
    persist(others);
    throw new Error(
      "The backup could not be stored: this browser blocks site data or is out of space. " +
        "Nothing was written to the board.",
    );
  }
  return backup;
}

export function deleteBackup(id: string): void {
  persist(loadBackups().filter((backup) => backup.id !== id));
}

/**
 * Turns a backup into the CLI commands that restore it. `defaults nosave`
 * first, so settings the backup does not mention return to stock rather than
 * keeping whatever the board drifted to.
 */
export function restoreCommands(backup: Backup): string[] {
  return ["defaults nosave", ...restoreLines(backup.text), "save"];
}

export interface RestoreTarget {
  boardName: string;
  uid: string;
  firmware: string;
  demo: boolean;
}

/**
 * Whether a backup belongs on the connected board. Pin mapping and motor order
 * differ between board models, so a foreign backup is refused, not just flagged.
 */
export function checkRestoreTarget(
  backup: Backup,
  target: RestoreTarget,
): { refuse: string } | { warnings: string[] } {
  if (Boolean(backup.demo) !== target.demo) {
    return {
      refuse: backup.demo
        ? "This backup came from the demo, not from an aircraft."
        : "This backup came from a real aircraft; the demo cannot take it.",
    };
  }
  const from = parseConfig(backup.text).boardName;
  if (!from || !target.boardName) return { refuse: "The board model of this backup cannot be determined." };
  if (from !== target.boardName) {
    return { refuse: `This backup is for ${from}, but the connected board is ${target.boardName}.` };
  }
  const warnings: string[] = [];
  if (!backup.uid || backup.uid !== target.uid) {
    warnings.push("It was not taken from this very board. Motor direction, receiver and tune may not match.");
  }
  if (backup.firmware !== target.firmware) {
    warnings.push(
      "It was taken on a different firmware build. If the board does not end up exactly as in the backup, nothing is saved.",
    );
  }
  for (const line of splitBackup(backup.text).skippedNames) {
    warnings.push(`The CLI cannot take this line back, so it is left out: ${cleanText(line, 60)}`);
  }
  return { warnings };
}

export function downloadBackup(backup: Backup): void {
  const blob = new Blob([backup.text], { type: "text/plain" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${backup.craftName || "betaflight"}-${new Date(backup.createdAt)
    .toISOString()
    .replace(/[:.]/g, "-")}.txt`;
  link.click();
  URL.revokeObjectURL(url);
}
