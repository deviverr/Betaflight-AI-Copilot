/**
 * A simulated flight controller behind a Web Serial-shaped port.
 *
 * It lets someone try the copilot end to end — connect, read a config, get a
 * proposal, approve it, watch it apply — without owning a quad or plugging
 * anything in. It speaks the real MSP framing and the real CLI grammar, so it
 * exercises the same code path the hardware does; only the wire is fake. The
 * response formats follow `src/main/cli/cli.c` of Betaflight 4.5.1.
 *
 * The simulated craft is an ordinary 5-inch 6S freestyle build with a few
 * deliberately imperfect settings, so the copilot has something to find.
 */
import { MspParser, encodeV1 } from "./codec";
import { MSP } from "./constants";

/** Non-default settings the simulated board reports from `diff all`. */
const MASTER: Record<string, string> = {
  gyro_lpf1_static_hz: "0",
  gyro_lpf1_dyn_min_hz: "250",
  gyro_lpf1_dyn_max_hz: "500",
  gyro_lpf2_static_hz: "500",
  dyn_notch_count: "3",
  dyn_notch_q: "300",
  dyn_notch_min_hz: "100",
  dyn_notch_max_hz: "600",
  // Bidirectional DShot is off, so RPM filtering cannot work — something for
  // the copilot to notice.
  dshot_bidir: "OFF",
  rpm_filter_harmonics: "3",
  motor_poles: "14",
  motor_pwm_protocol: "DSHOT600",
  vbat_max_cell_voltage: "435",
  vbat_min_cell_voltage: "330",
  vbat_warning_cell_voltage: "350",
  battery_capacity: "1300",
  serialrx_provider: "CRSF",
  failsafe_procedure: "DROP",
  small_angle: "180",
  blackbox_sample_rate: "1/2",
  osd_warn_batt_not_full: "OFF",
};

const PROFILE_0: Record<string, string> = {
  p_pitch: "47",
  i_pitch: "84",
  d_pitch: "40",
  f_pitch: "125",
  p_roll: "45",
  i_roll: "80",
  d_roll: "38",
  f_roll: "120",
  p_yaw: "45",
  i_yaw: "80",
  d_yaw: "0",
  f_yaw: "120",
  d_max_pitch: "55",
  d_max_roll: "50",
  // A low D-term lowpass adds delay, which shows up as propwash — the classic
  // complaint the copilot is asked about in the demo.
  dterm_lpf1_dyn_min_hz: "75",
  dterm_lpf1_dyn_max_hz: "145",
  dterm_lpf2_static_hz: "150",
  anti_gravity_gain: "80",
  feedforward_transition: "0",
  iterm_relax_cutoff: "15",
  tpa_rate: "65",
  tpa_breakpoint: "1350",
};

const RATEPROFILE_0: Record<string, string> = {
  rates_type: "ACTUAL",
  roll_rc_rate: "12",
  pitch_rc_rate: "12",
  yaw_rc_rate: "12",
  roll_srate: "67",
  pitch_srate: "67",
  yaw_srate: "67",
  roll_expo: "0",
  pitch_expo: "0",
  yaw_expo: "0",
  thr_mid: "50",
  thr_expo: "0",
};

const DIRECTIVES = [
  "resource MOTOR 1 B00",
  "resource MOTOR 2 B01",
  "serial 0 64 115200 57600 0 115200",
  "serial 1 1024 115200 57600 0 115200",
  "aux 0 0 0 1700 2100 0 0",
  "aux 1 1 1 1700 2100 0 0",
  "aux 2 13 2 1700 2100 0 0",
  "vtxtable bands 5",
];

const FEATURES: Record<string, boolean> = {
  RX_PARALLEL_PWM: false,
  RX_SERIAL: true,
  MOTOR_STOP: false,
  SOFTSERIAL: false,
  GPS: false,
  TELEMETRY: true,
  LED_STRIP: false,
  OSD: true,
  AIRMODE: true,
  ESC_SENSOR: false,
};

/** Settings the board knows but that hold their default, so `diff` leaves them out. */
const MASTER_DEFAULTS: Record<string, string> = {
  gyro_rpm_notch_q: "500",
  min_throttle: "1070",
  yaw_motors_reversed: "OFF",
  failsafe_delay: "15",
  osd_units: "METRIC",
  craft_name: "Demo Freestyle 5",
};
const PROFILE_DEFAULTS: Record<string, string> = {
  d_min_roll: "0",
  d_min_pitch: "0",
  simplified_pids_mode: "OFF",
  simplified_master_multiplier: "100",
  iterm_relax: "RP",
  iterm_relax_type: "SETPOINT",
  throttle_boost: "5",
  thrust_linear: "0",
  dyn_idle_min_rpm: "0",
  yaw_lowpass_hz: "100",
  abs_control_gain: "0",
  motor_output_limit: "100",
  dterm_lpf1_static_hz: "75",
};

/** Settings that take words instead of numbers. Everything else is numeric. */
const CHOICES: Record<string, string[]> = {
  dshot_bidir: ["OFF", "ON"],
  yaw_motors_reversed: ["OFF", "ON"],
  osd_warn_batt_not_full: ["OFF", "ON"],
  osd_units: ["IMPERIAL", "METRIC", "BRITISH"],
  motor_pwm_protocol: ["PWM", "ONESHOT125", "MULTISHOT", "DSHOT150", "DSHOT300", "DSHOT600"],
  serialrx_provider: ["SPEK2048", "SBUS", "CRSF", "GHST"],
  failsafe_procedure: ["AUTO-LAND", "DROP", "GPS-RESCUE"],
  blackbox_sample_rate: ["1/1", "1/2", "1/4", "1/8", "1/16"],
  rates_type: ["BETAFLIGHT", "RACEFLIGHT", "KISS", "ACTUAL", "QUICK"],
  simplified_pids_mode: ["OFF", "RP", "RPY"],
  iterm_relax: ["OFF", "RP", "RPY", "RP_INC", "RPY_INC"],
  iterm_relax_type: ["GYRO", "SETPOINT"],
};
const RANGES: [RegExp, number, number][] = [
  [/^[pidf]_(roll|pitch|yaw)$/, 0, 250],
  [/^d_(min|max)_/, 0, 250],
  [/_expo$/, 0, 100],
  [/_(hz|cutoff)$/, 0, 1000],
  [/^motor_output_limit$/, 1, 100],
  [/_cell_voltage$/, 100, 500],
  [/^motor_poles$/, 4, 255],
  [/^(roll|pitch|yaw)_(rc_rate|srate)$/, 0, 255],
];

const PROFILE_COUNT = 3;

/** What survives a reboot. */
interface Eeprom {
  master: Record<string, string>;
  profiles: Record<string, string>[];
  rateProfiles: Record<string, string>[];
  activeProfile: number;
  activeRateProfile: number;
  features: Record<string, boolean>;
  mixer: string;
  directives: string[];
}

function factorySettings(): Eeprom {
  const copies = (values: Record<string, string>) =>
    Array.from({ length: PROFILE_COUNT }, () => ({ ...values }));
  return {
    master: { ...MASTER, ...MASTER_DEFAULTS },
    profiles: copies({ ...PROFILE_0, ...PROFILE_DEFAULTS }),
    rateProfiles: copies(RATEPROFILE_0),
    activeProfile: 0,
    activeRateProfile: 0,
    features: { ...FEATURES },
    mixer: "QUADX",
    directives: [...DIRECTIVES],
  };
}

export const DEMO_CRAFT_NAME = "Demo Freestyle 5";

export class SimulatedFlightController {
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  private parser = new MspParser();
  private encoder = new TextEncoder();
  private cli = false;
  private opened = false;

  /** Working copy the CLI edits; lost on reboot unless saved. */
  private ram: Eeprom;

  private startedAt = Date.now();
  private savedCount = 0;

  constructor(private eeprom: Eeprom = factorySettings()) {
    this.ram = structuredClone(eeprom);
  }

  /** The same board after a reboot: only what was saved is still there. */
  reboot(): SimulatedFlightController {
    return new SimulatedFlightController(this.eeprom);
  }

  readable = new ReadableStream<Uint8Array>({
    start: (controller) => {
      this.controller = controller;
    },
  });

  writable = new WritableStream<Uint8Array>({
    write: (chunk) => this.handle(chunk),
  });

  async open(): Promise<void> {
    if (this.opened) throw new Error("Simulated port already open");
    this.opened = true;
  }

  async close(): Promise<void> {
    this.opened = false;
  }

  // ------------------------------------------------------------------ wire

  private send(bytes: Uint8Array): void {
    // A real board takes a moment to answer; a little latency keeps the UI
    // honest about what a connection feels like.
    setTimeout(() => {
      try {
        this.controller.enqueue(bytes);
      } catch {
        // The stream is closed; the app has disconnected.
      }
    }, 8);
  }

  private text(value: string): void {
    this.send(this.encoder.encode(value));
  }

  private reply(code: number, payload: Uint8Array): void {
    const frame = encodeV1(code, payload);
    frame[2] = 0x3e; // '>'
    this.send(frame);
  }

  private handle(chunk: Uint8Array): void {
    if (this.cli) {
      const incoming = new TextDecoder().decode(chunk);
      for (const line of incoming.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const output = this.runCli(line.trim());
        // `save` and `exit` reboot instead of printing another prompt.
        this.text(`${line}\r\n${output}${this.cli ? "\r\n# " : ""}`);
      }
      return;
    }

    const { frames, text } = this.parser.push(chunk);
    if (text.includes(0x23)) {
      this.cli = true;
      this.text(
        "\r\nEntering CLI Mode, type 'exit' to return, or 'help'\r\n\r\n# ",
      );
      return;
    }
    for (const frame of frames) this.answerMsp(frame.code);
  }

  // ------------------------------------------------------------------- CLI

  private runCli(line: string): string {
    const [head, ...rest] = line.split(/\s+/);
    const command = head.toLowerCase();

    switch (command) {
      case "exit":
      case "save":
        if (command === "save") {
          this.savedCount++;
          this.eeprom = structuredClone(this.ram);
        }
        this.cli = false;
        this.parser.reset();
        // A real board reboots here and the USB device re-enumerates.
        setTimeout(() => {
          try {
            this.controller.close();
          } catch {
            // Already closed.
          }
        }, 50);
        return command === "save"
          ? "\r\n# saving\r\n"
          : "\r\n# leaving CLI mode, unsaved changes lost\r\n";

      case "profile":
      case "rateprofile": {
        const active = command === "profile" ? "activeProfile" : "activeRateProfile";
        if (rest.length) {
          const index = Number(rest[0]);
          if (!(index >= 0 && index < PROFILE_COUNT)) {
            return this.error(command, `${command.toUpperCase()} OUTSIDE OF [0..${PROFILE_COUNT - 1}]`);
          }
          this.ram[active] = index;
        }
        return `${command} ${this.ram[active]}\r\n`;
      }

      case "defaults":
        if (rest.join(" ") !== "nosave") return this.error("defaults", "PARSING FAILED");
        this.ram = factorySettings();
        return "\r\n# resetting to defaults\r\n";

      case "get": {
        const wanted = rest[0]?.toLowerCase() ?? "";
        const names = this.settingNames().filter((name) => name.includes(wanted));
        if (!names.length) return this.error("get", `INVALID NAME: ${wanted}`);
        return names.map((name) => this.describe(name)).join("\r\n");
      }

      case "set": {
        const match = rest.join(" ").match(/^([a-z0-9_]+)\s*=\s*(.*)$/i);
        if (!match) return this.error("set", "PARSING FAILED");
        const key = match[1].toLowerCase();
        const home = this.home(key);
        if (!home) return this.error("set", `INVALID NAME: ${rest.join(" ")}`);
        const value = this.accept(key, match[2].trim());
        if (value === null) return `${this.error("set", "INVALID VALUE")}${this.limits(key)}\r\n`;
        home.values[key] = value;
        return `${key} set to ${value}\r\n`;
      }

      case "feature": {
        const name = rest.join(" ").toUpperCase();
        const names = Object.keys(this.ram.features);
        if (!name) return `Enabled: ${names.filter((item) => this.ram.features[item]).join(" ")} \r\n`;
        if (name === "LIST") return `Available: ${names.join(" ")}\r\n`;
        const bare = name.replace(/^-/, "");
        if (!(bare in this.ram.features)) return this.error("feature", `INVALID NAME: ${bare}`);
        this.ram.features[bare] = name === bare;
        return `${name === bare ? "Enabled" : "Disabled"} ${bare}\r\n`;
      }

      case "board_name":
      case "manufacturer_id":
        return `${command} ${command === "board_name" ? "SPEEDYBEEF405V4" : "SPBE"}\r\n`;

      case "mixer":
        if (rest.length) {
          // Like the firmware: the first name that starts with the argument, so QUAD means QUADP.
          const found = ["TRI", "QUADP", "QUADX", "BI"].find((name) => name.startsWith(rest[0].toUpperCase()));
          if (!found) return this.error("mixer", `INVALID NAME: ${rest[0]}`);
          this.ram.mixer = found;
        }
        return `Mixer: ${this.ram.mixer}\r\n`;

      case "aux":
      case "serial":
      case "vtxtable":
        return this.directive(command, rest, 1);

      case "diff":
      case "dump":
        return this.dump(command === "dump");

      case "status":
        return (
          `MCU F405 Clock=168MHz, Vref=3.30V, Core temp=38degC\r\n` +
          `Stack size: 2048, Stack address: 0x2001fff0\r\n` +
          `Config size: 3612, Max available config: 16384\r\n` +
          `Gyros detected: gyro 1\r\n` +
          `System Uptime: ${Math.floor((Date.now() - this.startedAt) / 1000)} seconds\r\n` +
          `Voltage: ${Math.round(this.voltage() * 100)} * 0.01V (6S battery - OK)\r\n` +
          `CPU:12%, cycle time: 125, GYRO rate: 8000, RX rate: 111, System rate: 9\r\n` +
          `Arming disable flags: CLI MSP\r\n`
        );

      case "version":
        return (
          "# Betaflight / STM32F405 (S405) 4.5.1 Jun 20 2024 / 09:20:15 (77d01ba3b) MSP API: 1.46\r\n" +
          "# board: manufacturer_id: SPBE, board_name: SPEEDYBEEF405V4\r\n"
        );

      case "resource":
        if (rest[0]?.toLowerCase() === "show") {
          return "Currently active IO resource assignments:\r\n(reboot to update)\r\n";
        }
        return this.directive(command, rest, 2);

      case "help":
        return "Available commands: get, set, diff, dump, status, version, save, exit\r\n";

      default:
        return this.error("input", "UNKNOWN COMMAND, TRY 'HELP'");
    }
  }

  private error(command: string, message: string): string {
    return `###ERROR IN ${command}: ${message}###\r\n`;
  }

  /** Which section a setting lives in, following the selected profiles. */
  private home(key: string): { section: string; values: Record<string, string> } | null {
    const { master, profiles, rateProfiles, activeProfile, activeRateProfile } = this.ram;
    if (key in master) return { section: "", values: master };
    if (key in profiles[activeProfile]) {
      return { section: `profile ${activeProfile}`, values: profiles[activeProfile] };
    }
    if (key in rateProfiles[activeRateProfile]) {
      return { section: `rateprofile ${activeRateProfile}`, values: rateProfiles[activeRateProfile] };
    }
    return null;
  }

  private settingNames(): string[] {
    return [this.ram.master, this.ram.profiles[0], this.ram.rateProfiles[0]].flatMap(Object.keys);
  }

  private range(key: string): [number, number] {
    const match = RANGES.find(([pattern]) => pattern.test(key));
    return match ? [match[1], match[2]] : [0, 10000];
  }

  private limits(key: string): string {
    if (CHOICES[key]) return `Allowed values: ${CHOICES[key].join(", ")}`;
    if (key === "craft_name") return "String length: 1 - 16";
    const [min, max] = this.range(key);
    return `Allowed range: ${min} - ${max}`;
  }

  /** The stored form of a value, or null. Numbers go through `atoi`, as in the firmware. */
  private accept(key: string, value: string): string | null {
    if (CHOICES[key]) {
      return CHOICES[key].find((choice) => choice.toLowerCase() === value.toLowerCase()) ?? null;
    }
    if (key === "craft_name") return value.length >= 1 && value.length <= 16 ? value : null;
    const number = parseInt(value, 10) || 0;
    const [min, max] = this.range(key);
    return number >= min && number <= max ? String(number) : null;
  }

  private describe(key: string): string {
    const home = this.home(key)!;
    const section = home.section ? `${home.section}\r\n` : "";
    return `${key} = ${home.values[key]}\r\n${section}${this.limits(key)}\r\n`;
  }

  /** Prints or replaces a line such as `aux 0 ...`, whose first arguments name the entry. */
  private directive(command: string, args: string[], entryLength: number): string {
    const lines = this.ram.directives;
    if (!args.length) return lines.filter((line) => line.startsWith(`${command} `)).join("\r\n") + "\r\n";
    if (args.length <= entryLength) return this.error(command, "INVALID ARGUMENT COUNT");
    const prefix = `${command} ${args.slice(0, entryLength).join(" ")} `;
    const index = lines.findIndex((line) => line.startsWith(prefix));
    const line = `${command} ${args.join(" ")}`;
    if (index === -1) lines.push(line);
    else lines[index] = line;
    return `${line}\r\n`;
  }

  private dump(full: boolean): string {
    const { master, profiles, rateProfiles, activeProfile, activeRateProfile, features } = this.ram;
    const settings = (values: Record<string, string>, defaults: Record<string, string>) =>
      Object.entries(values)
        .filter(([key, value]) => full || defaults[key] !== value)
        .map(([key, value]) => `set ${key} = ${value}`);

    const lines = [
      "", "# version",
      "# Betaflight / STM32F405 (S405) 4.5.1 Jun 20 2024 / 09:20:15 (77d01ba3b) MSP API: 1.46",
      "", "# start the command batch", "batch start", "",
    ];
    if (!full) lines.push("# reset configuration to default settings", "defaults nosave", "");
    lines.push(
      "board_name SPEEDYBEEF405V4", "manufacturer_id SPBE",
      "mcu_id dea0514d0011223344556677", "signature ", "",
      `# name: ${master.craft_name}`, "",
      "# resources", ...this.ram.directives.filter((line) => line.startsWith("resource")), "",
      "# feature",
      ...Object.keys(features).filter((name) => full || !features[name]).map((name) => `feature -${name}`),
      ...Object.keys(features).filter((name) => features[name]).map((name) => `feature ${name}`), "",
      "# mixer", `mixer ${this.ram.mixer}`, "",
      ...this.ram.directives.filter((line) => !line.startsWith("resource")), "",
      "# master", ...settings(master, MASTER_DEFAULTS), "",
    );
    profiles.forEach((values, index) => {
      lines.push(`profile ${index}`, "", `# profile ${index}`, ...settings(values, PROFILE_DEFAULTS), "");
    });
    lines.push("# restore original profile selection", `profile ${activeProfile}`, "");
    rateProfiles.forEach((values, index) => {
      lines.push(`rateprofile ${index}`, "", `# rateprofile ${index}`, ...settings(values, {}), "");
    });
    lines.push("# restore original rateprofile selection", `rateprofile ${activeRateProfile}`, "");
    lines.push("# save configuration", "save");
    return lines.join("\r\n") + "\r\n";
  }

  // ------------------------------------------------------------------- MSP

  /** A 6S pack sagging slowly, so telemetry is not suspiciously static. */
  private voltage(): number {
    const minutes = (Date.now() - this.startedAt) / 60000;
    return Math.max(19.8, 25.2 - minutes * 0.4);
  }

  private answerMsp(code: number): void {
    const encoder = this.encoder;
    switch (code) {
      case MSP.API_VERSION:
        return this.reply(code, new Uint8Array([0, 1, 46]));
      case MSP.FC_VARIANT:
        return this.reply(code, encoder.encode("BTFL"));
      case MSP.FC_VERSION:
        return this.reply(code, new Uint8Array([4, 5, 1]));
      case MSP.BOARD_INFO: {
        const target = encoder.encode("SPEEDYBEEF405V4");
        const payload = new Uint8Array(9 + target.length);
        payload.set(encoder.encode("SBF4"), 0);
        payload[8] = target.length;
        payload.set(target, 9);
        return this.reply(code, payload);
      }
      case MSP.NAME:
        return this.reply(code, encoder.encode(this.ram.master.craft_name));
      case MSP.UID:
        // A fixed, obviously fake UID so demo sessions are distinguishable.
        return this.reply(code, new Uint8Array([
          0xde, 0xa0, 0x51, 0x4d, 0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77,
        ]));
      case MSP.ANALOG: {
        const payload = new Uint8Array(9);
        const view = new DataView(payload.buffer);
        const volts = this.voltage();
        payload[0] = Math.min(255, Math.round(volts * 10));
        view.setUint16(1, 420, true);
        view.setUint16(3, 1023, true);
        view.setInt16(5, 180, true);
        view.setUint16(7, Math.round(volts * 100), true);
        return this.reply(code, payload);
      }
      case MSP.STATUS: {
        const payload = new Uint8Array(11);
        const view = new DataView(payload.buffer);
        view.setUint16(0, 125, true);
        view.setUint16(2, 0, true);
        view.setUint16(4, 0x23, true);
        view.setUint32(6, 0, true); // disarmed
        return this.reply(code, payload);
      }
      case MSP.REBOOT:
        return; // A rebooting board never answers.
      default: {
        const frame = encodeV1(code);
        frame[2] = 0x21; // '!'
        this.send(frame);
      }
    }
  }

  /** How many times the demo board has been "saved to EEPROM". */
  get saves(): number {
    return this.savedCount;
  }
}
