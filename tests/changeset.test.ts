import { describe, it, expect } from "vitest";
import { parseConfig } from "../src/core/config";
import {
  classifyKey, classifyCommand, resolveChange, newChangeSet, toCliCommands, renderDiff, riskOf, isNoop,
} from "../src/core/changeset";

const config = parseConfig(`
# master
set gyro_lpf1_static_hz = 250
set motor_poles = 14
profile 0
# profile 0
set p_pitch = 47
rateprofile 0
# rateprofile 0
set roll_srate = 78
`);

describe("risk classification", () => {
  it("treats tuning settings as safe", () => {
    expect(classifyKey("p_pitch")).toBe("safe");
    expect(classifyKey("dterm_lpf1_dyn_min_hz")).toBe("safe");
    expect(classifyKey("roll_srate")).toBe("safe");
  });

  it("treats display, lights and logging as moderate", () => {
    for (const key of ["osd_units", "vtx_power", "blackbox_sample_rate", "ledstrip_brightness"]) {
      expect(classifyKey(key)).toBe("moderate");
    }
  });

  it("treats motors, failsafe, arming, receiver, voltage and orientation as dangerous", () => {
    for (const key of [
      "motor_poles", "motor_output_limit", "motor_pwm_protocol", "dshot_bidir", "min_throttle", "dshot_idle_value",
      "yaw_motors_reversed", "yaw_control_reversed", "failsafe_procedure", "gps_rescue_min_sats", "small_angle",
      "gps_provider", "gps_set_home_point_once", "frsky_spi_tx_id", "frsky_spi_autobind", "frsky_x_rx_num", "blackbox_uart",
      "enable_stick_arming", "auto_disarm_delay", "serialrx_provider", "rx_min_usec", "rssi_channel",
      "vbat_min_cell_voltage", "align_board_yaw", "gyro_1_sensor_align", "yaw_spin_recovery",
      "runaway_takeoff_prevention", "crash_recovery", "reboot_character",
    ]) {
      expect(classifyKey(key), key).toBe("dangerous");
    }
  });

  it("treats remapping as dangerous", () => {
    expect(classifyCommand("resource MOTOR 1 B00")).toBe("dangerous");
    expect(classifyCommand("aux 0 0 0 900 2100 0 0")).toBe("dangerous");
    expect(classifyCommand("mixer QUADX")).toBe("dangerous");
  });

  it("blocks every command that is not known configuration", () => {
    for (const command of [
      "motor 1 1200", "bl", "dfu", "flash_erase", "esc4way", "dshotprog 0 1", "serialpassthrough 0 115200",
      "gpspassthrough", "defaults nosave", "save", "exit", "batch end", "dxw 0 0", "some_future_command", "",
    ]) {
      expect(classifyCommand(command)).toBe("blocked");
    }
  });

  it("always asks about a setting it does not know", () => {
    expect(classifyKey("some_future_setting")).toBe("dangerous");
  });
});

describe("resolveChange", () => {
  it("finds the existing value and the scope it lives in", () => {
    const change = resolveChange(config, { kind: "set", key: "p_pitch", value: "52" });
    expect(change.oldValue).toBe("47");
    expect(change.scope).toEqual({ kind: "profile", index: 0 });
    expect(change.risk).toBe("safe");
  });

  it("places an unseen PID key in the active profile", () => {
    const change = resolveChange(config, { kind: "set", key: "d_yaw", value: "30" });
    expect(change.scope).toEqual({ kind: "profile", index: 0 });
  });

  it("places an unseen rate key in the active rate profile", () => {
    const change = resolveChange(config, { kind: "set", key: "yaw_expo", value: "10" });
    expect(change.scope).toEqual({ kind: "rateprofile", index: 0 });
  });

  it("explains why a blocked command is refused", () => {
    const change = resolveChange(config, { kind: "command", key: "motor", value: "1 1200" });
    expect(change.risk).toBe("blocked");
    expect(change.blockedReason).toMatch(/never issues "motor"/);
  });
});

describe("nothing but the shown change can be sent", () => {
  it.each([
    ["a second command after a line feed", { kind: "set", key: "p_pitch", value: "52\nmotor 1 1500" }],
    ["a second command after a carriage return", { kind: "set", key: "p_pitch", value: "52\rmotor 1 1500" }],
    ["a command hidden in the name", { kind: "set", key: "p_pitch = 52\nmotor 1", value: "1500" }],
    ["a comment that cuts the line short", { kind: "set", key: "p_pitch", value: "5 # 52" }],
    ["tab completion", { kind: "set", key: "craft_name", value: "a?b" }],
    ["a line the board would cut", { kind: "command", key: "aux", value: "0 ".repeat(80) }],
    ["an empty value", { kind: "set", key: "p_pitch", value: " " }],
    ["a feature that is neither on nor off", { kind: "feature", key: "gps", value: "disabled" }],
    ["a command inside a feature name", { kind: "feature", key: "gps\nmotor 1 1500", value: "on" }],
    ["arguments inside a command name", { kind: "command", key: "aux 0", value: "0 0 900 2100 0 0" }],
  ] as const)("blocks %s", (_name, input) => {
    const change = resolveChange(config, input);
    expect(change.risk).toBe("blocked");
    expect(change.blockedReason).toBeTruthy();
    expect(toCliCommands(newChangeSet("x", "", [change]))).toEqual([]);
  });

  it("returns to the active profile, so saving does not switch it", () => {
    const changeSet = newChangeSet("other profile", "", [
      resolveChange(config, { kind: "set", key: "p_pitch", value: "60", scope: { kind: "profile", index: 2 } }),
    ]);
    changeSet.active = { profile: 0, rateprofile: 0, battery_profile: 0 };
    expect(toCliCommands(changeSet)).toEqual(["profile 2", "set p_pitch = 60", "profile 0", "save"]);
  });

  it("changes the profile being flown, not the first one that mentions the setting", () => {
    const onSecond = parseConfig("profile 0\nset p_pitch = 47\nprofile 1\nset d_pitch = 40\nprofile 1\n");
    expect(resolveChange(onSecond, { kind: "set", key: "p_pitch", value: "52" }).scope).toEqual({ kind: "profile", index: 1 });
  });
});

describe("toCliCommands", () => {
  it("switches profile once per scope and saves at the end", () => {
    const changeSet = newChangeSet("tune", "", [
      resolveChange(config, { kind: "set", key: "p_pitch", value: "52" }),
      resolveChange(config, { kind: "set", key: "d_pitch", value: "42" }),
      resolveChange(config, { kind: "set", key: "gyro_lpf1_static_hz", value: "200" }),
      resolveChange(config, { kind: "set", key: "roll_srate", value: "80" }),
    ]);
    const commands = toCliCommands(changeSet);

    expect(commands.filter((line) => line.startsWith("profile "))).toHaveLength(1);
    expect(commands.filter((line) => line.startsWith("rateprofile "))).toHaveLength(1);
    expect(commands[commands.length - 1]).toBe("save");

    const profileIndex = commands.indexOf("profile 0");
    expect(commands.indexOf("set p_pitch = 52")).toBeGreaterThan(profileIndex);
  });

  it("omits blocked changes and values that already match", () => {
    const changeSet = newChangeSet("mixed", "", [
      resolveChange(config, { kind: "command", key: "motor", value: "1 1200" }),
      resolveChange(config, { kind: "set", key: "motor_poles", value: "14" }),
      resolveChange(config, { kind: "set", key: "motor_poles", value: "12" }),
    ]);
    const commands = toCliCommands(changeSet);
    expect(commands.some((line) => line.startsWith("motor "))).toBe(false);
    expect(commands).toContain("set motor_poles = 12");
    expect(commands.filter((line) => line.startsWith("set motor_poles"))).toHaveLength(1);
  });

  it("emits nothing but keeps quiet when every change is a no-op", () => {
    const changeSet = newChangeSet("noop", "", [
      resolveChange(config, { kind: "set", key: "p_pitch", value: "47" }),
    ]);
    expect(isNoop(changeSet.changes[0])).toBe(true);
    expect(toCliCommands(changeSet)).toEqual([]);
  });

  it("renders feature toggles with the right sign", () => {
    const changeSet = newChangeSet("features", "", [
      resolveChange(config, { kind: "feature", key: "gps", value: "on" }),
      resolveChange(config, { kind: "feature", key: "telemetry", value: "off" }),
    ]);
    const commands = toCliCommands(changeSet);
    expect(commands).toContain("feature GPS");
    expect(commands).toContain("feature -TELEMETRY");
  });
});

describe("riskOf and renderDiff", () => {
  it("reports the worst risk in the set", () => {
    const changeSet = newChangeSet("mixed", "", [
      resolveChange(config, { kind: "set", key: "p_pitch", value: "52" }),
      resolveChange(config, { kind: "command", key: "resource", value: "MOTOR 1 B00" }),
    ]);
    expect(riskOf(changeSet.changes)).toBe("dangerous");
  });

  it("shows old and new values side by side", () => {
    const changeSet = newChangeSet("tune", "", [
      resolveChange(config, { kind: "set", key: "p_pitch", value: "52" }),
    ]);
    expect(renderDiff(changeSet)[0].text).toBe("p_pitch: 47 → 52");
  });
});

describe("renderDiff no-op handling", () => {
  it("marks a value the board already holds as unchanged", () => {
    const changeSet = newChangeSet("mixed", "", [
      resolveChange(config, { kind: "set", key: "p_pitch", value: "47" }),
      resolveChange(config, { kind: "set", key: "p_pitch", value: "52" }),
    ]);
    const [already, changing] = renderDiff(changeSet);

    expect(already.unchanged).toBe(true);
    expect(already.text).toBe("p_pitch: 47");
    expect(changing.unchanged).toBe(false);
    expect(changing.text).toBe("p_pitch: 47 → 52");
  });
});
