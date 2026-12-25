/**
 * Bring-your-own-key: any OpenAI-compatible endpoint, plus Anthropic's native
 * API. The escape hatch for people who already have a key, run a local model,
 * or do not want a third party in the loop.
 */
import type { AiProvider, ChatMessage, ChatRequest, ModelInfo, StreamEvent, ToolCall } from "../types";
import { ProviderError } from "../types";
import { streamChatCompletions } from "../openaiCompat";
import { storage } from "../../core/storage";

export interface ByokSettings {
  flavour: "openai-compatible" | "anthropic";
  baseUrl: string;
  apiKey: string;
  model: string;
}

const STORAGE = "bf-copilot.byok";

export const BYOK_PRESETS: { label: string; settings: Omit<ByokSettings, "apiKey"> }[] = [
  {
    label: "Anthropic",
    settings: { flavour: "anthropic", baseUrl: "https://api.anthropic.com/v1", model: "claude-sonnet-5-6" },
  },
  {
    label: "OpenAI",
    settings: { flavour: "openai-compatible", baseUrl: "https://api.openai.com/v1", model: "gpt-6.2-sol" },
  },
  {
    label: "OpenRouter (key)",
    settings: { flavour: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1", model: "anthropic/claude-sonnet-5.6" },
  },
  {
    label: "Groq",
    settings: { flavour: "openai-compatible", baseUrl: "https://api.groq.com/openai/v1", model: "llama-3.3-70b-versatile" },
  },
  {
    label: "Ollama (local)",
    settings: { flavour: "openai-compatible", baseUrl: "http://localhost:11434/v1", model: "qwen2.5:14b" },
  },
];

export class ByokProvider implements AiProvider {
  readonly id = "byok";
  readonly label = "Your own API key";
  readonly description =
    "Point the copilot at Anthropic, OpenAI, Groq, OpenRouter or a local Ollama server. " +
    "The key stays in this browser and is sent only to the endpoint you name.";
  readonly requiresLogin = true;

  settings: ByokSettings = this.load();

  private load(): ByokSettings {
    try {
      const raw = storage.get(STORAGE);
      if (raw) return JSON.parse(raw) as ByokSettings;
    } catch {
      // Fall through to defaults.
    }
    return { ...BYOK_PRESETS[0].settings, apiKey: "" };
  }

  save(settings: ByokSettings): void {
    if (settings.apiKey && !/^https:\/\//i.test(settings.baseUrl) && !isLoopback(settings.baseUrl)) {
      throw new ProviderError("Use an https:// endpoint: over plain HTTP the key could be read on the way.", this.id);
    }
    const saved = this.settings;
    if (settings.apiKey && settings.apiKey === saved.apiKey && originOf(settings.baseUrl) !== originOf(saved.baseUrl)) {
      throw new ProviderError(
        `The stored key belongs to ${originOf(saved.baseUrl)}. Enter the key for the new address, or clear the field.`,
        this.id,
      );
    }
    // The endpoint can be typed by hand, so the protocol follows from it rather than from the preset.
    const flavour = /^https:\/\/api\.anthropic\.com(\/|$)/i.test(settings.baseUrl) ? "anthropic" : "openai-compatible";
    this.settings = { ...settings, flavour };
    storage.set(STORAGE, JSON.stringify(this.settings));
  }

  async isAvailable(): Promise<boolean> {
    return true;
  }

  isAuthenticated(): boolean {
    // A local Ollama server needs no key.
    return Boolean(this.settings.apiKey) || isLoopback(this.settings.baseUrl);
  }

  async login(): Promise<void> {
    if (!this.isAuthenticated()) {
      throw new ProviderError("Enter an API key and endpoint in Settings", this.id, false);
    }
  }

  logout(): void {
    this.settings = { ...this.settings, apiKey: "" };
    storage.remove(STORAGE);
  }

  async listModels(): Promise<ModelInfo[]> {
    if (this.settings.flavour === "anthropic") {
      return this.listAnthropicModels();
    }
    try {
      const response = await fetch(`${this.settings.baseUrl.replace(/\/$/, "")}/models`, {
        headers: this.settings.apiKey ? { Authorization: `Bearer ${this.settings.apiKey}` } : {},
      });
      if (!response.ok) throw new Error(String(response.status));
      const { data } = (await response.json()) as { data: { id: string }[] };
      const ids = new Set([this.settings.model, ...data.map((model) => model.id)].filter(Boolean));
      return [...ids].map((id) => ({ id, label: id, supportsTools: true }));
    } catch {
      // Many OpenAI-compatible servers do not expose /models; the configured
      // model id is still usable.
      return [{ id: this.settings.model, label: this.settings.model, supportsTools: true }];
    }
  }

  private async listAnthropicModels(): Promise<ModelInfo[]> {
    const response = await fetch(`${this.settings.baseUrl.replace(/\/$/, "")}/models?limit=100`, {
      headers: this.anthropicHeaders(),
    }).catch(() => null);
    if (response?.status === 401) throw new ProviderError("Anthropic did not accept this API key.", this.id, false);
    const body = response?.ok ? ((await response.json()) as { data?: { id: string; display_name?: string }[] }) : null;
    const models = (body?.data ?? []).map((model) => ({
      id: model.id,
      label: model.display_name ?? model.id,
      supportsTools: true,
    }));
    const configured = this.settings.model;
    if (configured && !models.some((model) => model.id === configured)) {
      models.unshift({ id: configured, label: configured, supportsTools: true });
    }
    return models;
  }

  private anthropicHeaders(): Record<string, string> {
    return {
      "x-api-key": this.settings.apiKey,
      "anthropic-version": "2023-06-01",
      // Required for browser-originated calls to the Anthropic API.
      "anthropic-dangerous-direct-browser-access": "true",
    };
  }

  async *chat(request: ChatRequest): AsyncGenerator<StreamEvent> {
    if (this.settings.flavour === "anthropic") {
      yield* this.streamAnthropic(request);
      return;
    }
    yield* streamChatCompletions(
      { baseUrl: this.settings.baseUrl, apiKey: this.settings.apiKey, providerId: this.id },
      request,
    );
  }

  private async *streamAnthropic(request: ChatRequest): AsyncGenerator<StreamEvent> {
    const system = request.messages
      .filter((message) => message.role === "system")
      .map((message) => message.content)
      .join("\n\n");

    const response = await fetch(`${this.settings.baseUrl.replace(/\/$/, "")}/messages`, {
      method: "POST",
      signal: request.signal,
      headers: {
        "Content-Type": "application/json",
        ...this.anthropicHeaders(),
      },
      body: JSON.stringify({
        model: request.model,
        system: system || undefined,
        // Current models think before answering, and that counts here too.
        max_tokens: request.maxTokens ?? 16000,
        stream: true,
        tools: request.tools?.map((tool) => ({
          name: tool.name,
          description: tool.description,
          input_schema: tool.parameters,
        })),
        messages: toAnthropicMessages(request.messages),
      }),
    });

    if (!response.ok || !response.body) {
      throw new ProviderError(
        `Anthropic API error ${response.status}: ${(await response.text().catch(() => "")).slice(0, 300)}`,
        this.id,
        response.status !== 401,
      );
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const blocks = new Map<number, { block: any; json: string }>();
    let buffer = "";
    let finishReason = "stop";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        let event: any;
        try {
          event = JSON.parse(line.slice(5).trim());
        } catch {
          continue;
        }

        if (event.type === "error") {
          throw new ProviderError(`Anthropic API error: ${event.error?.message ?? "the stream failed"}`, this.id);
        }
        if (event.type === "content_block_start") {
          blocks.set(event.index, { block: { ...event.content_block }, json: "" });
        } else if (event.type === "content_block_delta") {
          const entry = blocks.get(event.index);
          if (!entry) continue;
          const delta = event.delta ?? {};
          if (delta.type === "text_delta") {
            entry.block.text = (entry.block.text ?? "") + delta.text;
            yield { type: "text", delta: delta.text };
          } else if (delta.type === "input_json_delta") entry.json += delta.partial_json;
          else if (delta.type === "thinking_delta") entry.block.thinking = (entry.block.thinking ?? "") + delta.thinking;
          else if (delta.type === "signature_delta") entry.block.signature = delta.signature;
        } else if (event.type === "message_delta" && event.delta?.stop_reason) {
          finishReason = event.delta.stop_reason;
        }
      }
    }

    const raw: unknown[] = [];
    for (const { block, json } of blocks.values()) {
      if (block.type === "tool_use") {
        const call: ToolCall = { id: block.id, name: block.name, arguments: json || "{}" };
        raw.push({ ...block, input: safeParse(call.arguments) });
        yield { type: "tool_call", call };
      } else if (block.type !== "text" || block.text) raw.push(block);
    }
    if (raw.length) yield { type: "raw", blocks: raw };
    yield { type: "done", finishReason };
  }
}

/** Anthropic uses content blocks rather than OpenAI's flat tool message role. */
export function toAnthropicMessages(messages: ChatMessage[]): unknown[] {
  const out: { role: string; content: unknown }[] = [];
  for (const message of messages) {
    if (message.role === "system") continue;

    if (message.role === "tool") {
      const result = { type: "tool_result", tool_use_id: message.toolCallId, content: message.content };
      // Results of parallel calls belong together in one message.
      const last = out.at(-1);
      if (last?.role === "user" && Array.isArray(last.content)) last.content.push(result);
      else out.push({ role: "user", content: [result] });
      continue;
    }

    if (message.role === "assistant" && message.raw?.length) {
      out.push({ role: "assistant", content: message.raw });
      continue;
    }

    if (message.role === "assistant" && message.toolCalls?.length) {
      const content: unknown[] = [];
      if (message.content) content.push({ type: "text", text: message.content });
      for (const call of message.toolCalls) {
        content.push({
          type: "tool_use",
          id: call.id,
          name: call.name,
          input: safeParse(call.arguments),
        });
      }
      out.push({ role: "assistant", content });
      continue;
    }

    // An empty message, left by a cancelled answer, is rejected by the API.
    if (message.content) out.push({ role: message.role, content: message.content });
  }
  return out;
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

/** True for addresses that never leave this computer. */
function isLoopback(url: string): boolean {
  try {
    return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname);
  } catch {
    return false;
  }
}

function safeParse(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return {};
  }
}
