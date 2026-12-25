import { createHash, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { loadConfig } from "../src/config";
import { createProviders } from "../src/providers";
import { InMemoryRepositories } from "../src/repositories";
import {
  clearJwksCache,
  GOOGLE_JWKS_URL,
  GOOGLE_TOKEN_URL,
  isGoogleConfigured,
  resolveRedirectUri,
} from "../src/services/googleAuth";

/**
 * Google sign-in, end to end over HTTP with Google's token + JWKS
 * endpoints mocked. id_tokens are real RS256 JWTs signed with a test
 * keypair whose public half is served as the mock JWKS, so signature,
 * issuer, audience, expiry and nonce verification all run for real.
 */

const CLIENT_ID = "test-client-id.apps.googleusercontent.com";
const REDIRECT_URI = "https://docuask.example.com/auth/google/callback";

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const publicJwk = { ...publicKey.export({ format: "jwk" }), kid: "test-key-1", alg: "RS256", use: "sig" };

interface MockGoogle {
  claims: Record<string, unknown>;
  nonce: string;
  tokenCalls: URLSearchParams[];
  signWithWrongKey: boolean;
}

function signIdToken(claims: Record<string, unknown>, wrongKey = false): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", kid: "test-key-1", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const key = wrongKey ? generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey : privateKey;
  const signature = cryptoSign("sha256", Buffer.from(`${header}.${payload}`), key).toString("base64url");
  return `${header}.${payload}.${signature}`;
}

function mockGoogleFetch(google: MockGoogle): typeof fetch {
  const impl = async (input: unknown, init?: { body?: string }) => {
    const url = String(input);
    if (url === GOOGLE_JWKS_URL) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => "public, max-age=3600" },
        json: async () => ({ keys: [publicJwk] }),
      };
    }
    if (url === GOOGLE_TOKEN_URL) {
      const body = new URLSearchParams(init?.body ?? "");
      google.tokenCalls.push(body);
      const now = Math.floor(Date.now() / 1000);
      const idToken = signIdToken(
        {
          iss: "https://accounts.google.com",
          aud: CLIENT_ID,
          sub: "google-sub-1",
          email: "new.user@example.com",
          email_verified: true,
          name: "New User",
          picture: "https://lh3.googleusercontent.com/avatar.png",
          iat: now,
          exp: now + 3600,
          nonce: google.nonce,
          ...google.claims,
        },
        google.signWithWrongKey,
      );
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({ id_token: idToken, access_token: "mock-access-token", token_type: "Bearer" }),
      };
    }
    throw new Error(`Unexpected fetch in test: ${url}`);
  };
  return impl as unknown as typeof fetch;
}

function googleApp(claims: Record<string, unknown> = {}) {
  const cfg = loadConfig({
    JWT_SECRET: "test-secret",
    GOOGLE_CLIENT_ID: CLIENT_ID,
    GOOGLE_CLIENT_SECRET: "test-client-secret",
    GOOGLE_REDIRECT_URI: REDIRECT_URI,
  });
  const repos = new InMemoryRepositories();
  const google: MockGoogle = { claims, nonce: "", tokenCalls: [], signWithWrongKey: false };
  const app = createApp({ cfg, repos, providers: createProviders(cfg), googleFetch: mockGoogleFetch(google) });
  return { app, repos, google };
}

/** GET /auth/google and capture state/nonce/cookie like a browser would. */
async function startFlow(app: ReturnType<typeof googleApp>["app"], google: MockGoogle) {
  const res = await request(app).get("/auth/google");
  expect(res.status).toBe(302);
  const location = new URL(res.headers.location);
  google.nonce = location.searchParams.get("nonce") ?? "";
  const setCookie = (res.headers["set-cookie"] as unknown as string[])[0];
  return { res, location, cookie: setCookie.split(";")[0], state: location.searchParams.get("state") ?? "" };
}

async function completeFlow(
  app: ReturnType<typeof googleApp>["app"],
  google: MockGoogle,
  code = "mock-auth-code",
) {
  const { cookie, state } = await startFlow(app, google);
  return request(app)
    .get(`/auth/google/callback?code=${code}&state=${encodeURIComponent(state)}`)
    .set("Cookie", cookie);
}

function sessionFromHandoff(html: string) {
  const match = /localStorage\.setItem\("docuask\.session", JSON\.stringify\((\{.*\})\)\);/s.exec(html);
  expect(match, "handoff page should store the session").toBeTruthy();
  return JSON.parse(match![1]) as {
    token: string;
    user: { id: string; email: string; name: string | null; avatarUrl: string | null; hasPassword: boolean };
    workspace: { id: string; name: string };
  };
}

beforeEach(() => clearJwksCache());

describe("google sign-in when not configured", () => {
  it("hides the provider, redirects cleanly, and password auth is untouched", async () => {
    const cfg = loadConfig({ JWT_SECRET: "test-secret" });
    const app = createApp({ cfg, repos: new InMemoryRepositories(), providers: createProviders(cfg) });

    const providers = await request(app).get("/api/auth/providers");
    expect(providers.body).toEqual({ emailPassword: true, google: false });

    const health = await request(app).get("/health");
    expect(health.body.googleAuth).toBe("not configured");

    const start = await request(app).get("/auth/google");
    expect(start.status).toBe(302);
    expect(start.headers.location).toBe("/#/login?auth_error=google_not_configured");

    const callback = await request(app).get("/auth/google/callback?code=x&state=y");
    expect(callback.status).toBe(302);
    expect(callback.headers.location).toBe("/#/login?auth_error=google_not_configured");

    const signup = await request(app)
      .post("/api/auth/signup")
      .send({ email: "owner@example.com", password: "password-123" });
    expect(signup.status).toBe(201);
    const login = await request(app)
      .post("/api/auth/login")
      .send({ email: "owner@example.com", password: "password-123" });
    expect(login.status).toBe(200);
    expect(login.body.user.hasPassword).toBe(true);
  });

  it("needs both client id and secret, and resolves the redirect URI in order", () => {
    expect(isGoogleConfigured(loadConfig({ GOOGLE_CLIENT_ID: "id" }))).toBe(false);
    expect(isGoogleConfigured(loadConfig({ GOOGLE_CLIENT_SECRET: "s" }))).toBe(false);
    expect(isGoogleConfigured(loadConfig({ GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "s" }))).toBe(true);

    const explicit = loadConfig({
      GOOGLE_REDIRECT_URI: REDIRECT_URI,
      APP_BASE_URL: "https://other.example.com/",
    });
    expect(resolveRedirectUri(explicit, "http://localhost:4000")).toBe(REDIRECT_URI);
    expect(resolveRedirectUri(loadConfig({ APP_BASE_URL: "https://app.example.com/" }))).toBe(
      "https://app.example.com/auth/google/callback",
    );
    expect(resolveRedirectUri(loadConfig({}), "http://localhost:4000")).toBe(
      "http://localhost:4000/auth/google/callback",
    );
  });
});

describe("google authorization redirect", () => {
  it("sends state, nonce and PKCE to Google, secrets only in the httpOnly cookie", async () => {
    const { app, google } = googleApp();
    const providers = await request(app).get("/api/auth/providers");
    expect(providers.body.google).toBe(true);

    const { res, location } = await startFlow(app, google);
    expect(location.origin + location.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(location.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(location.searchParams.get("redirect_uri")).toBe(REDIRECT_URI);
    expect(location.searchParams.get("response_type")).toBe("code");
    expect(location.searchParams.get("scope")).toContain("openid");
    expect(location.searchParams.get("scope")).toContain("email");
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    expect(location.searchParams.get("code_challenge")).toBeTruthy();
    expect(location.searchParams.get("state")).toBeTruthy();
    expect(location.searchParams.get("nonce")).toBeTruthy();
    expect(res.headers.location).not.toContain("test-client-secret");

    const setCookie = (res.headers["set-cookie"] as unknown as string[])[0];
    expect(setCookie).toContain("docuask_google_oauth=");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Path=/auth");
    expect(setCookie).toContain("Secure"); // https redirect URI
  });
});

describe("google sign-in account resolution", () => {
  it("creates a passwordless account + default workspace for a new email", async () => {
    const { app, repos, google } = googleApp();
    const { location, cookie, state } = await startFlow(app, google);
    const challenge = location.searchParams.get("code_challenge");

    const callback = await request(app)
      .get(`/auth/google/callback?code=mock-auth-code&state=${encodeURIComponent(state)}`)
      .set("Cookie", cookie);
    expect(callback.status).toBe(200);
    expect(callback.headers["cache-control"]).toContain("no-store");
    const session = sessionFromHandoff(callback.text);
    expect(session.user.email).toBe("new.user@example.com");
    expect(session.user.name).toBe("New User");
    expect(session.user.avatarUrl).toContain("googleusercontent.com");
    expect(session.user.hasPassword).toBe(false);
    expect(session.workspace.name).toBe("New's workspace");

    // Token exchange proved PKCE: verifier hashes to the challenge sent.
    expect(google.tokenCalls).toHaveLength(1);
    const exchange = google.tokenCalls[0];
    expect(exchange.get("grant_type")).toBe("authorization_code");
    expect(exchange.get("redirect_uri")).toBe(REDIRECT_URI);
    const verifier = exchange.get("code_verifier") ?? "";
    expect(createHash("sha256").update(verifier).digest("base64url")).toBe(challenge);

    // The JWT is the same session password login issues: API works.
    const docs = await request(app)
      .get("/api/documents")
      .set("Authorization", `Bearer ${session.token}`);
    expect(docs.status).toBe(200);
    expect(docs.body.documents).toEqual([]);

    const stored = await repos.findUserByEmail("new.user@example.com");
    expect(stored?.googleSub).toBe("google-sub-1");
    expect(stored?.emailVerified).toBe(true);
    expect(stored?.passwordHash).toBeNull();

    // Password login cannot be used on a Google-only account.
    const passwordLogin = await request(app)
      .post("/api/auth/login")
      .send({ email: "new.user@example.com", password: "password-123" });
    expect(passwordLogin.status).toBe(401);

    // Signing in again lands in the same account/workspace, no duplicate.
    const again = sessionFromHandoff((await completeFlow(app, google)).text);
    expect(again.user.id).toBe(session.user.id);
    expect(again.workspace.id).toBe(session.workspace.id);
  });

  it("links an existing email account, preserving password, workspace and documents", async () => {
    const { app, repos, google } = googleApp({ email: "owner@example.com", sub: "google-sub-9" });
    const signup = await request(app)
      .post("/api/auth/signup")
      .send({ email: "owner@example.com", password: "password-123", workspaceName: "Owner Co" });
    expect(signup.status).toBe(201);
    const sample = await request(app)
      .post("/api/documents/sample")
      .set("Authorization", `Bearer ${signup.body.token}`)
      .send({});
    expect(sample.status).toBe(201);

    const session = sessionFromHandoff((await completeFlow(app, google)).text);
    expect(session.user.id).toBe(signup.body.user.id);
    expect(session.workspace.id).toBe(signup.body.workspace.id);
    expect(session.workspace.name).toBe("Owner Co");
    expect(session.user.hasPassword).toBe(true);
    expect(session.user.name).toBe("New User");

    const docs = await request(app)
      .get("/api/documents")
      .set("Authorization", `Bearer ${session.token}`);
    expect(docs.body.documents).toHaveLength(1);

    const stored = await repos.findUserByEmail("owner@example.com");
    expect(stored?.googleSub).toBe("google-sub-9");
    expect(stored?.emailVerified).toBe(true);
    expect(stored?.passwordHash).toBeTruthy();

    // Password login still works after linking.
    const login = await request(app)
      .post("/api/auth/login")
      .send({ email: "owner@example.com", password: "password-123" });
    expect(login.status).toBe(200);
    expect(login.body.workspace.id).toBe(signup.body.workspace.id);
  });

  it("refuses an unverified Google email for both new and existing accounts", async () => {
    const { app, repos, google } = googleApp({ email_verified: false });
    const callback = await completeFlow(app, google);
    expect(callback.status).toBe(302);
    expect(callback.headers.location).toBe("/#/login?auth_error=google_unverified");
    expect(await repos.findUserByEmail("new.user@example.com")).toBeNull();

    // Same email as an existing password account: must not link/take over.
    await request(app)
      .post("/api/auth/signup")
      .send({ email: "new.user@example.com", password: "password-123" });
    const second = await completeFlow(app, google);
    expect(second.headers.location).toBe("/#/login?auth_error=google_unverified");
    expect((await repos.findUserByEmail("new.user@example.com"))?.googleSub).toBeNull();
  });

  it("refuses a different Google account for an already-linked email", async () => {
    const { app, google } = googleApp();
    await completeFlow(app, google); // links google-sub-1
    google.claims = { sub: "google-sub-2" }; // same email, other Google account
    const callback = await completeFlow(app, google);
    expect(callback.status).toBe(302);
    expect(callback.headers.location).toBe("/#/login?auth_error=google_conflict");
  });

  it("lets a Google-only account delete itself by typing its email", async () => {
    const { app, repos, google } = googleApp();
    const session = sessionFromHandoff((await completeFlow(app, google)).text);
    const auth = { Authorization: `Bearer ${session.token}` };

    const wrong = await request(app)
      .delete("/api/auth/me")
      .set(auth)
      .send({ confirmEmail: "someone.else@example.com" });
    expect(wrong.status).toBe(401);
    expect(await repos.findUserByEmail("new.user@example.com")).not.toBeNull();

    const deleted = await request(app)
      .delete("/api/auth/me")
      .set(auth)
      .send({ confirmEmail: "new.user@example.com" });
    expect(deleted.status).toBe(204);
    expect(await repos.findUserByEmail("new.user@example.com")).toBeNull();
  });
});

describe("google callback safety", () => {
  it("rejects a state mismatch without exchanging the code or creating a user", async () => {
    const { app, repos, google } = googleApp();
    const { cookie } = await startFlow(app, google);
    const callback = await request(app)
      .get("/auth/google/callback?code=mock-auth-code&state=forged-state")
      .set("Cookie", cookie);
    expect(callback.status).toBe(302);
    expect(callback.headers.location).toBe("/#/login?auth_error=google_failed");
    expect(google.tokenCalls).toHaveLength(0);
    expect(await repos.findUserByEmail("new.user@example.com")).toBeNull();
  });

  it("rejects a missing or tampered handshake cookie", async () => {
    const { app, google } = googleApp();
    const { state } = await startFlow(app, google);

    const noCookie = await request(app).get(`/auth/google/callback?code=x&state=${state}`);
    expect(noCookie.headers.location).toBe("/#/login?auth_error=google_failed");

    const tampered = await request(app)
      .get(`/auth/google/callback?code=x&state=${state}`)
      .set("Cookie", "docuask_google_oauth=eyJmb28iOiJiYXIifQ.forgedsignature");
    expect(tampered.headers.location).toBe("/#/login?auth_error=google_failed");
    expect(google.tokenCalls).toHaveLength(0);
  });

  it("maps a cancelled consent screen to a friendly login error", async () => {
    const { app } = googleApp();
    const callback = await request(app).get("/auth/google/callback?error=access_denied");
    expect(callback.status).toBe(302);
    expect(callback.headers.location).toBe("/#/login?auth_error=google_cancelled");
  });

  it("rejects id_tokens with a bad signature, wrong audience, wrong nonce or expiry", async () => {
    const badSignature = googleApp();
    badSignature.google.signWithWrongKey = true;
    expect((await completeFlow(badSignature.app, badSignature.google)).headers.location).toBe(
      "/#/login?auth_error=google_failed",
    );
    expect(await badSignature.repos.findUserByEmail("new.user@example.com")).toBeNull();

    const wrongAudience = googleApp({ aud: "someone-elses-client-id" });
    expect((await completeFlow(wrongAudience.app, wrongAudience.google)).headers.location).toBe(
      "/#/login?auth_error=google_failed",
    );

    const wrongNonce = googleApp({ nonce: "not-the-nonce-we-sent" });
    expect((await completeFlow(wrongNonce.app, wrongNonce.google)).headers.location).toBe(
      "/#/login?auth_error=google_failed",
    );

    const expired = googleApp({ exp: Math.floor(Date.now() / 1000) - 3600 });
    expect((await completeFlow(expired.app, expired.google)).headers.location).toBe(
      "/#/login?auth_error=google_failed",
    );
    expect(await expired.repos.findUserByEmail("new.user@example.com")).toBeNull();
  });
});

describe("google button UI", () => {
  it("ships the Continue with Google button, divider and no-zoom viewport", async () => {
    const { app } = googleApp();
    const js = await request(app).get("/app.js");
    expect(js.text).toContain("Continue with Google");
    expect(js.text).toContain('href="/auth/google"');
    expect(js.text).toContain("/api/auth/providers");
    expect(js.text).toContain("google_not_configured");

    const css = await request(app).get("/styles.css");
    expect(css.text).toContain(".btn-google");
    expect(css.text).toContain(".auth-divider");

    const shell = await request(app).get("/");
    expect(shell.text).toContain("user-scalable=no");
    expect(shell.text).toContain("maximum-scale=1");
  });
});
