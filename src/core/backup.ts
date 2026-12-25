/**
 * Automatic configuration backups.
 *
 * Every write is preceded by a full `diff all` snapshot stored in localStorage,
 * so any change the copilot makes can be reverted by replaying the snapshot.
 */
import { storage } from "./storage";
import { parseConfig } from "./config";
import { restoreLines } from "./cliPolicy";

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
}

const KEY = "bf-copilot.backups";
const MAX_BACKUPS = 25;

export function loadBackups(): Backup[] {
  try {
    const raw = storage.get(KEY);
    return raw ? (JSON.parse(raw) as Backup[]) : [];
  } catch {
    return [];
  }
}

/** Stores the list, dropping the oldest entries when the browser is out of space. */
function persist(backups: Backup[]): boolean {
  let keep = backups.slice(0, MAX_BACKUPS);
  while (!storage.set(KEY, JSON.stringify(keep))) {
    if (keep.length <= 1) return false;
    keep = keep.slice(0, Math.ceil(keep.length / 2));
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
  const others = loadBackups();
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
    warnings.push("It was taken on a different firmware build. If the board rejects a line, nothing is saved.");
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
