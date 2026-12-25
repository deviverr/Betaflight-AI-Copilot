/**
 * Flight controller link: MSP request/response on top of the serial transport,
 * plus the CLI channel that carries `diff all` and `set` commands.
 */
import { SerialTransport, DEFAULT_BAUD } from "./serial";
import { MspParser, encode, PayloadReader, type MspFrame } from "./codec";
import { MSP, CLI_ENTER_BYTE } from "./constants";
import { isArmed } from "../core/permissions";

export type LinkMode = "closed" | "msp" | "cli";

export interface FcIdentity {
  apiVersion: string;
  variant: string;
  firmwareVersion: string;
  boardIdentifier: string;
  targetName: string;
  craftName: string;
  uid: string;
}

interface PendingRequest {
  code: number;
  resolve: (frame: MspFrame) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const MSP_TIMEOUT_MS = 2000;
const CLI_IDLE_MS = 150;
/** Configuration commands answer in a line or two, and a restore sends hundreds. */
const CLI_SHORT_IDLE_MS = 30;
const CLI_TIMEOUT_MS = 20000;
/** How long a rebooting board may stay silent before the command counts as over. */
const REBOOT_IDLE_MS = 1200;
const REBOOT_TIMEOUT_MS = 6000;

interface CliRequest {
  /** `prompt` and `short` wait for "# "; `reboot` is for save and exit, which never print it. */
  expect: "prompt" | "short" | "reboot";
  buffer: string;
  resolve: (text: string) => void;
  reject: (error: Error) => void;
  idle: ReturnType<typeof setTimeout> | null;
  timeout: ReturnType<typeof setTimeout>;
}

export class FcLink {
  private transport = new SerialTransport();
  private parser = new MspParser();
  private pending: PendingRequest[] = [];
  private cliRequest: CliRequest | null = null;
  private decoder = new TextDecoder();

  mode: LinkMode = "closed";
  identity: FcIdentity | null = null;

  /** Raw traffic log, capped, for the debug panel and for AI error context. */
  readonly log: string[] = [];
  onLog: (line: string) => void = () => {};
  onModeChange: (mode: LinkMode) => void = () => {};
  onDisconnect: (reason?: string) => void = () => {};
  /** Fires for each chunk of CLI output while a command is still streaming. */
  onCliStream: (chunk: string) => void = () => {};

  constructor() {
    this.transport.onData = (chunk) => this.handleData(chunk);
    this.transport.onClose = (reason) => {
      // After save and exit the board restarts, so losing it then is no news.
      const expected = this.cliRequest?.expect === "reboot";
      this.setMode("closed");
      this.identity = null;
      this.failAllPending(new Error(reason ?? "Disconnected"));
      if (!expected) this.onDisconnect(reason);
    };
  }

  get isConnected(): boolean {
    return this.mode !== "closed";
  }

  private setMode(mode: LinkMode): void {
    if (this.mode === mode) return;
    this.mode = mode;
    this.onModeChange(mode);
  }

  private pushLog(line: string): void {
    this.log.push(line);
    if (this.log.length > 500) this.log.shift();
    this.onLog(line);
  }

  // ---------------------------------------------------------------- connect

  async connect(baudRate = DEFAULT_BAUD, port?: SerialPort): Promise<FcIdentity> {
    const chosen = port ?? (await this.transport.requestPort());
    await this.transport.open(chosen, { baudRate });
    this.parser.reset();
    this.decoder = new TextDecoder();
    this.setMode("msp");
    this.pushLog(`Serial port open at ${baudRate} baud`);
    try {
      this.identity = await this.readIdentity();
    } catch (error) {
      // Release the port, or every later attempt fails with "already open".
      await this.transport.close();
      this.setMode("closed");
      throw new Error(
        "The device did not answer as a Betaflight flight controller. If the board is one, it may " +
          "still be in CLI mode: unplug it from USB and battery, plug it back in and connect again. " +
          `(${error instanceof Error ? error.message : String(error)})`,
      );
    }
    this.pushLog(
      `Connected: ${this.identity.variant} ${this.identity.firmwareVersion} on ${this.identity.targetName}`,
    );
    return this.identity;
  }

  async disconnect(): Promise<void> {
    if (this.mode === "cli") await this.exitCli().catch(() => {});
    await this.transport.close();
    this.failAllPending(new Error("Disconnected"));
    this.setMode("closed");
    this.identity = null;
  }

  /** USB ids of the connected port, or null when they are unknown. */
  get portInfo(): SerialPortInfo | null {
    return this.transport.portInfo;
  }

  // -------------------------------------------------------------- incoming

  private handleData(chunk: Uint8Array): void {
    if (this.mode === "cli") {
      this.appendCli(this.decoder.decode(chunk, { stream: true }));
      return;
    }
    const { frames, text } = this.parser.push(chunk);
    for (const frame of frames) this.resolveFrame(frame);
    if (text.length) {
      const decoded = this.decoder.decode(text, { stream: true }).trim();
      if (decoded) this.pushLog(decoded);
    }
  }

  private resolveFrame(frame: MspFrame): void {
    const index = this.pending.findIndex((p) => p.code === frame.code);
    if (index === -1) return;
    const [request] = this.pending.splice(index, 1);
    clearTimeout(request.timer);
    if (frame.direction === "!") {
      request.reject(new Error(`Flight controller rejected MSP command ${frame.code}`));
    } else {
      request.resolve(frame);
    }
  }

  private failAllPending(error: Error): void {
    for (const request of this.pending) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.pending = [];
    const request = this.takeCliRequest();
    if (!request) return;
    // Losing the link is how a reboot looks from here. For any other command it
    // means the answer never arrived, and half an answer must not pass for one.
    if (request.expect === "reboot") request.resolve(request.buffer);
    else request.reject(new Error(`Connection lost: ${error.message}`));
  }

  // ------------------------------------------------------------------- MSP

  async request(code: number, payload = new Uint8Array(0)): Promise<PayloadReader> {
    if (this.mode !== "msp") {
      throw new Error(`Cannot send MSP while the link is in ${this.mode} mode`);
    }
    const frame = await new Promise<MspFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending = this.pending.filter((p) => p.timer !== timer);
        reject(new Error(`MSP command ${code} timed out after ${MSP_TIMEOUT_MS}ms`));
      }, MSP_TIMEOUT_MS);
      this.pending.push({ code, resolve, reject, timer });
      this.transport.write(encode(code, payload)).catch(reject);
    });
    return new PayloadReader(frame.payload);
  }

  private async readIdentity(): Promise<FcIdentity> {
    const api = await this.request(MSP.API_VERSION);
    api.u8(); // protocol version, not surfaced
    const apiVersion = `${api.u8()}.${api.u8()}`;

    const variant = (await this.request(MSP.FC_VARIANT)).ascii(4);

    const version = await this.request(MSP.FC_VERSION);
    const firmwareVersion = `${version.u8()}.${version.u8()}.${version.u8()}`;

    const board = await this.request(MSP.BOARD_INFO);
    const boardIdentifier = board.ascii(4);
    board.u16(); // hardware revision
    board.u8(); // board type
    board.u8(); // target capabilities
    const targetName = board.ascii(board.u8());

    let craftName = "";
    try {
      craftName = (await this.request(MSP.NAME)).ascii();
    } catch {
      // MSP_NAME is absent on some older targets; a blank craft name is fine.
    }

    let uid = "";
    try {
      const uidReader = await this.request(MSP.UID);
      uid = [uidReader.u32(), uidReader.u32(), uidReader.u32()]
        .map((part) => part.toString(16).padStart(8, "0"))
        .join("");
    } catch {
      // Same: UID is optional.
    }

    return { apiVersion, variant, firmwareVersion, boardIdentifier, targetName, craftName, uid };
  }

  /** Live values the AI can use as evidence: voltage, current, RSSI, arming flags. */
  async readTelemetry(): Promise<Record<string, number>> {
    const analog = await this.request(MSP.ANALOG);
    const legacyVoltage = analog.u8();
    const mahDrawn = analog.u16();
    const rssi = analog.u16();
    const amperage = analog.i16() / 100;
    const voltage = analog.remaining >= 2 ? analog.u16() / 100 : legacyVoltage / 10;

    const status = await this.request(MSP.STATUS);
    const cycleTime = status.u16();
    const i2cErrors = status.u16();
    status.u16(); // sensor bitmask
    const flightModeFlags = status.u32();

    return { voltage, amperage, mahDrawn, rssi, cycleTime, i2cErrors, flightModeFlags };
  }

  /** Whether the motors are armed. ARM is always the first flight mode bit. */
  async isArmed(): Promise<boolean> {
    const status = await this.request(MSP.STATUS);
    status.u16(); // cycle time
    status.u16(); // i2c errors
    status.u16(); // sensor bitmask
    return isArmed(status.u32());
  }

  async reboot(): Promise<void> {
    // The FC resets before it can reply, so a timeout here is the success case.
    await this.request(MSP.REBOOT).catch(() => undefined);
  }

  // ------------------------------------------------------------------- CLI

  /**
   * Switches the port into CLI mode. Betaflight enters CLI when it receives a
   * bare '#' on a port that is running MSP.
   */
  async enterCli(): Promise<string> {
    if (this.mode === "cli") return "";
    if (this.mode !== "msp") throw new Error("Connect before entering CLI mode");
    this.setMode("cli");
    try {
      const banner = await this.sendCliRaw(new Uint8Array([CLI_ENTER_BYTE]));
      this.pushLog("Entered CLI mode");
      return banner;
    } catch (error) {
      // An armed board ignores the request. Drop the link rather than guess
      // which protocol the port is speaking now.
      await this.transport.close();
      this.setMode("closed");
      this.identity = null;
      throw new Error(
        "The flight controller did not open its CLI, which it refuses to do while armed. " +
          `Disarm, reconnect and try again. (${error instanceof Error ? error.message : String(error)})`,
      );
    }
  }

  /**
   * Leaves CLI mode. `exit` discards unsaved CLI changes and reboots the FC, so
   * the link is closed here and the caller reconnects.
   */
  async exitCli(): Promise<void> {
    if (this.mode !== "cli") return;
    await this.sendCliRaw(new TextEncoder().encode("exit\r\n"), "reboot").catch(() => "");
    this.pushLog("Left CLI mode (flight controller is rebooting)");
    await this.transport.close();
    this.setMode("closed");
    this.identity = null;
  }

  /**
   * `save` writes the CLI changes to EEPROM and reboots the flight controller.
   * Closes the link; whether the values stuck is for the caller to read back.
   */
  async saveAndReboot(): Promise<void> {
    if (this.mode !== "cli") throw new Error("save is only valid in CLI mode");
    const output = await this.sendCliRaw(new TextEncoder().encode("save\r\n"), "reboot");
    if (CLI_ERROR.test(output) || AT_PROMPT.test(output)) {
      throw new SaveRefusedError(stripCliEcho(output, "save"));
    }
    this.pushLog("Saved to EEPROM (flight controller is rebooting)");
    await this.transport.close();
    this.setMode("closed");
    this.identity = null;
  }

  /** Runs one CLI command and returns its output with the echo and prompt stripped. */
  async cli(command: string, expect: "prompt" | "short" = "prompt"): Promise<string> {
    if (this.mode !== "cli") throw new Error("Enter CLI mode before sending CLI commands");
    const raw = await this.sendCliRaw(new TextEncoder().encode(`${command}\r\n`), expect);
    return stripCliEcho(raw, command);
  }

  /** Runs commands in order, stopping at the first one the firmware rejects. */
  async cliBatch(commands: string[]): Promise<{ command: string; output: string }[]> {
    const results: { command: string; output: string }[] = [];
    for (const command of commands) {
      const output = await this.cli(command, "short");
      results.push({ command, output });
      if (CLI_ERROR.test(output)) {
        throw new CliCommandError(command, output, results);
      }
    }
    return results;
  }

  private sendCliRaw(bytes: Uint8Array, expect: CliRequest["expect"] = "prompt"): Promise<string> {
    if (this.cliRequest) {
      return Promise.reject(new Error("Another CLI command is still running"));
    }
    return new Promise<string>((resolve, reject) => {
      const limit = expect === "reboot" ? REBOOT_TIMEOUT_MS : CLI_TIMEOUT_MS;
      const timeout = setTimeout(() => {
        const request = this.takeCliRequest();
        if (!request) return;
        if (expect === "reboot") resolve(request.buffer);
        else reject(new Error(`CLI command timed out after ${limit}ms`));
      }, limit);
      this.cliRequest = { expect, buffer: "", resolve, reject, idle: null, timeout };
      this.transport.write(bytes).catch((error) => {
        this.takeCliRequest()?.reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  /** Detaches the running request and stops its timers. */
  private takeCliRequest(): CliRequest | null {
    const request = this.cliRequest;
    if (!request) return null;
    this.cliRequest = null;
    clearTimeout(request.timeout);
    if (request.idle) clearTimeout(request.idle);
    return request;
  }

  private appendCli(text: string): void {
    this.onCliStream(text);
    const request = this.cliRequest;
    if (!request) return;
    request.buffer += text;

    if (request.idle) clearTimeout(request.idle);
    request.idle = null;
    // Betaflight ends every CLI response with the "# " prompt, but a long dump
    // also has lines that start that way, so wait out a short gap to be sure.
    // Without a prompt the response is not finished, however long the pause.
    const finish = () => {
      const done = this.takeCliRequest();
      done?.resolve(done.buffer);
    };
    if (request.expect === "reboot") request.idle = setTimeout(finish, REBOOT_IDLE_MS);
    else if (AT_PROMPT.test(request.buffer)) {
      request.idle = setTimeout(finish, request.expect === "short" ? CLI_SHORT_IDLE_MS : CLI_IDLE_MS);
    }
  }
}

const AT_PROMPT = /(^|\n)#\s?$/;

/**
 * Betaflight reports a bad command as `###ERROR IN set: ...###`, before 4.3 as
 * `###ERROR: ...###`, and older builds as a bare "Parse error" or "Invalid
 * name". The newest ones also answer `ERR_CMD_NA` to an unknown command.
 */
const CLI_ERROR = /###\s*ERROR|ERR_CMD_NA|(^|\n)\s*(Parse error|Invalid|Unknown command|Unknown)\b/i;

/** The board answered `save` with an error and is still in its CLI, unsaved. */
export class SaveRefusedError extends Error {
  constructor(output: string) {
    super(`The flight controller refused to save: ${output.split("\n")[0] || "no reason given"}`);
    this.name = "SaveRefusedError";
  }
}

export class CliCommandError extends Error {
  constructor(
    readonly command: string,
    readonly output: string,
    readonly completed: { command: string; output: string }[],
  ) {
    super(`Flight controller rejected "${command}": ${output.trim().split("\n")[0]}`);
    this.name = "CliCommandError";
  }
}

/** Removes the command echo and the trailing "# " prompt from a CLI response. */
export function stripCliEcho(raw: string, command: string): string {
  let text = raw.replace(/\r/g, "");
  const echo = text.indexOf(command);
  if (echo !== -1) text = text.slice(echo + command.length);
  return text.replace(/\n?#\s*$/, "").trim();
}
