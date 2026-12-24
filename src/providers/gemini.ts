import { serviceUnavailable } from "../errors";
import type { EmbeddingProvider, GenerationProvider, GenerationResult } from "./types";

const API_BASE = "https://generativelanguage.googleapis.com/v1beta";

/**
 * Gemini implementations behind the provider interfaces.
 * The API key comes from the environment only (see config.ts) and is sent
 * as a header, never in the URL, so it cannot leak into logs via query strings.
 *
 * Generation uses the Interactions API:
 *   POST /v1beta/interactions
 *   headers: Content-Type: application/json, x-goog-api-key: <key>
 *   body: { "model": <GEMINI_MODEL>, "input": "<prompt>" }
 * Embeddings use batchEmbedContents.
 */

export interface InteractionsRequest {
  url: string;
  init: {
    method: "POST";
    headers: Record<string, string>;
    body: string;
  };
}

/** Pure request construction so tests can assert the exact wire format. */
export function buildInteractionsRequest(
  apiKey: string,
  model: string,
  prompt: string,
): InteractionsRequest {
  return {
    url: `${API_BASE}/interactions`,
    init: {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify({ model, input: prompt }),
    },
  };
}

interface InteractionsResponseShape {
  output_text?: unknown;
  steps?: {
    type?: unknown;
    content?: { type?: unknown; text?: unknown }[];
  }[];
  outputs?: { type?: unknown; text?: unknown }[];
  output?: { type?: unknown; text?: unknown }[];
  candidates?: { content?: { parts?: { text?: unknown }[] } }[];
  usage?: {
    total_input_tokens?: unknown;
    total_output_tokens?: unknown;
    input_tokens?: unknown;
    output_tokens?: unknown;
  };
  usageMetadata?: { promptTokenCount?: unknown; candidatesTokenCount?: unknown };
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function textFromOutputs(items: { text?: unknown }[] | undefined): string {
  if (!Array.isArray(items)) return "";
  return items
    .map((item) => (typeof item?.text === "string" ? item.text : ""))
    .join("")
    .trim();
}

function textFromSteps(steps: InteractionsResponseShape["steps"]): string {
  if (!Array.isArray(steps)) return "";
  return steps
    .filter((step) => step?.type === "model_output")
    .flatMap((step) => (Array.isArray(step.content) ? step.content : []))
    .filter((item) => item?.type === "text" && typeof item.text === "string")
    .map((item) => item.text as string)
    .join("")
    .trim();
}

/**
 * Defensive response parsing. The Interactions API returns the turn as a
 * `steps[]` timeline; generated text lives in `model_output` steps under
 * `content[]` items of type `text` (thought steps are ignored), with token
 * counts under `usage`. We also accept an `output_text` convenience field,
 * an `outputs[]` list, and the older generateContent `candidates` shape, so
 * a response-format change degrades to a clear error instead of a crash or
 * an empty answer.
 */
export function parseInteractionsResponse(data: unknown): GenerationResult {
  if (!data || typeof data !== "object") {
    throw new Error("Gemini Interactions API returned an unexpected response shape");
  }
  const body = data as InteractionsResponseShape;

  let text = "";
  if (typeof body.output_text === "string") text = body.output_text.trim();
  if (!text) text = textFromSteps(body.steps);
  if (!text) text = textFromOutputs(body.outputs);
  if (!text) text = textFromOutputs(body.output);
  if (!text && Array.isArray(body.candidates)) {
    text = (body.candidates[0]?.content?.parts ?? [])
      .map((part) => (typeof part?.text === "string" ? part.text : ""))
      .join("")
      .trim();
  }
  if (!text) {
    throw new Error("Gemini Interactions API response contained no output text");
  }

  return {
    text,
    inputTokens:
      asNumber(body.usage?.total_input_tokens) ??
      asNumber(body.usage?.input_tokens) ??
      asNumber(body.usageMetadata?.promptTokenCount),
    outputTokens:
      asNumber(body.usage?.total_output_tokens) ??
      asNumber(body.usage?.output_tokens) ??
      asNumber(body.usageMetadata?.candidatesTokenCount),
  };
}

type SleepFn = (ms: number) => Promise<void>;
const defaultSleep: SleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Upstream Gemini overload (429/503 "high demand") is transient, so retry
 * a couple of times with backoff before giving up. A persistent overload
 * surfaces as a clean 503 service_unavailable, not a 500. Non-retryable
 * statuses keep the plain status error. Response bodies are never echoed:
 * they can contain request details.
 */
async function fetchWithRetry(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  label: string,
  sleepFn: SleepFn,
): Promise<Response> {
  const delaysMs = [1_000, 3_000];
  for (let attempt = 0; ; attempt++) {
    let response: Response;
    try {
      response = await fetchFn(url, init);
    } catch {
      if (attempt < delaysMs.length) {
        await sleepFn(delaysMs[attempt]);
        continue;
      }
      throw serviceUnavailable(`${label} request failed (network error)`);
    }
    if (response.ok) return response;
    const retryable = response.status === 429 || response.status === 503;
    if (retryable && attempt < delaysMs.length) {
      await sleepFn(delaysMs[attempt]);
      continue;
    }
    if (retryable) {
      throw serviceUnavailable(
        `${label} is temporarily unavailable (upstream status ${response.status}). Please retry in a minute.`,
      );
    }
    throw new Error(`${label} request failed with status ${response.status}`);
  }
}

export class GeminiGenerationProvider implements GenerationProvider {
  readonly name = "gemini";
  constructor(
    private readonly apiKey: string,
    private readonly model: string,
    private readonly fetchFn: typeof fetch = fetch,
    private readonly sleepFn: SleepFn = defaultSleep,
  ) {}

  async generate(prompt: string): Promise<GenerationResult> {
    const { url, init } = buildInteractionsRequest(this.apiKey, this.model, prompt);
    const response = await fetchWithRetry(
      this.fetchFn,
      url,
      init,
      "Gemini Interactions API",
      this.sleepFn,
    );
    let data: unknown;
    try {
      data = await response.json();
    } catch {
      throw new Error("Gemini Interactions API returned a non-JSON response");
    }
    return parseInteractionsResponse(data);
  }
}

export class GeminiEmbeddingProvider implements EmbeddingProvider {
  readonly name = "gemini";
  constructor(
    private readonly apiKey: string,
    private readonly model: string,
    readonly dimensions: number,
    private readonly fetchFn: typeof fetch = fetch,
    private readonly sleepFn: SleepFn = defaultSleep,
  ) {}

  async embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const response = await fetchWithRetry(
      this.fetchFn,
      `${API_BASE}/models/${this.model}:batchEmbedContents`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": this.apiKey },
        body: JSON.stringify({
          requests: texts.map((text) => ({
            model: `models/${this.model}`,
            content: { parts: [{ text }] },
            outputDimensionality: this.dimensions,
          })),
        }),
      },
      "Gemini embedding",
      this.sleepFn,
    );
    const data = (await response.json().catch(() => null)) as {
      embeddings?: { values?: unknown }[];
    } | null;
    if (!data?.embeddings || data.embeddings.length !== texts.length) {
      throw new Error("Gemini embedding response did not match the request size");
    }
    return data.embeddings.map((embedding) => {
      if (!Array.isArray(embedding.values) || embedding.values.length !== this.dimensions) {
        throw new Error("Gemini embedding response had an unexpected dimension");
      }
      return embedding.values as number[];
    });
  }
}
