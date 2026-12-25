import { createHmac } from "node:crypto";
import { Router, type Request, type Response } from "express";
import type { AppConfig } from "../config";
import { HttpError } from "../errors";
import type { Repositories } from "../repositories";
import { googleLogin, type AuthResult } from "../services/auth";
import {
  buildAuthorizationUrl,
  createHandshake,
  exchangeCodeForIdentity,
  isGoogleConfigured,
  resolveRedirectUri,
  safeEqual,
  type FetchFn,
} from "../services/googleAuth";

/**
 * Browser-facing Google OAuth routes (mounted at /auth, outside /api):
 *
 *   GET /auth/google           -> 302 to Google's consent screen
 *   GET /auth/google/callback  -> verifies state/PKCE/nonce, exchanges
 *                                 the code, signs the user in and hands
 *                                 the session to the SPA
 *
 * The redirect URI registered in Google Cloud Console is therefore
 * https://<domain>/auth/google/callback.
 *
 * Handshake secrets (state, PKCE verifier, nonce) travel in a signed,
 * httpOnly, SameSite=Lax cookie scoped to /auth — Lax is required so the
 * cookie survives Google's top-level redirect back. On success the
 * callback returns a tiny no-store HTML page that stores the session in
 * localStorage (same key the SPA uses) and replaces the location with
 * the app, so the JWT never appears in a URL or browser history.
 * Failures redirect to the login view with a fixed error code; no
 * provider text is ever reflected.
 */

const COOKIE_NAME = "docuask_google_oauth";
const COOKIE_MAX_AGE_SECONDS = 600; // 10 minutes to finish at Google

interface HandshakeCookie {
  state: string;
  nonce: string;
  codeVerifier: string;
  redirectUri: string;
  exp: number; // epoch seconds
}

function signCookieValue(cfg: AppConfig, payload: HandshakeCookie): string {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = createHmac("sha256", cfg.jwtSecret)
    .update(`docuask-google-oauth:${body}`)
    .digest("base64url");
  return `${body}.${signature}`;
}

function readCookieValue(cfg: AppConfig, raw: string | undefined): HandshakeCookie | null {
  if (!raw) return null;
  const [body, signature] = raw.split(".");
  if (!body || !signature) return null;
  const expected = createHmac("sha256", cfg.jwtSecret)
    .update(`docuask-google-oauth:${body}`)
    .digest("base64url");
  if (!safeEqual(signature, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as HandshakeCookie;
    if (
      typeof payload.state !== "string" ||
      typeof payload.nonce !== "string" ||
      typeof payload.codeVerifier !== "string" ||
      typeof payload.redirectUri !== "string" ||
      typeof payload.exp !== "number" ||
      payload.exp < Math.floor(Date.now() / 1000)
    ) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

function cookieFromHeader(req: Request, name: string): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return undefined;
}

function requestOrigin(req: Request): string | null {
  const proto = (req.headers["x-forwarded-proto"]?.toString().split(",")[0] ?? req.protocol).trim();
  const host = (req.headers["x-forwarded-host"]?.toString().split(",")[0] ?? req.headers.host ?? "").trim();
  if (!host) return null;
  return `${proto === "https" ? "https" : "http"}://${host}`;
}

function setHandshakeCookie(res: Response, cfg: AppConfig, payload: HandshakeCookie): void {
  const secure = payload.redirectUri.startsWith("https://") ? "; Secure" : "";
  res.setHeader(
    "Set-Cookie",
    `${COOKIE_NAME}=${encodeURIComponent(signCookieValue(cfg, payload))}` +
      `; Path=/auth; Max-Age=${COOKIE_MAX_AGE_SECONDS}; HttpOnly; SameSite=Lax${secure}`,
  );
}

function clearHandshakeCookie(res: Response): void {
  res.setHeader("Set-Cookie", `${COOKIE_NAME}=; Path=/auth; Max-Age=0; HttpOnly; SameSite=Lax`);
}

function redirectToLogin(res: Response, code: string): void {
  clearHandshakeCookie(res);
  res.setHeader("Cache-Control", "no-store");
  res.redirect(302, `/#/login?auth_error=${code}`);
}

/** Escape JSON for safe embedding in an inline <script>. */
function jsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function sessionHandoffPage(result: AuthResult): string {
  const session = jsonForScript({
    token: result.token,
    user: result.user,
    workspace: result.workspace,
  });
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no" />
<meta name="robots" content="noindex" />
<title>Signing you in — DocuAsk</title>
<style>body{font-family:-apple-system,"Segoe UI",Roboto,Arial,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;color:#161a22;background:#f7f8fa}p{font-size:15px;color:#5b6472}</style>
</head>
<body>
<p>Signing you in…</p>
<script>
try { localStorage.setItem("docuask.session", JSON.stringify(${session})); } catch (e) {}
location.replace("/#/documents");
</script>
<noscript><p>JavaScript is required. <a href="/#/login">Go to log in</a></p></noscript>
</body>
</html>`;
}

export function googleAuthRouter(
  repos: Repositories,
  cfg: AppConfig,
  fetchFn: FetchFn = fetch,
): Router {
  const router = Router();

  router.get("/google", (req, res) => {
    if (!isGoogleConfigured(cfg)) {
      redirectToLogin(res, "google_not_configured");
      return;
    }
    const handshake = createHandshake();
    const redirectUri = resolveRedirectUri(cfg, requestOrigin(req));
    setHandshakeCookie(res, cfg, {
      state: handshake.state,
      nonce: handshake.nonce,
      codeVerifier: handshake.codeVerifier,
      redirectUri,
      exp: Math.floor(Date.now() / 1000) + COOKIE_MAX_AGE_SECONDS,
    });
    res.setHeader("Cache-Control", "no-store");
    res.redirect(302, buildAuthorizationUrl(cfg, redirectUri, handshake));
  });

  router.get("/google/callback", async (req, res) => {
    if (!isGoogleConfigured(cfg)) {
      redirectToLogin(res, "google_not_configured");
      return;
    }
    // User pressed Cancel at Google, or Google refused the request.
    if (typeof req.query.error === "string" && req.query.error) {
      redirectToLogin(res, req.query.error === "access_denied" ? "google_cancelled" : "google_failed");
      return;
    }
    const code = typeof req.query.code === "string" ? req.query.code : "";
    const state = typeof req.query.state === "string" ? req.query.state : "";
    const handshake = readCookieValue(cfg, cookieFromHeader(req, COOKIE_NAME));
    // CSRF check: the state Google echoes back must be the one we set in
    // the signed cookie for this browser, and it must be fresh.
    if (!code || !state || !handshake || !safeEqual(state, handshake.state)) {
      redirectToLogin(res, "google_failed");
      return;
    }
    try {
      const identity = await exchangeCodeForIdentity(
        cfg,
        code,
        handshake.redirectUri,
        handshake,
        fetchFn,
      );
      const result = await googleLogin(repos, cfg, identity);
      clearHandshakeCookie(res);
      res.setHeader("Cache-Control", "no-store");
      res.status(200).type("html").send(sessionHandoffPage(result));
    } catch (err) {
      if (err instanceof HttpError && err.status === 409) {
        redirectToLogin(res, "google_conflict");
      } else if (err instanceof HttpError && /not verified/i.test(err.message)) {
        redirectToLogin(res, "google_unverified");
      } else {
        if (!(err instanceof HttpError)) console.error("Google sign-in error:", err);
        redirectToLogin(res, "google_failed");
      }
    }
  });

  return router;
}
