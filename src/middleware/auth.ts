import type { NextFunction, Request, Response } from "express";
import type { AppConfig } from "../config";
import { unauthorized } from "../errors";
import { verifyToken, type AuthContext } from "../services/auth";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: AuthContext;
    }
  }
}

export function requireAuth(cfg: AppConfig) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const header = req.header("authorization") ?? "";
    const [scheme, token] = header.split(" ");
    if (scheme !== "Bearer" || !token) {
      next(unauthorized("Bearer token required"));
      return;
    }
    try {
      req.auth = verifyToken(cfg, token);
      next();
    } catch (err) {
      next(err);
    }
  };
}
