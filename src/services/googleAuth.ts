import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify as cryptoVerify } from "node:crypto";
import type { AppConfig } from "../config";
import { serviceUnavailable, unauthorized } from "../errors";
import type { GoogleIdentity } from "./auth";

/**
 * "Continue with Google": OAuth 2.0 authorization-code flow, server side.
 *
 * - The browser is redirected to Google with `state` (CSRF), a PKCE
 *   S256 challenge and a `nonce`; all three secrets ride in a signed,
 *   httpOnly cookie (see routes/googleAuth) and are checked on return.
 * - The code is exchanged at Google's token endpoint with the client
 *   secret + PKCE verifier.
 * - The returned id_token is verified properly, not trusted: RS256
 *   signature against Google's published JWKS, plus issuer, audience,
 *   expiry and nonce checks. No extra dependency — Node's crypto can
 *   import a JWK and verify RSASSA-PKCS1-v1_5 directly.
 *
 * Everything degrades cleanly when GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET
 * are unset: isGoogleConfigured() is false, the UI hides the button and
 * email/password auth is untouched.
 */

export const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
export const GOOGLE_CALLBACK_PATH = "/auth/google/callback";

const GOOGLE_ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);
const CLOCK_SKEW_SECONDS = 60;

export type FetchFn = typeof fetch;

export function isGoogleConfigured(cfg: AppConfig): boolean {
  return Boolean(cfg.googleClientId && cfg.googleClientSecret);
}

/**
 * The redirect URI sent to Google. It must exactly match one registered
 * in Google Cloud Console. Preference: GOOGLE_REDIRECT_URI, then
 * APP_BASE_URL + callback path, then the request's own origin (Google
 * itself rejects anything not registered, so a spoofed Host header
 * cannot turn this into an open redirect).
 */
export function resolveRedirectUri(cfg: AppConfig, requestOrigin?: string | null): string {
  if (cfg.googleRedirectUri) return cfg.googleRedirectUri;
  if (cfg.appBaseUrl) return `${cfg.appBaseUrl}${GOOGLE_CALLBACK_PATH}`;
  if (requestOrigin) return `${requestOrigin.replace(/\/+$/, "")}${GOOGLE_CALLBACK_PATH}`;
  return GOOGLE_CALLBACK_PATH;
}

function base64Url(bytes: Buffer): string {
  return bytes.toString("base64url");
}

export interface OAuthHandshake {
  state: string;
  nonce: string;
  codeVerifier: string;
  codeChallenge: string;
}

/** Fresh state/nonce/PKCE pair for one sign-in attempt. */
export function createHandshake(): OAuthHandshake {
  const codeVerifier = base64Url(randomBytes(32));
  return {
    state: base64Url(randomBytes(32)),
    nonce: base64Url(randomBytes(32)),
    codeVerifier,
    codeChallenge: base64Url(createHash("sha256").update(codeVerifier).digest()),
  };
}

export function buildAuthorizationUrl(
  cfg: AppConfig,
  redirectUri: string,
  handshake: OAuthHandshake,
): string {
  const params = new URLSearchParams({
    client_id: cfg.googleClientId ?? "",
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "openid email profile",
    state: handshake.state,
    nonce: handshake.nonce,
    code_challenge: handshake.codeChallenge,
    code_challenge_method: "S256",
    // Let people pick which Google account to use, every time.
    prompt: "select_account",
  });
  return `${GOOGLE_AUTH_URL}?${params.toString()}`;
}

/** Constant-time string comparison that also handles length mismatch. */
export function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

interface TokenResponse {
  id_token?: unknown;
  access_token?: unknown;
  error?: unknown;
}

/**
 * Exchange the authorization code for tokens and return the verified
 * identity from the id_token. The access token is deliberately not
 * stored or used: sign-in needs only the id_token claims.
 */
export async function exchangeCodeForIdentity(
  cfg: AppConfig,
  code: string,
  redirectUri: string,
  handshake: { codeVerifier: string; nonce: string },
  fetchFn: FetchFn = fetch,
): Promise<GoogleIdentity> {
  if (!isGoogleConfigured(cfg)) {
    throw serviceUnavailable("Google sign-in is not configured");
  }
  let res: Response;
  try {
    res = await fetchFn(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: cfg.googleClientId ?? "",
        client_secret: cfg.googleClientSecret ?? "",
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
        code_verifier: handshake.codeVerifier,
      }).toString(),
    });
  } catch {
    throw unauthorized("Could not reach Google to complete sign-in. Please try again.");
  }
  const data = (await res.json().catch(() => null)) as TokenResponse | null;
  if (!res.ok || !data || typeof data.id_token !== "string") {
    // Never echo Google's response body (or the code/secret) to clients.
    throw unauthorized("Google sign-in failed. Please try again.");
  }
  return verifyIdToken(data.id_token, cfg.googleClientId ?? "", handshake.nonce, fetchFn);
}

/* ------------------------------------------------------------------ */
/* id_token verification against Google's JWKS                         */
/* ------------------------------------------------------------------ */

interface Jwk {
  kid?: string;
  kty?: string;
  alg?: string;
  use?: string;
  n?: string;
  e?: string;
}

interface JwksCache {
  keys: Jwk[];
  expiresAt: number;
}

// One cache per process; Google rotates keys rarely and advertises a
// cache lifetime. Keyed by URL so tests with a mocked fetch stay honest.
const jwksCaches = new Map<string, JwksCache>();

async function fetchJwks(fetchFn: FetchFn): Promise<Jwk[]> {
  const cached = jwksCaches.get(GOOGLE_JWKS_URL);
  if (cached && cached.expiresAt > Date.now()) return cached.keys;
  let res: Response;
  try {
    res = await fetchFn(GOOGLE_JWKS_URL);
  } catch {
    throw unauthorized("Could not verify Google sign-in. Please try again.");
  }
  if (!res.ok) throw unauthorized("Could not verify Google sign-in. Please try again.");
  const data = (await res.json().catch(() => null)) as { keys?: unknown } | null;
  if (!data || !Array.isArray(data.keys)) {
    throw unauthorized("Could not verify Google sign-in. Please try again.");
  }
  const keys = data.keys as Jwk[];
  const maxAge = /max-age=(\d+)/.exec(res.headers.get("cache-control") ?? "");
  const ttlMs = maxAge ? Number(maxAge[1]) * 1000 : 60 * 60 * 1000;
  jwksCaches.set(GOOGLE_JWKS_URL, { keys, expiresAt: Date.now() + ttlMs });
  return keys;
}

/** Test hook: forget cached Google keys between mocked-fetch scenarios. */
export function clearJwksCache(): void {
  jwksCaches.clear();
}

function decodeJsonSegment(segment: string): Record<string, unknown> {
  const parsed = JSON.parse(Buffer.from(segment, "base64url").toString("utf8")) as unknown;
  if (!parsed || typeof parsed !== "object") throw new Error("not an object");
  return parsed as Record<string, unknown>;
}

export async function verifyIdToken(
  idToken: string,
  clientId: string,
  expectedNonce: string,
  fetchFn: FetchFn = fetch,
): Promise<GoogleIdentity> {
  const fail = () => unauthorized("Google sign-in could not be verified. Please try again.");
  const parts = idToken.split(".");
  if (parts.length !== 3) throw fail();
  const [headerSeg, payloadSeg, signatureSeg] = parts;

  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  try {
    header = decodeJsonSegment(headerSeg);
    payload = decodeJsonSegment(payloadSeg);
  } catch {
    throw fail();
  }
  if (header.alg !== "RS256" || typeof header.kid !== "string") throw fail();

  const keys = await fetchJwks(fetchFn);
  const jwk = keys.find((k) => k.kid === header.kid && k.kty === "RSA");
  if (!jwk || !jwk.n || !jwk.e) throw fail();

  let signatureOk = false;
  try {
    const publicKey = createPublicKey({
      key: { kty: "RSA", n: jwk.n, e: jwk.e },
      format: "jwk",
    });
    signatureOk = cryptoVerify(
      "sha256",
      Buffer.from(`${headerSeg}.${payloadSeg}`),
      publicKey,
      Buffer.from(signatureSeg, "base64url"),
    );
  } catch {
    signatureOk = false;
  }
  if (!signatureOk) throw fail();

  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.iss !== "string" || !GOOGLE_ISSUERS.has(payload.iss)) throw fail();
  if (payload.aud !== clientId) throw fail();
  if (typeof payload.exp !== "number" || payload.exp < now - CLOCK_SKEW_SECONDS) throw fail();
  if (typeof payload.iat === "number" && payload.iat > now + CLOCK_SKEW_SECONDS) throw fail();
  if (typeof payload.nonce !== "string" || !safeEqual(payload.nonce, expectedNonce)) throw fail();
  if (typeof payload.sub !== "string" || !payload.sub) throw fail();
  if (typeof payload.email !== "string" || !payload.email.includes("@")) throw fail();

  return {
    sub: payload.sub,
    email: payload.email,
    // Google sends a boolean; some flows serialise it as "true".
    emailVerified: payload.email_verified === true || payload.email_verified === "true",
    name: typeof payload.name === "string" && payload.name.trim() ? payload.name.trim() : null,
    picture:
      typeof payload.picture === "string" && payload.picture.startsWith("https://")
        ? payload.picture
        : null,
  };
}
