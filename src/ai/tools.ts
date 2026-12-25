/**
 * Tool definitions the model can call, and the executor that runs them against
 * the live flight controller. Every write funnels through `propose_changes`,
 * which hands a change set to the permission layer.
 */
import type { ToolDefinition } from "./types";
import { activeIndex, summarizeForModel, type BetaflightConfig, type Scope } from "../core/config";
import { newChangeSet, resolveChange, type ChangeSet } from "../core/changeset";
import { READ_ONLY_HELP, cleanText, isReadOnlyCommand } from "../core/cliPolicy";
import type { BlackboxAnalysis } from "../blackbox/analyze";

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: "read_config",
    description:
      "Read the flight controller's current configuration as `diff all` — every setting that " +
      "differs from firmware defaults, plus board, firmware version and features. Call this " +
      "before proposing changes and again after applying any.",
    parameters: {
      type: "object",
      properties: {
        full: {
          type: "boolean",
          description: "Use `dump all` instead of `diff all` to include default values too. Much larger.",
        },
      },
      required: [],
    },
  },
  {
    name: "run_cli",
    description:
      "Run one read-only Betaflight CLI command and return its output. Use this to check whether " +
      "a setting exists on this firmware (`get dyn_notch_count`), to read `status`, or to inspect " +
      "resource and timer allocation. Write commands are refused — use propose_changes instead.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "The CLI command, e.g. \"get gyro_lpf1_static_hz\"" },
      },
      required: ["command"],
    },
  },
  {
    name: "propose_changes",
    description:
      "Propose a set of configuration changes. The app checks every value against the board, shows " +
      "the user a diff, applies it according to the current permission mode, saves to EEPROM and " +
      "reboots the flight controller. This is the only way to write anything.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short title, e.g. \"Reduce propwash on descents\"" },
        summary: {
          type: "string",
          description: "One or two sentences on what this achieves and what to feel for on the next flight.",
        },
        changes: {
          type: "array",
          description: "The individual settings to write.",
          items: {
            type: "object",
            properties: {
              kind: {
                type: "string",
                enum: ["set", "feature", "command"],
                description: "\"set\" for a setting, \"feature\" to toggle a feature, \"command\" for another CLI line.",
              },
              key: { type: "string", description: "Setting name, feature name, or CLI command word." },
              value: { type: "string", description: "New value. For a feature use \"on\" or \"off\"." },
              scope: {
                type: "string",
                description: "\"master\", \"profile\", \"rateprofile\" or \"battery_profile\". Omit to use the active one.",
                enum: ["master", "profile", "rateprofile", "battery_profile"],
              },
              scopeIndex: { type: "number", description: "Profile or rate profile index. Defaults to the active one." },
              reason: { type: "string", description: "Why this specific value, in one line." },
            },
            required: ["kind", "key", "value", "reason"],
          },
        },
      },
      required: ["title", "summary", "changes"],
    },
  },
  {
    name: "read_telemetry",
    description:
      "Read live values from the flight controller: pack voltage, current draw, mAh consumed, " +
      "RSSI, gyro loop cycle time, I2C error count and arming flags. While the board is in CLI mode, " +
      "which is most of the time, this returns the text of the `status` command instead.",
    parameters: { type: "object", properties: {}, required: [] },
  },
  {
    name: "analyze_blackbox",
    description:
      "Return statistics from the blackbox log the user has loaded: gyro noise spectrum peaks, " +
      "PID error distribution, motor output saturation and throttle correlation. Call this before " +
      "diagnosing a tuning complaint if a log is available.",
    parameters: {
      type: "object",
      properties: {
        axis: { type: "string", enum: ["roll", "pitch", "yaw", "all"], description: "Which axis to report on." },
      },
      required: [],
    },
  },
  {
    name: "save_backup",
    description:
      "Save a snapshot of the current configuration so it can be restored later. The app also does " +
      "this automatically before every write; call it explicitly before a long or risky sequence.",
    parameters: {
      type: "object",
      properties: { label: { type: "string", description: "Short name for the snapshot." } },
      required: ["label"],
    },
  },
];

export interface ToolContext {
  isConnected(): boolean;
  getConfig(): BetaflightConfig | null;
  refreshConfig(full: boolean): Promise<BetaflightConfig>;
  runReadOnlyCli(command: string): Promise<string>;
  /** Numbers over MSP, or the output of `status` while the board is in its CLI. */
  readTelemetry(): Promise<Record<string, number> | string>;
  getBlackbox(): BlackboxAnalysis | null;
  submitChangeSet(changeSet: ChangeSet): Promise<string>;
  saveBackup(label: string): Promise<string>;
}

export interface ToolResult {
  content: string;
  /** Surfaced in the transcript so the user sees what the model did. */
  display?: { kind: "changeset"; changeSet: ChangeSet } | { kind: "text"; text: string };
}

export async function executeTool(
  name: string,
  rawArguments: string,
  context: ToolContext,
): Promise<ToolResult> {
  let args: any;
  try {
    args = rawArguments ? JSON.parse(rawArguments) : {};
  } catch {
    return { content: `Error: arguments for ${name} were not valid JSON: ${rawArguments.slice(0, 200)}` };
  }

  switch (name) {
    case "read_config": {
      if (!context.isConnected()) return { content: "Error: no flight controller is connected." };
      const config = await context.refreshConfig(Boolean(args.full));
      return {
        content: summarizeForModel(config),
        display: { kind: "text", text: `Read configuration (${config.master.size} master settings)` },
      };
    }

    case "run_cli": {
      if (!context.isConnected()) return { content: "Error: no flight controller is connected." };
      const command = String(args.command ?? "").trim();
      if (!isReadOnlyCommand(command)) {
        return {
          content:
            `Error: "${command.slice(0, 80)}" is not a read-only CLI command. ` +
            `Use propose_changes to write anything. Allowed here, one per call: ${READ_ONLY_HELP}.`,
        };
      }
      const output = await context.runReadOnlyCli(command);
      return { content: output || "(no output)", display: { kind: "text", text: `$ ${command}` } };
    }

    case "propose_changes": {
      const config = context.getConfig();
      if (!config) return { content: "Error: read the configuration before proposing changes." };
      const inputs: any[] = Array.isArray(args.changes) ? args.changes : [];
      if (!inputs.length) return { content: "Error: propose_changes needs at least one change." };

      const changes = inputs.map((input) =>
        resolveChange(config, {
          kind: input?.kind === "feature" || input?.kind === "command" ? input.kind : "set",
          key: String(input?.key ?? ""),
          value: String(input?.value ?? ""),
          reason: String(input?.reason ?? ""),
          scope: parseScope(config, input?.scope, input?.scopeIndex),
        }),
      );

      const blocked = changes.filter((change) => change.risk === "blocked");
      if (blocked.length) {
        return {
          content:
            "Refused, nothing was shown or written. On the never-issue list or not valid: " +
            `${blocked.map((change) => change.blockedReason).join(" ")} Propose something else.`,
        };
      }

      const changeSet = newChangeSet(String(args.title ?? "Configuration change"), String(args.summary ?? ""), changes);
      const outcome = await context.submitChangeSet(changeSet);
      return { content: outcome, display: { kind: "changeset", changeSet } };
    }

    case "read_telemetry": {
      if (!context.isConnected()) return { content: "Error: no flight controller is connected." };
      const telemetry = await context.readTelemetry();
      if (typeof telemetry === "string") {
        return { content: telemetry, display: { kind: "text", text: "Read board status" } };
      }
      const armed = (telemetry.flightModeFlags & 0x01) !== 0;
      return {
        content:
          `voltage: ${telemetry.voltage.toFixed(2)} V\n` +
          `current: ${telemetry.amperage.toFixed(2)} A\n` +
          `consumed: ${telemetry.mahDrawn} mAh\n` +
          `rssi: ${telemetry.rssi}\n` +
          `gyro cycle time: ${telemetry.cycleTime} us\n` +
          `i2c errors: ${telemetry.i2cErrors}\n` +
          `armed: ${armed ? "YES — do not change anything" : "no"}`,
        display: { kind: "text", text: "Read live telemetry" },
      };
    }

    case "analyze_blackbox": {
      const analysis = context.getBlackbox();
      if (!analysis) {
        return { content: "Error: no blackbox log is loaded. Ask the user to drop a .bbl or .csv log onto the app." };
      }
      return { content: formatBlackbox(analysis, String(args.axis ?? "all")), display: { kind: "text", text: "Analysed blackbox log" } };
    }

    case "save_backup": {
      if (!context.isConnected()) return { content: "Error: no flight controller is connected." };
      const id = await context.saveBackup(String(args.label ?? "manual snapshot"));
      return { content: `Saved backup ${id}.`, display: { kind: "text", text: `Saved backup "${args.label}"` } };
    }

    default:
      return { content: `Error: unknown tool "${name}".` };
  }
}

function parseScope(config: BetaflightConfig, kind: unknown, index: unknown): Scope | undefined {
  if (kind === "master") return { kind };
  if (kind !== "profile" && kind !== "rateprofile" && kind !== "battery_profile") return undefined;
  return { kind, index: index === undefined || index === null ? activeIndex(config, kind) : Number(index) };
}

function formatBlackbox(analysis: BlackboxAnalysis, axis: string): string {
  const lines: string[] = [
    `log: ${cleanText(analysis.fileName)}`,
    `duration: ${analysis.durationSeconds.toFixed(1)} s, ${analysis.frameCount} frames at ~${analysis.sampleRateHz.toFixed(0)} Hz`,
  ];
  if (analysis.firmware) lines.push(`firmware: ${cleanText(analysis.firmware)}`);
  if (analysis.craftName) lines.push(`craft: ${cleanText(analysis.craftName)}`);

  const axes = axis === "all" ? analysis.axes : analysis.axes.filter((a) => a.name === axis);
  for (const entry of axes) {
    lines.push(`\n[${entry.name}]`);
    lines.push(`  gyro RMS: ${entry.gyroRms.toFixed(1)} deg/s, peak ${entry.gyroPeak.toFixed(0)} deg/s`);
    lines.push(
      entry.errorRms === null || entry.errorPeak === null
        ? "  PID error: not available, the log has no setpoint"
        : `  PID error RMS: ${entry.errorRms.toFixed(1)} deg/s, peak ${entry.errorPeak.toFixed(0)} deg/s`,
    );
    if (entry.noisePeaks.length) {
      lines.push(
        `  gyro noise peaks: ${entry.noisePeaks
          .map((peak) => `${peak.frequencyHz.toFixed(0)} Hz (${peak.relativeAmplitude.toFixed(2)})`)
          .join(", ")}`,
      );
    }
  }

  if (analysis.motors) {
    lines.push(
      `\n[motors]`,
      `  mean output: ${(analysis.motors.meanOutput * 100).toFixed(1)}%`,
      `  time saturated (>95%): ${(analysis.motors.saturationRatio * 100).toFixed(1)}%`,
      `  max spread between motors: ${(analysis.motors.maxImbalance * 100).toFixed(1)}%`,
    );
  }
  if (analysis.notes.length) lines.push(`\n[notes]`, ...analysis.notes.map((note) => `  - ${cleanText(note, 300)}`));
  return lines.join("\n");
}
