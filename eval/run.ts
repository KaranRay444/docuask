import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { createProviders } from "../src/providers";
import { InMemoryRepositories } from "../src/repositories";
import { ingestDocument } from "../src/services/ingestion";

/**
 * Retrieval eval: ingest the sample corpus, then check that for each
 * question the expected document appears in the top-k retrieved chunks.
 * This measures retrieval quality (the part that decides whether the model
 * even sees the right context), independent of generation.
 *
 * Runs with the fake provider when no GEMINI_API_KEY is set, so it works
 * offline as a smoke test; with a key it measures real embeddings.
 * Usage: npm run eval
 */

interface SampleDoc {
  name: string;
  pages: string[];
}
interface EvalQuestion {
  question: string;
  expectedDocument: string;
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  const providers = createProviders(cfg);
  const repos = new InMemoryRepositories();
  const workspaceId = "eval-workspace";

  const docs = JSON.parse(
    readFileSync(join(__dirname, "sample-docs.json"), "utf8"),
  ) as SampleDoc[];
  const questions = JSON.parse(
    readFileSync(join(__dirname, "questions.json"), "utf8"),
  ) as EvalQuestion[];

  for (const doc of docs) {
    const created = await repos.createDocument(workspaceId, doc.name);
    await ingestDocument(
      repos,
      providers,
      cfg,
      workspaceId,
      created,
      doc.pages.map((text, i) => ({ pageNumber: i + 1, text })),
    );
  }

  console.log(
    `Eval: ${questions.length} questions, top-${cfg.askTopK}, provider=${providers.embeddings.name}` +
      (providers.live ? "" : " (fake — smoke run only)"),
  );

  let hits = 0;
  let top1 = 0;
  for (const { question, expectedDocument } of questions) {
    const [embedding] = await providers.embeddings.embed([question]);
    const results = await repos.searchChunks(workspaceId, embedding, cfg.askTopK);
    const hit = results.some((r) => r.documentName === expectedDocument);
    const isTop1 = results[0]?.documentName === expectedDocument;
    if (hit) hits += 1;
    if (isTop1) top1 += 1;
    console.log(
      `${hit ? "PASS" : "FAIL"}  expected=${expectedDocument}  got=[${results
        .map((r) => r.documentName)
        .join(", ")}]  q="${question}"`,
    );
  }

  const pct = (n: number) => `${((n / questions.length) * 100).toFixed(0)}%`;
  console.log(`\nRetrieval hit@${cfg.askTopK}: ${hits}/${questions.length} (${pct(hits)})`);
  console.log(`Top-1 accuracy:        ${top1}/${questions.length} (${pct(top1)})`);
}

main().catch((err) => {
  console.error("Eval failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
