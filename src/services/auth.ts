import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import type { AppConfig } from "../config";
import { conflict, unauthorized } from "../errors";
import type { Repositories, UserRecord, WorkspaceRecord } from "../repositories";

export interface AuthContext {
  userId: string;
  workspaceId: string;
  email: string;
}

/** What the API returns about the signed-in user (never the hash/sub). */
export interface PublicUser {
  id: string;
  email: string;
  name: string | null;
  avatarUrl: string | null;
  /** False for Google-only accounts; the UI then confirms deletion by email. */
  hasPassword: boolean;
}

export interface AuthResult {
  token: string;
  user: PublicUser;
  workspace: { id: string; name: string };
}

const BCRYPT_ROUNDS = 10;

export function publicUser(user: UserRecord): PublicUser {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    avatarUrl: user.avatarUrl,
    hasPassword: user.passwordHash !== null,
  };
}

function authResult(cfg: AppConfig, user: UserRecord, workspace: WorkspaceRecord): AuthResult {
  const token = signToken(cfg, { userId: user.id, workspaceId: workspace.id, email: user.email });
  return {
    token,
    user: publicUser(user),
    workspace: { id: workspace.id, name: workspace.name },
  };
}

export async function signup(
  repos: Repositories,
  cfg: AppConfig,
  email: string,
  password: string,
  workspaceName?: string,
): Promise<AuthResult> {
  const normalisedEmail = email.trim().toLowerCase();
  const existing = await repos.findUserByEmail(normalisedEmail);
  if (existing) throw conflict("An account with this email already exists");

  const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
  let created;
  try {
    created = await repos.createUserWithWorkspace(
      normalisedEmail,
      passwordHash,
      workspaceName?.trim() || "My workspace",
    );
  } catch (err) {
    // Unique-violation race between the check above and the insert.
    if ((err as { code?: string }).code === "23505") {
      throw conflict("An account with this email already exists");
    }
    throw err;
  }
  return authResult(cfg, created.user, created.workspace);
}

export async function login(
  repos: Repositories,
  cfg: AppConfig,
  email: string,
  password: string,
): Promise<AuthResult> {
  const user = await repos.findUserByEmail(email.trim().toLowerCase());
  // Same error for unknown email, wrong password, and Google-only
  // accounts (no password set): do not leak which.
  if (!user || !user.passwordHash || !(await bcrypt.compare(password, user.passwordHash))) {
    throw unauthorized("Invalid email or password");
  }
  const workspace = await repos.findWorkspaceByOwner(user.id);
  if (!workspace) throw unauthorized("Invalid email or password");
  return authResult(cfg, user, workspace);
}

/** Verified identity from a Google id_token (see services/googleAuth). */
export interface GoogleIdentity {
  /** Google account id (`sub` claim) — stable per Google account. */
  sub: string;
  email: string;
  emailVerified: boolean;
  name: string | null;
  picture: string | null;
}

/**
 * Sign in with a verified Google identity, issuing the exact same JWT
 * session as password login. Account resolution, in order:
 *
 * 1. A user already linked to this Google account (`sub`) signs straight
 *    in; name/avatar are refreshed.
 * 2. Otherwise, an existing account with the same email is linked to
 *    this Google identity — password, workspace and documents are kept,
 *    so signing in either way lands in the same workspace. This only
 *    happens when Google reports the email as verified; an unverified
 *    Google email must never take over (or create) an account.
 * 3. Otherwise a new passwordless account + default workspace is
 *    created, exactly like signup, with name/avatar from Google.
 *
 * An email already linked to a *different* Google account is refused
 * rather than silently re-linked.
 */
export async function googleLogin(
  repos: Repositories,
  cfg: AppConfig,
  identity: GoogleIdentity,
): Promise<AuthResult> {
  const email = identity.email.trim().toLowerCase();
  if (!identity.emailVerified) {
    throw unauthorized(
      "Your Google account email is not verified, so it cannot be used to sign in. Verify it with Google, or use email and password.",
    );
  }
  const profile = { googleSub: identity.sub, name: identity.name, avatarUrl: identity.picture };

  const linked = await repos.findUserByGoogleSub(identity.sub);
  if (linked) {
    const refreshed = (await repos.linkGoogleAccount(linked.id, profile)) ?? linked;
    const workspace = await repos.findWorkspaceByOwner(refreshed.id);
    if (!workspace) throw unauthorized("Account workspace not found");
    return authResult(cfg, refreshed, workspace);
  }

  const existing = await repos.findUserByEmail(email);
  if (existing) {
    if (existing.googleSub && existing.googleSub !== identity.sub) {
      throw conflict(
        "This email is already linked to a different Google account. Sign in with your password instead.",
      );
    }
    const user = (await repos.linkGoogleAccount(existing.id, profile)) ?? existing;
    const workspace = await repos.findWorkspaceByOwner(user.id);
    if (!workspace) throw unauthorized("Account workspace not found");
    return authResult(cfg, user, workspace);
  }

  const firstName = identity.name?.trim().split(/\s+/)[0];
  const workspaceName = firstName ? `${firstName}'s workspace`.slice(0, 80) : "My workspace";
  try {
    const created = await repos.createGoogleUserWithWorkspace(email, profile, workspaceName);
    return authResult(cfg, created.user, created.workspace);
  } catch (err) {
    // Unique-violation race (concurrent first sign-in / signup): resolve
    // to whichever account won instead of failing or duplicating.
    if ((err as { code?: string }).code === "23505") {
      return googleLogin(repos, cfg, identity);
    }
    throw err;
  }
}

export async function deleteAccount(
  repos: Repositories,
  userId: string,
  email: string,
  confirmation: { password?: string; confirmEmail?: string },
): Promise<void> {
  const user = await repos.findUserByEmail(email.trim().toLowerCase());
  if (!user || user.id !== userId) {
    throw unauthorized("Confirmation does not match. Account not deleted.");
  }
  if (user.passwordHash) {
    // Password accounts keep the original password confirmation.
    if (!confirmation.password || !(await bcrypt.compare(confirmation.password, user.passwordHash))) {
      throw unauthorized("Password does not match. Account not deleted.");
    }
  } else if (confirmation.confirmEmail?.trim().toLowerCase() !== user.email) {
    // Google-only accounts have no password: typing the account email
    // is the confirmation (the request is already JWT-authenticated).
    throw unauthorized("Type your account email to confirm deletion. Account not deleted.");
  }
  await repos.deleteUser(userId);
}

export function signToken(cfg: AppConfig, ctx: AuthContext): string {
  return jwt.sign(
    { sub: ctx.userId, workspaceId: ctx.workspaceId, email: ctx.email },
    cfg.jwtSecret,
    { expiresIn: cfg.jwtExpiresIn as jwt.SignOptions["expiresIn"] },
  );
}

export function verifyToken(cfg: AppConfig, token: string): AuthContext {
  let payload: jwt.JwtPayload;
  try {
    payload = jwt.verify(token, cfg.jwtSecret) as jwt.JwtPayload;
  } catch {
    throw unauthorized("Invalid or expired token");
  }
  if (!payload.sub || typeof payload.workspaceId !== "string") {
    throw unauthorized("Invalid or expired token");
  }
  return {
    userId: payload.sub,
    workspaceId: payload.workspaceId,
    email: typeof payload.email === "string" ? payload.email : "",
  };
}
