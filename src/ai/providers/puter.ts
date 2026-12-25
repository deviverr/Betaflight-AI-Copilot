/**
 * Puter.js — the zero-setup path.
 *
 * Puter runs on a user-pays model: the visitor signs in with their own Puter
 * account and their usage is billed to them, so this app ships no API key and
 * has no backend. Good default for someone who just wants to start talking to
 * their quad.
 */
import type { AiProvider, ChatRequest, ModelInfo, StreamEvent, ToolCall } from "../types";
import { ProviderError } from "../types";
import { toWireMessages, toWireTools } from "../openaiCompat";
import { storage } from "../../core/storage";

const SCRIPT_URL = "https://js.puter.com/v2/";

declare global {
  interface Window {
    puter?: any;
  }
}

let scriptPromise: Promise<void> | null = null;

function loadPuter(): Promise<void> {
  if (window.puter) return Promise.resolve();
  if (scriptPromise) return scriptPromise;
  scriptPromise = new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = SCRIPT_URL;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => {
      scriptPromise = null; // Let the next attempt try again.
      reject(new Error("Could not load js.puter.com"));
    };
    document.head.appendChild(script);
  });
  return scriptPromise;
}

/** Shown first, and used when the live list cannot be loaded. */
const PREFERRED = ["claude-sonnet-5-6", "claude-opus-5-6", "claude-haiku-5-5", "gpt-6.2-sol", "gpt-6-luna", "gemini-4-argon"];

/** Remembers that this browser uses Puter, so its script is not loaded for anyone else. */
const USED_STORAGE = "bf-copilot.puter.used";

export class PuterProvider implements AiProvider {
  readonly id = "puter";
  readonly label = "Puter (no API key)";
  readonly description =
    "Sign in with a Puter account and use Claude, GPT or Gemini with no API key. " +
    "Usage is billed to your Puter account, not to this app.";
  readonly requiresLogin = true;

  /** Does not load Puter's script to find out: that is a third party, and the user has not chosen it yet. */
  async isAvailable(): Promise<boolean> {
    return true;
  }

  async prepare(): Promise<void> {
    if (storage.get(USED_STORAGE)) await loadPuter().catch(() => {});
  }

  isAuthenticated(): boolean {
    return Boolean(window.puter?.auth?.isSignedIn?.());
  }

  async login(): Promise<void> {
    await loadPuter();
    if (!window.puter?.auth) throw new ProviderError("Puter.js did not load", this.id);
    await window.puter.auth.signIn();
    storage.set(USED_STORAGE, "1");
  }

  logout(): void {
    window.puter?.auth?.signOut?.();
    storage.remove(USED_STORAGE);
  }

  async listModels(): Promise<ModelInfo[]> {
    try {
      const live = (await window.puter.ai.listModels()) as { id: string; name?: string; tool_call?: boolean }[];
      const rank = (id: string) => (PREFERRED.includes(id) ? PREFERRED.indexOf(id) : PREFERRED.length);
      const models = [...new Map(live.map((model) => [model.id, model])).values()]
        .filter((model) => model.tool_call === true)
        .map((model) => ({ id: model.id, label: model.name ?? model.id, supportsTools: true }))
        .sort((a, b) => rank(a.id) - rank(b.id) || a.label.localeCompare(b.label));
      if (models.length) return models;
    } catch {
      // Fall back to the short list below.
    }
    return PREFERRED.map((id) => ({ id, label: id, supportsTools: true }));
  }

  async *chat(request: ChatRequest): AsyncGenerator<StreamEvent> {
    await loadPuter();
    if (!window.puter?.ai?.chat) throw new ProviderError("Puter.js is unavailable", this.id);

    let response: any;
    try {
      response = await window.puter.ai.chat(toWireMessages(request.messages), {
        model: request.model,
        stream: true,
        tools: toWireTools(request.tools),
      });
    } catch (error) {
      throw new ProviderError(
        `Puter refused the request: ${error instanceof Error ? error.message : String(error)}`,
        this.id,
      );
    }

    const pendingCalls = new Map<number, ToolCall>();

    // Puter streams typed parts: `text` with text, `tool_use` with a finished
    // call. Some models still arrive as OpenAI-style deltas.
    for await (const part of response) {
      if (request.signal?.aborted) break;
      if (part?.type === "error") {
        throw new ProviderError(`Puter: ${part.message ?? part.error?.message ?? "the stream failed"}`, this.id);
      }
      if (part?.type === "tool_use") {
        pendingCalls.set(pendingCalls.size, {
          id: part.id ?? "",
          name: part.name ?? "",
          arguments: typeof part.input === "string" ? part.input : JSON.stringify(part.input ?? {}),
        });
        continue;
      }

      const spoken = part?.type === undefined || part.type === "text";
      const text = typeof part === "string" ? part : spoken ? (part?.text ?? part?.delta?.content ?? "") : "";
      if (text) yield { type: "text", delta: text };

      const calls = part?.tool_calls ?? part?.delta?.tool_calls ?? [];
      for (const partial of calls) {
        const index = partial.index ?? pendingCalls.size;
        const existing = pendingCalls.get(index) ?? { id: "", name: "", arguments: "" };
        if (partial.id) existing.id = partial.id;
        if (partial.function?.name) existing.name += partial.function.name;
        if (partial.function?.arguments) existing.arguments += partial.function.arguments;
        pendingCalls.set(index, existing);
      }
    }

    for (const call of pendingCalls.values()) {
      if (!call.name) continue;
      yield {
        type: "tool_call",
        call: { ...call, id: call.id || `call_${Math.random().toString(36).slice(2)}`, arguments: call.arguments || "{}" },
      };
    }
    yield { type: "done", finishReason: pendingCalls.size ? "tool_calls" : "stop" };
  }
}
