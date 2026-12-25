import { Router } from "express";
import { z } from "zod";
import type { AppConfig } from "../config";
import type { Repositories } from "../repositories";
import { requireAuth } from "../middleware/auth";
import { deleteAccount, login, signup } from "../services/auth";
import { isGoogleConfigured } from "../services/googleAuth";

const signupSchema = z.object({
  email: z.string().email().max(254),
  password: z.string().min(8).max(128),
  workspaceName: z.string().trim().min(1).max(80).optional(),
});

const loginSchema = z.object({
  email: z.string().email().max(254),
  password: z.string().min(1).max(128),
});

export function authRouter(repos: Repositories, cfg: AppConfig): Router {
  const router = Router();

  // Which sign-in methods this deployment offers, so the UI only shows
  // the Google button when the OAuth credentials are actually set.
  router.get("/providers", (_req, res) => {
    res.json({ emailPassword: true, google: isGoogleConfigured(cfg) });
  });

  router.post("/signup", async (req, res, next) => {
    try {
      const body = signupSchema.parse(req.body);
      const result = await signup(repos, cfg, body.email, body.password, body.workspaceName);
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post("/login", async (req, res, next) => {
    try {
      const body = loginSchema.parse(req.body);
      const result = await login(repos, cfg, body.email, body.password);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.patch("/workspace", requireAuth(cfg), async (req, res, next) => {
    try {
      const { name } = z.object({ name: z.string().trim().min(1).max(80) }).parse(req.body);
      const workspace = await repos.renameWorkspace(req.auth!.userId, name);
      if (!workspace) throw new Error("Workspace not found");
      res.json({ workspace: { id: workspace.id, name: workspace.name } });
    } catch (err) {
      next(err);
    }
  });

  router.delete("/me", requireAuth(cfg), async (req, res, next) => {
    try {
      // Password accounts confirm with their password; Google-only
      // accounts (no password) confirm by typing their account email.
      const body = z
        .object({
          password: z.string().min(1).max(128).optional(),
          confirmEmail: z.string().email().max(254).optional(),
        })
        .parse(req.body);
      await deleteAccount(repos, req.auth!.userId, req.auth!.email, body);
      res.status(204).send();
    } catch (err) {
      next(err);
    }
  });

  return router;
}
