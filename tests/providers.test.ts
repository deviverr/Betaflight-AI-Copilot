import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ByokProvider, toAnthropicMessages } from "../src/ai/providers/byok";
import { PuterProvider } from "../src/ai/providers/puter";
import type { AiProvider, StreamEvent } from "../src/ai/types";
import { storage } from "../src/core/storage";

const KEY = "test-key-not-real";

/** Answers every request with the given server-sent events and records what was asked. */
function serve(events: unknown[]): { url: string; init: RequestInit }[] {
  const requests: { url: string; init: RequestInit }[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    requests.push({ url, init });
    return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
  });
  return requests;
}

async function ask(provider: AiProvider): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of provider.chat({ model: "m", messages: [{ role: "user", content: "hi" }] })) {
    events.push(event);
  }
  return events;
}

beforeEach(() => storage.remove("bf-copilot.byok"));
afterEach(() => {
  vi.unstubAllGlobals();
  delete window.puter;
});

describe("your own key", () => {
  const settings = { flavour: "anthropic" as const, baseUrl: "https://api.anthropic.com/v1", apiKey: KEY, model: "m" };

  it("speaks the protocol of the endpoint, also when it was typed by hand", async () => {
    const provider = new ByokProvider();
    provider.save({ ...settings, baseUrl: "https://llm.example.com/v1" });
    const requests = serve([{ choices: [{ delta: { content: "hello" }, finish_reason: "stop" }] }]);
    expect(await ask(provider)).toContainEqual({ type: "text", delta: "hello" });
    expect(requests.map((request) => request.url)).toEqual(["https://llm.example.com/v1/chat/completions"]);
  });

  it("does not take a look-alike host for Anthropic", () => {
    const provider = new ByokProvider();
    provider.save({ ...settings, baseUrl: "https://api.anthropic.com.example.com/v1" });
    expect(provider.settings.flavour).toBe("openai-compatible");
  });

  it("refuses to send a key over plain HTTP, except to this computer", () => {
    const provider = new ByokProvider();
    expect(() => provider.save({ ...settings, baseUrl: "http://llm.example.com/v1" })).toThrow(/https/);
    expect(() => provider.save({ ...settings, baseUrl: "http://localhost.example.com/v1" })).toThrow(/https/);
    expect(() => provider.save({ ...settings, baseUrl: "http://localhost:11434/v1" })).not.toThrow();
  });

  it("does not send a stored key to another address", () => {
    const provider = new ByokProvider();
    provider.save(settings);
    expect(() => provider.save({ ...settings, baseUrl: "https://llm.example.com/v1" })).toThrow(/belongs to https:\/\/api\.anthropic\.com/);
    expect(provider.settings.baseUrl).toBe(settings.baseUrl);
    expect(() => provider.save({ ...settings, baseUrl: "https://llm.example.com/v1", apiKey: "another" })).not.toThrow();
  });

  it("forgets the key", () => {
    const provider = new ByokProvider();
    provider.save(settings);
    provider.logout();
    expect(provider.settings.apiKey).toBe("");
    expect(new ByokProvider().settings.apiKey).toBe("");
  });

  it("returns Claude's thinking unchanged together with the tool call", async () => {
    const provider = new ByokProvider();
    provider.save(settings);
    const requests = serve([
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hm" } },
      { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig" } },
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t1", name: "run_cli", input: {} } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"command":' } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"status"}' } },
      { type: "message_delta", delta: { stop_reason: "tool_use" } },
    ]);
    const events = await ask(provider);
    const call = { id: "t1", name: "run_cli", arguments: '{"command":"status"}' };
    expect(events).toContainEqual({ type: "tool_call", call });

    const raw = events.flatMap((event) => (event.type === "raw" ? event.blocks : []));
    expect(raw).toEqual([
      { type: "thinking", thinking: "hm", signature: "sig" },
      { type: "tool_use", id: "t1", name: "run_cli", input: { command: "status" } },
    ]);
    expect(
      toAnthropicMessages([
        { role: "assistant", content: "", toolCalls: [call], raw },
        { role: "tool", toolCallId: "t1", content: "ok" },
      ]),
    ).toEqual([
      { role: "assistant", content: raw },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
    ]);

    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe("https://api.anthropic.com/v1/messages");
    const body = JSON.parse(String(requests[0].init.body));
    expect(body).not.toHaveProperty("temperature");
  });
});

describe("Puter", () => {
  it("loads nothing from Puter before the user signs in", async () => {
    const provider = new PuterProvider();
    await provider.isAvailable();
    await provider.prepare();
    expect(document.querySelector('script[src*="puter"]')).toBeNull();
  });

  it("understands the tool calls Puter streams", async () => {
    window.puter = {
      ai: {
        chat: async function () {
          return (async function* () {
            yield { type: "text", text: "Reading. " };
            yield { type: "tool_use", id: "p1", name: "run_cli", input: { command: "status" } };
          })();
        },
      },
    };
    expect(await ask(new PuterProvider())).toEqual([
      { type: "text", delta: "Reading. " },
      { type: "tool_call", call: { id: "p1", name: "run_cli", arguments: '{"command":"status"}' } },
      { type: "done", finishReason: "tool_calls" },
    ]);
  });
});
