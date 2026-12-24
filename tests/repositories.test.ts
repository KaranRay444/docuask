import { describe, expect, it } from "vitest";
import { FakeEmbeddingProvider } from "../src/providers/fake";
import {
  buildChunkSearchQuery,
  buildDeleteDocumentQuery,
  buildGetDocumentQuery,
  buildListDocumentsQuery,
  InMemoryRepositories,
} from "../src/repositories";

describe("SQL builders enforce tenant isolation", () => {
  it("chunk search filters on workspace for both chunks and documents", () => {
    const { text, params } = buildChunkSearchQuery("ws-1", [0.1, 0.2], 5);
    expect(text).toContain("c.workspace_id = $1");
    expect(text).toContain("d.workspace_id = $1");
    expect(params[0]).toBe("ws-1");
    expect(params[1]).toBe("[0.1,0.2]");
    expect(params[2]).toBe(5);
  });

  it("document queries all carry the workspace filter", () => {
    expect(buildListDocumentsQuery("ws-1").text).toContain("workspace_id = $1");
    expect(buildGetDocumentQuery("ws-1", "doc-1").text).toContain("workspace_id = $1");
    expect(buildDeleteDocumentQuery("ws-1", "doc-1").text).toContain("workspace_id = $1");
    expect(buildGetDocumentQuery("ws-1", "doc-1").params).toEqual(["ws-1", "doc-1"]);
  });
});

describe("InMemoryRepositories tenant isolation", () => {
  it("never returns another workspace's documents or chunks", async () => {
    const repos = new InMemoryRepositories();
    const embeddings = new FakeEmbeddingProvider(64);

    const docA = await repos.createDocument("ws-a", "a.pdf");
    await repos.updateDocumentStatus("ws-a", docA.id, "ready", { chunkCount: 1 });
    const [vecA] = await embeddings.embed(["refund policy for workspace a"]);
    await repos.replaceChunks("ws-a", docA.id, [
      { chunkIndex: 0, pageNumber: 1, content: "refund policy for workspace a", embedding: vecA },
    ]);

    const docB = await repos.createDocument("ws-b", "b.pdf");
    await repos.updateDocumentStatus("ws-b", docB.id, "ready", { chunkCount: 1 });
    const [vecB] = await embeddings.embed(["refund policy for workspace b"]);
    await repos.replaceChunks("ws-b", docB.id, [
      { chunkIndex: 0, pageNumber: 1, content: "refund policy for workspace b", embedding: vecB },
    ]);

    const [queryVec] = await embeddings.embed(["refund policy"]);
    const resultsA = await repos.searchChunks("ws-a", queryVec, 5);
    expect(resultsA).toHaveLength(1);
    expect(resultsA[0].documentName).toBe("a.pdf");

    expect(await repos.listDocuments("ws-a")).toHaveLength(1);
    expect(await repos.getDocument("ws-a", docB.id)).toBeNull();
    expect(await repos.deleteDocument("ws-a", docB.id)).toBe(false);
    // B's document is untouched by A's delete attempt.
    expect(await repos.getDocument("ws-b", docB.id)).not.toBeNull();
  });

  it("only searches chunks from ready documents", async () => {
    const repos = new InMemoryRepositories();
    const embeddings = new FakeEmbeddingProvider(64);
    const doc = await repos.createDocument("ws-a", "pending.pdf");
    const [vec] = await embeddings.embed(["some content here"]);
    await repos.replaceChunks("ws-a", doc.id, [
      { chunkIndex: 0, pageNumber: 1, content: "some content here", embedding: vec },
    ]);
    const [queryVec] = await embeddings.embed(["some content"]);
    expect(await repos.searchChunks("ws-a", queryVec, 5)).toHaveLength(0);

    await repos.updateDocumentStatus("ws-a", doc.id, "ready");
    expect(await repos.searchChunks("ws-a", queryVec, 5)).toHaveLength(1);
  });

  it("tracks daily usage per workspace", async () => {
    const repos = new InMemoryRepositories();
    await repos.recordUsage("ws-a", 100, 20);
    await repos.recordUsage("ws-a", 50, null);
    await repos.recordUsage("ws-b", 10, 5);
    const usageA = await repos.getUsageToday("ws-a");
    expect(usageA.askCalls).toBe(2);
    expect(usageA.inputTokens).toBe(150);
    expect(usageA.outputTokens).toBe(20);
    expect((await repos.getUsageToday("ws-b")).askCalls).toBe(1);
  });
});
