import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { loadConfig } from "../src/config";
import { createProviders } from "../src/providers";
import { InMemoryRepositories } from "../src/repositories";

/** Build a real one-page PDF containing the given text lines. */
async function makePdf(lines: string[]): Promise<Buffer> {
  const { PDFDocument, StandardFonts } = await import("pdf-lib");
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 842]);
  lines.forEach((line, i) => {
    page.drawText(line, { x: 50, y: 800 - i * 18, size: 12, font });
  });
  return Buffer.from(await doc.save());
}

function testApp(overrides: Record<string, string> = {}) {
  const cfg = loadConfig({ JWT_SECRET: "test-secret", ...overrides });
  const repos = new InMemoryRepositories();
  const providers = createProviders(cfg); // no key -> fake provider
  return createApp({ cfg, repos, providers });
}

async function signup(app: ReturnType<typeof testApp>, email: string) {
  const res = await request(app)
    .post("/api/auth/signup")
    .send({ email, password: "password-123", workspaceName: "Test Co" });
  expect(res.status).toBe(201);
  return res.body.token as string;
}

describe("health", () => {
  it("answers without database or API key", async () => {
    const res = await request(testApp()).get("/health");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
    expect(res.body.ai).toContain("fake provider");
    expect(res.body.generationModel).toBe("gemini-3-flash-preview");
  });
});

describe("auth", () => {
  it("signs up, logs in, and rejects bad credentials uniformly", async () => {
    const app = testApp();
    await signup(app, "owner@example.com");

    const duplicate = await request(app)
      .post("/api/auth/signup")
      .send({ email: "owner@example.com", password: "password-123" });
    expect(duplicate.status).toBe(409);

    const wrongPassword = await request(app)
      .post("/api/auth/login")
      .send({ email: "owner@example.com", password: "wrong-password" });
    expect(wrongPassword.status).toBe(401);

    const unknownEmail = await request(app)
      .post("/api/auth/login")
      .send({ email: "nobody@example.com", password: "password-123" });
    expect(unknownEmail.status).toBe(401);
    expect(unknownEmail.body.error.message).toBe(wrongPassword.body.error.message);

    const login = await request(app)
      .post("/api/auth/login")
      .send({ email: "owner@example.com", password: "password-123" });
    expect(login.status).toBe(200);
    expect(login.body.token).toBeTruthy();
  });

  it("rejects unauthenticated document access", async () => {
    const res = await request(testApp()).get("/api/documents");
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("unauthorized");
  });

  it("validates input with the standard error shape", async () => {
    const res = await request(testApp())
      .post("/api/auth/signup")
      .send({ email: "not-an-email", password: "short" });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("validation_error");
  });
});

describe("document upload + ask flow", () => {
  it("ingests a PDF and answers with citations", async () => {
    const app = testApp();
    const token = await signup(app, "owner@example.com");
    const pdf = await makePdf([
      "Refund policy for our store.",
      "Customers may request a full refund within 14 days of purchase.",
      "Refunds are processed within 5 to 7 business days.",
    ]);

    const upload = await request(app)
      .post("/api/documents")
      .set("Authorization", `Bearer ${token}`)
      .attach("file", pdf, { filename: "refund-policy.pdf", contentType: "application/pdf" });
    expect(upload.status).toBe(201);
    expect(upload.body.document.status).toBe("ready");
    expect(upload.body.document.chunkCount).toBeGreaterThan(0);

    const ask = await request(app)
      .post("/api/ask")
      .set("Authorization", `Bearer ${token}`)
      .send({ question: "Within how many days can I request a refund?" });
    expect(ask.status).toBe(200);
    expect(ask.body.generated).toBe(true);
    expect(ask.body.citations.length).toBeGreaterThan(0);
    expect(ask.body.citations[0].documentName).toBe("refund-policy.pdf");
    expect(ask.body.citations[0].pageNumber).toBe(1);

    const usage = await request(app)
      .get("/api/ask/usage")
      .set("Authorization", `Bearer ${token}`);
    expect(usage.body.usage.askCalls).toBe(1);
  });

  it("refuses without a model call when nothing relevant is retrieved", async () => {
    const app = testApp();
    const token = await signup(app, "owner@example.com");
    const ask = await request(app)
      .post("/api/ask")
      .set("Authorization", `Bearer ${token}`)
      .send({ question: "What is the capital of France?" });
    expect(ask.status).toBe(200);
    expect(ask.body.answer).toBe("This is not covered in the uploaded documents.");
    expect(ask.body.generated).toBe(false);
    expect(ask.body.citations).toEqual([]);
  });

  it("rejects non-PDF uploads and over-long questions", async () => {
    const app = testApp();
    const token = await signup(app, "owner@example.com");
    const upload = await request(app)
      .post("/api/documents")
      .set("Authorization", `Bearer ${token}`)
      .attach("file", Buffer.from("plain text"), {
        filename: "notes.txt",
        contentType: "text/plain",
      });
    expect(upload.status).toBe(400);

    const ask = await request(app)
      .post("/api/ask")
      .set("Authorization", `Bearer ${token}`)
      .send({ question: "x".repeat(600) });
    expect(ask.status).toBe(400);
    expect(ask.body.error.code).toBe("validation_error");
  });

  it("isolates workspaces end to end", async () => {
    const app = testApp();
    const tokenA = await signup(app, "a@example.com");
    const tokenB = await signup(app, "b@example.com");
    const pdf = await makePdf(["Secret pricing for workspace A only. The price is 999 rupees."]);
    const upload = await request(app)
      .post("/api/documents")
      .set("Authorization", `Bearer ${tokenA}`)
      .attach("file", pdf, { filename: "pricing.pdf", contentType: "application/pdf" });
    expect(upload.status).toBe(201);
    const docId = upload.body.document.id;

    const listB = await request(app)
      .get("/api/documents")
      .set("Authorization", `Bearer ${tokenB}`);
    expect(listB.body.documents).toEqual([]);

    const getB = await request(app)
      .get(`/api/documents/${docId}`)
      .set("Authorization", `Bearer ${tokenB}`);
    expect(getB.status).toBe(404);

    const deleteB = await request(app)
      .delete(`/api/documents/${docId}`)
      .set("Authorization", `Bearer ${tokenB}`);
    expect(deleteB.status).toBe(404);

    const askB = await request(app)
      .post("/api/ask")
      .set("Authorization", `Bearer ${tokenB}`)
      .send({ question: "What is the secret pricing?" });
    expect(askB.body.citations).toEqual([]);
  });

  it("rate limits ask per workspace", async () => {
    const app = testApp({ ASK_RATE_LIMIT_PER_MINUTE: "2" });
    const token = await signup(app, "owner@example.com");
    const ask = () =>
      request(app)
        .post("/api/ask")
        .set("Authorization", `Bearer ${token}`)
        .send({ question: "Anything in the documents?" });
    expect((await ask()).status).toBe(200);
    expect((await ask()).status).toBe(200);
    const third = await ask();
    expect(third.status).toBe(429);
    expect(third.body.error.code).toBe("rate_limited");
  });
});
