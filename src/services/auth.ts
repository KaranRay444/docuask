import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import type { AppConfig } from "../config";
import { conflict, unauthorized } from "../errors";
import type { Repositories } from "../repositories";

export interface AuthContext {
  userId: string;
  workspaceId: string;
  email: string;
}

const BCRYPT_ROUNDS = 10;

export async function signup(
  repos: Repositories,
  cfg: AppConfig,
  email: string,
  password: string,
  workspaceName?: string,
): Promise<{ token: string; user: { id: string; email: string }; workspace: { id: string; name: string } }> {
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
  const token = signToken(cfg, {
    userId: created.user.id,
    workspaceId: created.workspace.id,
    email: created.user.email,
  });
  return {
    token,
    user: { id: created.user.id, email: created.user.email },
    workspace: { id: created.workspace.id, name: created.workspace.name },
  };
}

export async function login(
  repos: Repositories,
  cfg: AppConfig,
  email: string,
  password: string,
): Promise<{ token: string; user: { id: string; email: string }; workspace: { id: string; name: string } }> {
  const user = await repos.findUserByEmail(email.trim().toLowerCase());
  // Same error for unknown email and wrong password: do not leak which.
  if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
    throw unauthorized("Invalid email or password");
  }
  const workspace = await repos.findWorkspaceByOwner(user.id);
  if (!workspace) throw unauthorized("Invalid email or password");
  const token = signToken(cfg, { userId: user.id, workspaceId: workspace.id, email: user.email });
  return {
    token,
    user: { id: user.id, email: user.email },
    workspace: { id: workspace.id, name: workspace.name },
  };
}

export async function deleteAccount(
  repos: Repositories,
  userId: string,
  email: string,
  password: string,
): Promise<void> {
  const user = await repos.findUserByEmail(email.trim().toLowerCase());
  if (!user || user.id !== userId || !(await bcrypt.compare(password, user.passwordHash))) {
    throw unauthorized("Password does not match. Account not deleted.");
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
