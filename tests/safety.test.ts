import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SimulatedFlightController } from "../src/msp/simulator";
import { newChangeSet, renderDiff, resolveChange, toCliCommands, type ProposedChange } from "../src/core/changeset";
import { parseConfig } from "../src/core/config";
import { loadBackups, saveBackup } from "../src/core/backup";
import { isCompleteDiff, restoreLines } from "../src/core/cliPolicy";
import { checkAgainstBoard, currentValue, normalizeValue, parseSettingInfo, restoreMismatches } from "../src/core/verify";
import { storage } from "../src/core/storage";
import {
  approvePending, clearTranscript, connect, connectDemo, disconnect, link, pendingApproval, previewRestore, reboot,
  refreshConfig, rejectPending, restoreBackup, setMode, state, submitChangeSet,
} from "../src/core/store";

/**
 * A board on a USB port that stays the same object across reboots, the way
 * Chrome hands it out, with faults that can be switched on. It drives the whole
 * write path of the store, not only the serial link.
 */
class UsbBoard {
  readable!: ReadableStream<Uint8Array>;
  writable!: WritableStream<Uint8Array>;
  readonly lines: string[] = [];
  /** Called for each CLI line; "unplug" cuts the connection, "swallow" loses the line. */
  fault: (line: string) => "unplug" | "swallow" | undefined = () => undefined;
  /** False keeps the board from coming back after it restarts. */
  returns = true;
  private isOpen = false;
  private wasOpened = false;

  constructor(private board = new SimulatedFlightController()) {}

  getInfo(): SerialPortInfo {
    return { usbVendorId: 0x0483, usbProductId: 0x5740 };
  }

  async open(): Promise<void> {
    if (this.isOpen) throw new Error("The port is already open.");
    if (this.wasOpened && !this.returns) throw new Error("Failed to open serial port.");
    if (this.wasOpened) this.board = this.board.reboot();
    this.isOpen = true;
    this.wasOpened = true;
    let stop!: (error: Error) => void;
    const lost = new Promise<never>((_, reject) => { stop = reject; });
    lost.catch(() => {});
    const source = this.board.readable.getReader();
    this.readable = new ReadableStream({
      pull: async (controller) => {
        try {
          const { value, done } = await Promise.race([source.read(), lost]);
          if (done) controller.close();
          else controller.enqueue(value);
        } catch (error) {
          controller.error(error);
        }
      },
    });
    const sink = this.board.writable.getWriter();
    this.writable = new WritableStream({
      write: async (chunk) => {
        const line = new TextDecoder().decode(chunk);
        if (!line.endsWith("\r\n")) return sink.write(chunk);
        const command = line.trim();
        this.lines.push(command);
        const fault = this.fault(command);
        if (fault === "unplug") return stop(new Error("The device has been lost."));
        if (fault !== "swallow") await sink.write(chunk);
      },
    });
  }

  async close(): Promise<void> {
    this.isOpen = false;
  }

  /** Lines sent since the last call that change the board. */
  writes(): string[] {
    return this.lines.splice(0).filter((line) => !/^(get|dump|diff|status|exit)\b/.test(line));
  }
}

let board: UsbBoard;
const ports: UsbBoard[] = [];

const propose = (...inputs: { key: string; value: string; kind?: ProposedChange["kind"] }[]) =>
  newChangeSet("test", "", inputs.map((input) => resolveChange(state.config!, { kind: "set", ...input })));

async function approved(changeSet = propose({ key: "p_pitch", value: "52" })): Promise<string> {
  const outcome = submitChangeSet(changeSet);
  await Promise.race([outcome, until(() => pendingApproval.value !== null)]);
  await approvePending();
  return outcome;
}

async function until(check: () => boolean): Promise<void> {
  while (!check()) await new Promise((resolve) => setTimeout(resolve, 10));
}

const card = () => state.transcript.filter((entry) => entry.kind === "changeset").at(-1)! as any;
const pitch = async () => parseConfig((await refreshConfig()).raw).profiles.get(0)!.get("p_pitch");

beforeEach(async () => {
  Object.assign(reboot, { waitMs: 20, retryMs: 20, attempts: 3 });
  storage.remove("bf-copilot.backups");
  setMode("manual");
  clearTranscript();
  board = new UsbBoard();
  ports.splice(0, ports.length, board);
  Object.defineProperty(navigator, "serial", {
    configurable: true,
    value: { requestPort: async () => ports[0], getPorts: async () => ports },
  });
  await connect();
  board.writes();
});

afterEach(async () => {
  board.fault = () => undefined;
  rejectPending();
  await disconnect();
  delete (navigator as any).serial;
});

describe("applying a change", () => {
  it("writes nothing before the user approves", async () => {
    const outcome = submitChangeSet(propose({ key: "p_pitch", value: "52" }));
    await until(() => pendingApproval.value !== null);
    expect(board.writes()).toEqual([]);
    rejectPending();
    expect(await outcome).toMatch(/^Rejected/);
    expect(board.writes()).toEqual([]);
  });

  it("sends exactly the lines the card shows, then reconnects and reads them back", async () => {
    const outcome = await approved();
    expect(outcome).toMatch(/^Applied\./);
    expect(board.writes()).toEqual(toCliCommands(card().changeSet));
    expect(card()).toMatchObject({ status: "applied" });
    expect(state.connected).toBe(true);
    expect(await pitch()).toBe("52");
  });

  it("keeps a backup of the state before the write", async () => {
    await approved();
    const [backup] = loadBackups();
    expect(isCompleteDiff(backup.text)).toBe(true);
    expect(parseConfig(backup.text).profiles.get(0)!.get("p_pitch")).toBe("47");
  });

  it("writes nothing when no backup can be stored", async () => {
    const full = vi.spyOn(storage, "set").mockReturnValue(false);
    expect(await approved()).toMatch(/backup could not be stored/);
    full.mockRestore();
    expect(board.writes()).toEqual([]);
  });
});

describe("a proposal the board would not take", () => {
  it.each([
    ["a setting this firmware does not have", { key: "not_a_setting", value: "1" }, /does not exist/],
    ["a number out of range", { key: "p_pitch", value: "900" }, /0 to 250/],
    ["a word where atoi would store 0", { key: "p_pitch", value: "high" }, /whole number/],
    ["a word that is not on the list", { key: "failsafe_procedure", value: "LAND" }, /takes AUTO-LAND/],
    ["an unknown feature", { key: "warp", value: "on", kind: "feature" as const }, /does not exist/],
    ["a second command", { key: "p_pitch", value: "52\nmotor 1 1500" }, /line break/],
  ])("refuses %s without asking", async (_name, input, reason) => {
    expect(await submitChangeSet(propose(input))).toMatch(reason);
    expect(pendingApproval.value).toBeNull();
    expect(card().status).toBe("refused");
    expect(board.writes()).toEqual([]);
  });

  it("refuses the same setting twice", async () => {
    const twice = propose({ key: "p_pitch", value: "50" }, { key: "p_pitch", value: "60" });
    expect(await submitChangeSet(twice)).toMatch(/more than once/);
  });

  it("shows the real current value of a setting at its default", async () => {
    submitChangeSet(propose({ key: "motor_output_limit", value: "80" }));
    await until(() => pendingApproval.value !== null);
    expect(card().changeSet.changes[0]).toMatchObject({
      oldValue: "100", scope: { kind: "profile", index: 0 }, risk: "dangerous",
    });
  });
});

describe("full auto", () => {
  it("still asks before touching failsafe", async () => {
    setMode("auto");
    submitChangeSet(propose({ key: "failsafe_procedure", value: "AUTO-LAND" }));
    await until(() => pendingApproval.value !== null);
    expect(board.writes()).toEqual([]);
  });
});

describe("a write that goes wrong", () => {
  it("drops the accepted half of a rejected batch, so a later save cannot keep it", async () => {
    let failing = true;
    // The board loses one line and answers the next command instead.
    board.fault = (line) => {
      if (failing && line === "set p_pitch = 52") {
        failing = false;
        return "unplug";
      }
      return undefined;
    };
    const outcome = await approved(propose({ key: "d_pitch", value: "44" }, { key: "p_pitch", value: "52" }));
    expect(outcome).toMatch(/^Failed.*connection was lost before saving/s);
    expect(card().status).toBe("failed");
    expect(board.writes()).not.toContain("save");
    expect(state.connected).toBe(false);

    await connect();
    expect(await pitch()).toBe("47");
    expect(state.config!.profiles.get(0)!.get("d_pitch")).toBe("40");
  });

  it("never reports success when the link dies during save", async () => {
    board.returns = false;
    board.fault = (line) => (line === "save" ? "unplug" : undefined);
    expect(await approved()).toMatch(/^NOT CONFIRMED/);
    expect(card().status).toBe("unverified");
  });

  it("notices when save was lost and the old values are still there", async () => {
    board.fault = (line) => (line === "save" ? "unplug" : undefined);
    expect(await approved()).toMatch(/^NOT CONFIRMED.*p_pitch is 47, not 52/s);
  });

  it("does not write a diff that no longer matches the board", async () => {
    const outcome = submitChangeSet(propose({ key: "p_pitch", value: "52" }));
    await until(() => pendingApproval.value !== null);
    await link.cli("set p_pitch = 49");
    board.writes();
    await approvePending();
    expect(await outcome).toMatch(/no longer matches/);
    expect(board.writes()).toEqual([]);
  });

  it("does not take a different board for the one that restarted", async () => {
    const other = new UsbBoard();
    board.returns = false;
    const identity = SimulatedFlightController.prototype as any;
    const answer = identity.answerMsp;
    ports.push(other);
    identity.answerMsp = function (code: number) {
      if (code === 160 && this === (other as any).board) return this.reply(code, new Uint8Array(12).fill(7));
      return answer.call(this, code);
    };
    try {
      expect(await approved()).toMatch(/^NOT CONFIRMED/);
    } finally {
      identity.answerMsp = answer;
    }
    expect(other.lines).toEqual([]);
  });

  it("withdraws a waiting proposal when the board is unplugged", async () => {
    const outcome = submitChangeSet(propose({ key: "p_pitch", value: "52" }));
    await until(() => pendingApproval.value !== null);
    board.fault = () => "unplug";
    await refreshConfig().catch(() => {});
    expect(await outcome).toMatch(/^Rejected.*disconnected/s);
    expect(pendingApproval.value).toBeNull();
  });

  it("runs one board job at a time", async () => {
    const first = refreshConfig();
    await expect(refreshConfig()).rejects.toThrow(/busy/);
    await first;
  });
});

describe("command lines", () => {
  const mixer = (value: string) => propose({ kind: "command", key: "mixer", value });

  it("are read back like settings", async () => {
    expect(await approved(mixer("QUADP"))).toMatch(/^Applied\./);
    expect(state.config!.mixer).toBe("QUADP");
  });

  it("are not saved when the board took them as something else", async () => {
    // The firmware matches by prefix: QUAD selects QUADP, without an error.
    const outcome = await approved(mixer("QUAD"));
    expect(outcome).toMatch(/^Failed\..*mixer is QUADP, not QUAD\b/s);
    expect(board.writes()).not.toContain("save");
    expect(state.config!.mixer).toBe("QUADX");
  });

  it.each([["mmix", "reset"], ["smix", "reset"], ["mmix", "load QUADX"], ["rxrange", "reset"], ["beeper", "-ALL"]])(
    "that change a whole table are refused: %s %s",
    (key, value) => {
      expect(resolveChange(state.config!, { kind: "command", key, value }).risk).toBe("blocked");
    },
  );

  it("for ports are refused on firmware that no longer has them", () => {
    const dump = parseConfig("set rx_uart = UART1");
    const change = resolveChange(dump, { kind: "command", key: "serial", value: "0 64 115200 57600 0 115200" });
    expect(checkAgainstBoard(newChangeSet("", "", [change]), dump, new Map()).problems.join()).toMatch(/_uart/);
  });

  it("show the entry they replace", () => {
    const dump = parseConfig("vtxtable band 1 ONE A FACTORY 5865\nvtxtable band 3 THREE E FACTORY 5705\nbeeper -RX_LOST");
    const before = (key: string, value: string) =>
      currentValue(dump, resolveChange(dump, { kind: "command", key, value }));
    expect(before("vtxtable", "band 3 NEW E FACTORY 5700")).toMatch(/^band 3 THREE/);
    expect(before("beeper", "RX_LOST")).toBe("-RX_LOST");
  });
});

describe("while the board restarts", () => {
  it("does not let the demo or a second connection take its place", async () => {
    Object.assign(reboot, { waitMs: 150 });
    const outcome = approved();
    await until(() => Boolean(state.boardBusy) && !state.connected && board.lines.includes("save"));
    await Promise.all([connectDemo(), connect()]);
    expect(state.demo).toBe(false);
    expect(await outcome).toMatch(/^Applied\./);
    expect(state.demo).toBe(false);
  });
});

describe("large steps", () => {
  it.each([["d_roll", "0"], ["d_roll", "90"], ["p_pitch", "10"], ["rates_type", "QUICK"]])("always ask: %s = %s", async (key, value) => {
    setMode("auto");
    const outcome = submitChangeSet(propose({ key, value }));
    await Promise.race([outcome, until(() => pendingApproval.value !== null)]);
    expect(pendingApproval.value).not.toBeNull();
    expect(board.writes()).toEqual([]);
    rejectPending();
    await outcome;
  });
});

describe("small automatic steps", () => {
  it("ask once they add up to a large one", async () => {
    setMode("autoTune");
    expect(await submitChangeSet(propose({ key: "d_pitch", value: "60" }))).toMatch(/^Applied/); // From 40.
    const outcome = submitChangeSet(propose({ key: "d_pitch", value: "90" }));
    await Promise.race([outcome, until(() => pendingApproval.value !== null)]);
    expect(pendingApproval.value).not.toBeNull();
    // What the user approves becomes the new starting point.
    await approvePending();
    expect(await outcome).toMatch(/^Applied/);
    expect(await submitChangeSet(propose({ key: "d_pitch", value: "100" }))).toMatch(/^Applied/);
  }, 20000);
});

describe("rates", () => {
  it("are shown in deg/s, since ACTUAL rates are stored in tens", async () => {
    const outcome = submitChangeSet(propose({ key: "rates_type", value: "ACTUAL" }, { key: "roll_srate", value: "70" }));
    await Promise.race([outcome, until(() => pendingApproval.value !== null)]);
    expect(renderDiff(card().changeSet).map((line) => line.text).join()).toMatch(/70 \(700 deg\/s at full stick\)/);
    rejectPending();
    await outcome;
  });
});

describe("restoring a backup", { timeout: 30000 }, () => {
  it("brings the previous configuration back, after backing up the current one", async () => {
    await approved(propose({ key: "p_pitch", value: "52" }, { key: "throttle_boost", value: "8" }));
    const [before] = loadBackups();
    await restoreBackup(before);
    expect(state.transcript.at(-1)).toMatchObject({ kind: "system", level: "info" });
    expect(await pitch()).toBe("47");
    // Left out of the backup because it held its default.
    expect(state.config!.profiles.get(0)!.has("throttle_boost")).toBe(false);
    expect(loadBackups()[0].label).toMatch(/before restoring/);
  });

  it("refuses a backup from another board model, from the demo, or cut short", async () => {
    await approved();
    const [good] = loadBackups();
    expect(previewRestore(good)).toEqual({ warnings: [] });
    expect(previewRestore({ ...good, text: good.text.replace("board_name SPEEDY", "board_name MATEK") })).toHaveProperty("refuse");
    expect(previewRestore({ ...good, demo: true })).toHaveProperty("refuse");
    const cut = { ...good, text: good.text.slice(0, 400) };
    expect(previewRestore(cut)).toHaveProperty("refuse");
    board.writes();
    await restoreBackup(cut);
    expect(board.writes()).toEqual([]);
  });

  it("warns about a backup from another board of the same model", async () => {
    await approved();
    const preview = previewRestore({ ...loadBackups()[0], uid: "someone else's" });
    expect(preview).toMatchObject({ warnings: [expect.stringMatching(/not taken from this very board/)] });
  });

  it("saves nothing when the board rejects a line", async () => {
    await approved();
    const [good] = loadBackups();
    board.writes();
    await restoreBackup({ ...good, text: good.text.replace("set p_roll = 45", "set p_roll = 999") });
    expect(state.transcript.at(-1)).toMatchObject({ level: "error" });
    expect(board.writes()).not.toContain("save");
    expect(await pitch()).toBe("52");
  });

  it("compares every line, not only settings", async () => {
    await approved();
    const [good] = loadBackups();
    board.writes();
    // The simulated board, like the real one, takes QUAD as QUADP without an error.
    await restoreBackup({ ...good, text: good.text.replace("mixer QUADX", "mixer QUAD") });
    expect(state.transcript.at(-1)).toMatchObject({ level: "error", text: expect.stringMatching(/mixer QUAD/) });
    expect(board.writes()).not.toContain("save");
  });

  it("finds missing, extra and misplaced lines", () => {
    const diff = "profile 0\nset p_pitch = 50\nprofile 1\nset p_pitch = 60\nprofile 0\naux 0 0 0 1700 2100 0 0";
    expect(restoreMismatches(diff, diff)).toEqual([]);
    expect(restoreMismatches(diff, diff.replace("1700 2100", "900 900"))).toHaveLength(2);
    expect(restoreMismatches(diff, `${diff}\nset small_angle = 180`)).toHaveLength(1);
    expect(restoreMismatches(diff, diff.replace(/profile 0\naux/, "profile 1\naux"))).toHaveLength(2);
    expect(restoreMismatches(diff, diff.replace("= 50", "= 60").replace("= 60\nprofile 0", "= 50\nprofile 0"))).toHaveLength(4);
  });

  it("leaves out a name the CLI cannot take back, and says so", async () => {
    await approved();
    const [good] = loadBackups();
    const named = { ...good, text: good.text.replace("# master", "# master\r\nset pilot_name = Quad #2") };
    expect(previewRestore(named)).toMatchObject({ warnings: [expect.stringMatching(/left out: set pilot_name/)] });
    expect(restoreLines(named.text).join()).not.toContain("pilot_name");
    expect(() => restoreLines("set serialrx_provider = SBUS # x")).toThrow(/cannot take/);
  });

  it("does not run a command planted in a stored backup", () => {
    expect(() => restoreLines("set p_pitch = 47\nmotor 1 1500\nsave")).toThrow(/not a configuration line/);
  });
});

describe("arming", () => {
  it("stays out of an armed board", async () => {
    await disconnect();
    const armed = SimulatedFlightController.prototype as any;
    const answer = armed.answerMsp;
    armed.answerMsp = function (code: number) {
      if (code !== 101) return answer.call(this, code);
      const payload = new Uint8Array(11);
      payload[6] = 1;
      return this.reply(code, payload);
    };
    try {
      await connect();
      expect(state.transcript.at(-1)).toMatchObject({ level: "error", text: expect.stringMatching(/armed/) });
      expect(link.mode).toBe("msp");
    } finally {
      armed.answerMsp = answer;
    }
  });

  it("does not write when the board does not confirm that arming is blocked", async () => {
    const simulator = SimulatedFlightController.prototype as any;
    const run = simulator.runCli;
    simulator.runCli = function (line: string) {
      return line === "status" ? "Arming disable flags: RXLOSS\r\n" : run.call(this, line);
    };
    try {
      expect(await approved()).toMatch(/does not confirm that arming is blocked/);
    } finally {
      simulator.runCli = run;
    }
    expect(board.writes()).toEqual([]);
  });
});

describe("reading `get` output", () => {
  // Formats from cliGet and cliPrintVarRange in Betaflight's cli.c.
  const output = [
    "d_max_pitch = 55", "profile 1", "Allowed range: 0 - 250", "Default value: 46", "",
    "simplified_d_max_pitch = 1", "Allowed range: 0 - 9",
  ].join("\r\n");

  it("uses only the exact setting", () => {
    expect(parseSettingInfo(output, "d_max_pitch")).toEqual({ section: "profile", range: { min: 0, max: 250 } });
    expect(parseSettingInfo(output, "max_pitch")).toBeNull();
  });

  it("checks lists, arrays and text", () => {
    const array = parseSettingInfo("acc_calibration = 0,0,0,0\nArray length: 4", "acc_calibration")!;
    expect(normalizeValue(array, "1, 2,-3,4")).toEqual({ value: "1,2,-3,4" });
    expect(normalizeValue(array, "1,2")).toHaveProperty("error");
    const choice = parseSettingInfo("dshot_bidir = OFF\nAllowed values: OFF, ON", "dshot_bidir")!;
    expect(normalizeValue(choice, "on")).toEqual({ value: "ON" });
    expect(normalizeValue({ section: "master" }, "1")).toHaveProperty("error");
  });
});

describe("backups", () => {
  it("keeps a board's first one through many automatic changes", () => {
    const base = { craftName: "", firmware: "", uid: "u" };
    saveBackup({ ...base, label: "first", text: "a" });
    saveBackup({ ...base, label: "approved", text: "b" });
    for (let i = 0; i < 40; i++) saveBackup({ ...base, label: `auto ${i}`, text: `t${i}`, automatic: true });
    const labels = loadBackups().map((backup) => backup.label);
    expect(labels).toHaveLength(25);
    expect(labels[0]).toBe("auto 39");
    expect(labels.slice(-2)).toEqual(["approved", "first"]);
  });

  it("keeps the ones taken before writes when the model saves many", () => {
    const base = { craftName: "", firmware: "", uid: "u" };
    saveBackup({ ...base, label: "before a write", text: "good" });
    for (let i = 0; i < 40; i++) saveBackup({ ...base, label: `model ${i}`, text: `t${i}`, byAssistant: true });
    saveBackup({ ...base, label: "again", text: "t39", byAssistant: true });
    expect(loadBackups().map((backup) => backup.label)).toEqual(["model 39", "model 38", "model 37", "before a write"]);
  });

  it("drops the oldest ones when the browser runs out of space", () => {
    const set = storage.set;
    const text = "x".repeat(1000);
    for (let i = 0; i < 6; i++) saveBackup({ label: `${i}`, craftName: "", firmware: "", text });
    const full = vi.spyOn(storage, "set").mockImplementation(
      (key, value) => value.length <= 4000 && set(key, value),
    );
    saveBackup({ label: "newest", craftName: "", firmware: "", text });
    full.mockRestore();
    expect(loadBackups()[0].label).toBe("newest");
    expect(loadBackups().length).toBeLessThan(6);
  });
});
