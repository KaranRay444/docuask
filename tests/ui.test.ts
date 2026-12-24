import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { loadConfig } from "../src/config";
import { createProviders } from "../src/providers";
import { InMemoryRepositories } from "../src/repositories";

function uiApp() {
  const cfg = loadConfig({ JWT_SECRET: "test-secret" });
  return createApp({ cfg, repos: new InMemoryRepositories(), providers: createProviders(cfg) });
}

describe("web UI serving", () => {
  it("serves the SPA shell at /", async () => {
    const res = await request(uiApp()).get("/");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("text/html");
    expect(res.text).toContain("DocuAsk");
    expect(res.text).toContain("/app.js");
    expect(res.text).toContain("/styles.css");
  });

  it("serves the JS and CSS assets", async () => {
    const app = uiApp();
    const js = await request(app).get("/app.js");
    expect(js.status).toBe(200);
    expect(js.text).toContain("/api/ask");
    const css = await request(app).get("/styles.css");
    expect(css.status).toBe(200);
    expect(css.headers["content-type"]).toContain("text/css");
  });

  it("falls back to the SPA shell for browser routes", async () => {
    const res = await request(uiApp()).get("/some/browser/route");
    expect(res.status).toBe(200);
    expect(res.text).toContain("DocuAsk");
  });

  it("keeps JSON 404s for unknown API routes", async () => {
    const res = await request(uiApp()).get("/api/does-not-exist");
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("not_found");
  });
});

describe("demo mode", () => {
  it("wires in-memory repositories so signup works without a database", async () => {
    const cfg = loadConfig({ JWT_SECRET: "test-secret", DOCUASK_DEMO_MODE: "1" });
    expect(cfg.demoMode).toBe(true);
    const app = createApp({ cfg }); // no repos injected: demo mode must supply them

    const health = await request(app).get("/health");
    expect(health.body.database).toContain("in-memory");

    const signup = await request(app)
      .post("/api/auth/signup")
      .send({ email: "demo@example.com", password: "password-123", workspaceName: "Demo Co" });
    expect(signup.status).toBe(201);
    expect(signup.body.token).toBeTruthy();

    const docs = await request(app)
      .get("/api/documents")
      .set("Authorization", `Bearer ${signup.body.token}`);
    expect(docs.status).toBe(200);
    expect(docs.body.documents).toEqual([]);
  });

  it("does not enable demo repositories when a database is configured", async () => {
    const cfg = loadConfig({
      JWT_SECRET: "test-secret",
      DOCUASK_DEMO_MODE: "1",
      DATABASE_URL: "postgres://user:pass@localhost:5432/docuask",
    });
    const app = createApp({ cfg });
    const health = await request(app).get("/health");
    // Health now really pings the database; the fake URL is unreachable,
    // so it reports configured-but-unreachable instead of connected.
    expect(health.body.database).toContain("configured");
  });
});
