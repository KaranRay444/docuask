import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { loadConfig, type AppConfig } from "../src/config";
import { createProviders } from "../src/providers";
import { InMemoryRepositories } from "../src/repositories";
import { pdfReadErrorMessage } from "../src/services/ingestion";
import { SAMPLE_DOCUMENT_NAME, SAMPLE_PAGES, SAMPLE_QUESTIONS } from "../src/services/sample";

async function makePdf(pages: string[][]): Promise<Buffer> {
  const { PDFDocument, StandardFonts } = await import("pdf-lib");
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const lines of pages) {
    const page = doc.addPage([612, 842]);
    lines.forEach((line, i) => page.drawText(line, { x: 50, y: 800 - i * 18, size: 12, font }));
  }
  return Buffer.from(await doc.save());
}

function testApp(overrides: Partial<AppConfig> = {}) {
  const cfg: AppConfig = {
    ...loadConfig({ JWT_SECRET: "test-secret" }),
    ...overrides,
  };
  return createApp({ cfg, repos: new InMemoryRepositories(), providers: createProviders(cfg) });
}

async function signup(app: ReturnType<typeof testApp>, email = "owner@example.com") {
  const res = await request(app)
    .post("/api/auth/signup")
    .send({ email, password: "password-123", workspaceName: "Test Co" });
  expect(res.status).toBe(201);
  return res.body.token as string;
}

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

describe("sample handbook", () => {
  it("adds in one click, answers with citations, and is idempotent", async () => {
    const app = testApp();
    const token = await signup(app);

    const first = await request(app).post("/api/documents/sample").set(auth(token)).send({});
    expect(first.status).toBe(201);
    expect(first.body.created).toBe(true);
    expect(first.body.document.name).toBe(SAMPLE_DOCUMENT_NAME);
    expect(first.body.document.source).toBe("sample");
    expect(first.body.document.status).toBe("ready");
    expect(first.body.document.pageCount).toBe(SAMPLE_PAGES.length);
    expect(first.body.document.sizeBytes).toBeGreaterThan(0);
    expect(first.body.suggestedQuestions).toEqual(SAMPLE_QUESTIONS);

    const again = await request(app).post("/api/documents/sample").set(auth(token)).send({});
    expect(again.status).toBe(200);
    expect(again.body.created).toBe(false);
    expect(again.body.document.id).toBe(first.body.document.id);

    const list = await request(app).get("/api/documents").set(auth(token));
    expect(list.body.documents).toHaveLength(1);

    const ask = await request(app)
      .post("/api/ask")
      .set(auth(token))
      .send({ question: "What time does the kitchen take the last order?" });
    expect(ask.status).toBe(200);
    expect(ask.body.generated).toBe(true);
    expect(ask.body.citations.length).toBeGreaterThan(0);
    expect(ask.body.citations[0].documentName).toBe(SAMPLE_DOCUMENT_NAME);
    expect(ask.body.citations[0].pageNumber).toBe(1);

    const refusal = await request(app)
      .post("/api/ask")
      .set(auth(token))
      .send({ question: "Explain quantum entanglement in physics" });
    expect(refusal.body.generated).toBe(false);
    expect(refusal.body.citations).toEqual([]);
  });

  it("is per-workspace and deletable, then re-addable", async () => {
    const app = testApp();
    const tokenA = await signup(app, "a@example.com");
    const tokenB = await signup(app, "b@example.com");
    const added = await request(app).post("/api/documents/sample").set(auth(tokenA)).send({});
    const listB = await request(app).get("/api/documents").set(auth(tokenB));
    expect(listB.body.documents).toEqual([]);

    const del = await request(app)
      .delete(`/api/documents/${added.body.document.id}`)
      .set(auth(tokenA));
    expect(del.status).toBe(204);
    const readded = await request(app).post("/api/documents/sample").set(auth(tokenA)).send({});
    expect(readded.status).toBe(201);
    expect(readded.body.created).toBe(true);
  });

  it("requires auth", async () => {
    const res = await request(testApp()).post("/api/documents/sample").send({});
    expect(res.status).toBe(401);
  });
});

describe("ingestion errors and limits", () => {
  it("rejects a corrupt PDF with a clear message and records a failed document", async () => {
    const app = testApp();
    const token = await signup(app);
    const res = await request(app)
      .post("/api/documents")
      .set(auth(token))
      .attach("file", Buffer.from("%PDF-1.4 this is not really a pdf at all"), {
        filename: "broken.pdf",
        contentType: "application/pdf",
      });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/could not read|not a pdf/i);
    const list = await request(app).get("/api/documents").set(auth(token));
    expect(list.body.documents).toHaveLength(1);
    expect(list.body.documents[0].status).toBe("failed");
    expect(list.body.documents[0].error).toBeTruthy();
    expect(list.body.documents[0].sizeBytes).toBeGreaterThan(0);
  });

  it("rejects a renamed non-PDF and an empty/scanned PDF distinctly", async () => {
    const app = testApp();
    const token = await signup(app);
    const renamed = await request(app)
      .post("/api/documents")
      .set(auth(token))
      .attach("file", Buffer.from("plain text pretending to be a pdf"), {
        filename: "notes.pdf",
        contentType: "application/pdf",
      });
    expect(renamed.status).toBe(400);
    expect(renamed.body.error.message).toMatch(/not a PDF/i);

    const blank = await makePdf([[]]);
    const empty = await request(app)
      .post("/api/documents")
      .set(auth(token))
      .attach("file", blank, { filename: "blank.pdf", contentType: "application/pdf" });
    expect(empty.status).toBe(400);
    expect(empty.body.error.message).toMatch(/no readable text/i);
  });

  it("maps password-protected parser errors to an actionable message", () => {
    expect(pdfReadErrorMessage(new Error("No password given"))).toMatch(/password-protected/i);
    expect(pdfReadErrorMessage(new Error("Invalid PDF structure"))).toMatch(/corrupt/i);
  });

  it("enforces the upload size limit with 413, not 500", async () => {
    const app = testApp({ maxUploadBytes: 200 });
    const token = await signup(app);
    const pdf = await makePdf([["A real PDF that is definitely larger than two hundred bytes."]]);
    const res = await request(app)
      .post("/api/documents")
      .set(auth(token))
      .attach("file", pdf, { filename: "big.pdf", contentType: "application/pdf" });
    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe("file_too_large");
    expect(res.body.error.message).toMatch(/larger than/i);
  });

  it("enforces the page limit with a clear message", async () => {
    const app = testApp({ maxPdfPages: 1 });
    const token = await signup(app);
    const pdf = await makePdf([["Page one text."], ["Page two text."]]);
    const res = await request(app)
      .post("/api/documents")
      .set(auth(token))
      .attach("file", pdf, { filename: "two-pages.pdf", contentType: "application/pdf" });
    expect(res.status).toBe(413);
    expect(res.body.error.message).toMatch(/2 pages, over the 1-page limit/i);
    const list = await request(app).get("/api/documents").set(auth(token));
    expect(list.body.documents[0].status).toBe("failed");
  });

  it("enforces the per-workspace document limit", async () => {
    const app = testApp({ maxDocumentsPerWorkspace: 1 });
    const token = await signup(app);
    await request(app).post("/api/documents/sample").set(auth(token)).send({});
    const pdf = await makePdf([["Another document with some text."]]);
    const res = await request(app)
      .post("/api/documents")
      .set(auth(token))
      .attach("file", pdf, { filename: "extra.pdf", contentType: "application/pdf" });
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/limit 1/i);
  });
});

describe("usage, limits and account management", () => {
  it("usage endpoint reports limits and document counts", async () => {
    const app = testApp();
    const token = await signup(app);
    await request(app).post("/api/documents/sample").set(auth(token)).send({});
    const res = await request(app).get("/api/ask/usage").set(auth(token));
    expect(res.status).toBe(200);
    expect(res.body.limits.maxUploadMb).toBe(10);
    expect(res.body.limits.maxPdfPages).toBe(100);
    expect(res.body.limits.maxDocumentsPerWorkspace).toBe(50);
    expect(res.body.documents.total).toBe(1);
    expect(res.body.documents.ready).toBe(1);
    expect(res.body.documents.pages).toBe(SAMPLE_PAGES.length);
    expect(res.body.documents.sections).toBeGreaterThan(0);
  });

  it("renames the workspace and deletes the account with password confirmation", async () => {
    const app = testApp();
    const token = await signup(app);
    await request(app).post("/api/documents/sample").set(auth(token)).send({});

    const renamed = await request(app)
      .patch("/api/auth/workspace")
      .set(auth(token))
      .send({ name: "Sunrise Cafe" });
    expect(renamed.status).toBe(200);
    expect(renamed.body.workspace.name).toBe("Sunrise Cafe");

    const wrong = await request(app)
      .delete("/api/auth/me")
      .set(auth(token))
      .send({ password: "not-the-password" });
    expect(wrong.status).toBe(401);

    const deleted = await request(app)
      .delete("/api/auth/me")
      .set(auth(token))
      .send({ password: "password-123" });
    expect(deleted.status).toBe(204);

    const login = await request(app)
      .post("/api/auth/login")
      .send({ email: "owner@example.com", password: "password-123" });
    expect(login.status).toBe(401);
  });

  it("health exposes public limits", async () => {
    const res = await request(testApp()).get("/health");
    expect(res.body.limits.maxUploadMb).toBe(10);
    expect(res.body.limits.maxPdfPages).toBe(100);
  });
});

describe("landing and settings UI", () => {
  it("ships landing, sample and settings views in the SPA bundle", async () => {
    const js = await request(testApp()).get("/app.js");
    expect(js.status).toBe(200);
    for (const marker of [
      "renderLanding",
      "Try it with the sample handbook",
      "/api/documents/sample",
      "renderSettings",
      "Delete account",
      "Add sample handbook",
    ]) {
      expect(js.text).toContain(marker);
    }
    const css = await request(testApp()).get("/styles.css");
    expect(css.text).toContain(".landing");
    expect(css.text).toContain(".sample-card");
  });
});

describe("model refusal citations", () => {
  it("strips citations when the model returns the fixed refusal", async () => {
    const cfg = loadConfig({ JWT_SECRET: "test-secret" });
    const providers = createProviders(cfg);
    providers.generation = {
      name: "stub",
      generate: async () => ({
        text: "This is not covered in the uploaded documents.",
        inputTokens: 10,
        outputTokens: 5,
      }),
    } as typeof providers.generation;
    const app = createApp({ cfg, repos: new InMemoryRepositories(), providers });
    const token = await signup(app);
    await request(app).post("/api/documents/sample").set(auth(token)).send({});
    const res = await request(app)
      .post("/api/ask")
      .set(auth(token))
      .send({ question: "What time does the kitchen take the last order?" });
    expect(res.body.answer).toBe("This is not covered in the uploaded documents.");
    expect(res.body.citations).toEqual([]);
  });
});
