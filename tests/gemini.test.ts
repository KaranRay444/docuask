import { describe, expect, it, vi } from "vitest";
import {
  buildInteractionsRequest,
  GeminiEmbeddingProvider,
  GeminiGenerationProvider,
  parseInteractionsResponse,
} from "../src/providers/gemini";

describe("buildInteractionsRequest", () => {
  it("builds the Interactions API request exactly as specified", () => {
    const { url, init } = buildInteractionsRequest(
      "test-key",
      "gemini-3-flash-preview",
      "Explain how AI works in a few words",
    );
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/interactions");
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({
      "Content-Type": "application/json",
      "x-goog-api-key": "test-key",
    });
    expect(JSON.parse(init.body)).toEqual({
      model: "gemini-3-flash-preview",
      input: "Explain how AI works in a few words",
    });
  });

  it("keeps the key in the header, never in the URL", () => {
    const { url } = buildInteractionsRequest("secret-key", "m", "p");
    expect(url).not.toContain("secret-key");
  });
});

describe("parseInteractionsResponse", () => {
  it("reads text and usage from the outputs/usage shape", () => {
    const result = parseInteractionsResponse({
      id: "int_123",
      model: "gemini-3-flash-preview",
      status: "completed",
      outputs: [{ type: "text", text: "Refunds take 5 to 7 business days [1]." }],
      usage: { total_input_tokens: 120, total_output_tokens: 18, total_tokens: 138 },
    });
    expect(result).toEqual({
      text: "Refunds take 5 to 7 business days [1].",
      inputTokens: 120,
      outputTokens: 18,
    });
  });

  it("reads text from model_output steps, ignoring thought steps", () => {
    const result = parseInteractionsResponse({
      id: "v1_abc",
      model: "gemini-3-flash-preview",
      status: "completed",
      steps: [
        { type: "thought", content: [{ type: "text", text: "internal reasoning" }] },
        {
          type: "model_output",
          content: [{ type: "text", text: "Refunds take 5 working days [1]." }],
        },
      ],
      usage: { total_input_tokens: 90, total_output_tokens: 12 },
    });
    expect(result.text).toBe("Refunds take 5 working days [1].");
    expect(result.inputTokens).toBe(90);
    expect(result.outputTokens).toBe(12);
  });

  it("accepts an output_text convenience field", () => {
    expect(parseInteractionsResponse({ output_text: "hello" }).text).toBe("hello");
  });

  it("falls back to the generateContent candidates shape", () => {
    const result = parseInteractionsResponse({
      candidates: [{ content: { parts: [{ text: "part one " }, { text: "part two" }] } }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4 },
    });
    expect(result.text).toBe("part one part two");
    expect(result.inputTokens).toBe(10);
    expect(result.outputTokens).toBe(4);
  });

  it("throws a clean error on unexpected shapes", () => {
    expect(() => parseInteractionsResponse(null)).toThrow(/unexpected response shape/);
    expect(() => parseInteractionsResponse({ outputs: [] })).toThrow(/no output text/);
    expect(() => parseInteractionsResponse("nope")).toThrow(/unexpected response shape/);
  });
});

describe("GeminiGenerationProvider", () => {
  it("posts to the Interactions API and parses the reply (mocked fetch)", async () => {
    const fetchFn = vi.fn(async () =>
      new Response(
        JSON.stringify({
          outputs: [{ type: "text", text: "answer" }],
          usage: { total_input_tokens: 5, total_output_tokens: 2 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const provider = new GeminiGenerationProvider("k", "gemini-3-flash-preview", fetchFn as never);
    const result = await provider.generate("prompt text");
    expect(result.text).toBe("answer");
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain("/v1beta/interactions");
    expect(JSON.parse(init.body as string)).toEqual({
      model: "gemini-3-flash-preview",
      input: "prompt text",
    });
  });

  it("turns non-2xx into a clean error without echoing the body", async () => {
    const fetchFn = vi.fn(async () => new Response("sensitive detail", { status: 400 }));
    const provider = new GeminiGenerationProvider("k", "m", fetchFn as never);
    await expect(provider.generate("p")).rejects.toThrow(/status 400/);
    await expect(provider.generate("p")).rejects.not.toThrow(/sensitive detail/);
  });

  it("turns network failures into a clean error", async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error("socket hang up");
    });
    const provider = new GeminiGenerationProvider("k", "m", fetchFn as never, async () => {});
    await expect(provider.generate("p")).rejects.toThrow(/network error/);
    expect(fetchFn).toHaveBeenCalledTimes(3); // retried before giving up
  });

  it("retries upstream 503 overload and then succeeds", async () => {
    let calls = 0;
    const fetchFn = vi.fn(async () => {
      calls++;
      if (calls < 3) return new Response("high demand", { status: 503 });
      return new Response(JSON.stringify({ outputs: [{ type: "text", text: "recovered" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    const provider = new GeminiGenerationProvider("k", "m", fetchFn as never, async () => {});
    const result = await provider.generate("p");
    expect(result.text).toBe("recovered");
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it("surfaces persistent 503 overload as service_unavailable, not a 500", async () => {
    const fetchFn = vi.fn(async () => new Response("high demand", { status: 503 }));
    const provider = new GeminiGenerationProvider("k", "m", fetchFn as never, async () => {});
    await expect(provider.generate("p")).rejects.toMatchObject({
      status: 503,
      code: "service_unavailable",
    });
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });
});

describe("GeminiEmbeddingProvider", () => {
  it("uses batchEmbedContents and validates dimensions (mocked fetch)", async () => {
    const fetchFn = vi.fn(async () =>
      new Response(
        JSON.stringify({ embeddings: [{ values: [0.1, 0.2] }, { values: [0.3, 0.4] }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const provider = new GeminiEmbeddingProvider("k", "text-embedding-004", 2, fetchFn as never);
    const vectors = await provider.embed(["one", "two"]);
    expect(vectors).toEqual([
      [0.1, 0.2],
      [0.3, 0.4],
    ]);
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain(":batchEmbedContents");
    const body = JSON.parse(init.body as string);
    expect(body.requests).toHaveLength(2);
    expect(body.requests[0].model).toBe("models/text-embedding-004");
  });

  it("rejects mismatched response sizes", async () => {
    const fetchFn = vi.fn(async () =>
      new Response(JSON.stringify({ embeddings: [{ values: [0.1, 0.2] }] }), { status: 200 }),
    );
    const provider = new GeminiEmbeddingProvider("k", "m", 2, fetchFn as never);
    await expect(provider.embed(["one", "two"])).rejects.toThrow(/did not match/);
  });
});
