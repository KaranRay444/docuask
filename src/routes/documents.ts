import { Router } from "express";
import multer from "multer";
import type { AppConfig } from "../config";
import { badRequest, notFound } from "../errors";
import { requireAuth } from "../middleware/auth";
import type { AiProviders } from "../providers";
import type { Repositories } from "../repositories";
import { extractPdfPages, ingestDocument } from "../services/ingestion";

export function documentsRouter(repos: Repositories, providers: AiProviders, cfg: AppConfig): Router {
  const router = Router();
  router.use(requireAuth(cfg));

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: cfg.maxUploadBytes, files: 1 },
    fileFilter: (_req, file, cb) => {
      const isPdf =
        file.mimetype === "application/pdf" || file.originalname.toLowerCase().endsWith(".pdf");
      // Reject silently here; the handler turns a missing file into a 400
      // with a clear message.
      cb(null, isPdf);
    },
  });

  router.post("/", upload.single("file"), async (req, res, next) => {
    try {
      if (!req.file) throw badRequest("Attach a PDF file as form field 'file' (only PDFs are supported)");
      const workspaceId = req.auth!.workspaceId;
      const pages = await extractPdfPages(req.file.buffer);
      const document = await repos.createDocument(workspaceId, req.file.originalname);
      const ingested = await ingestDocument(repos, providers, cfg, workspaceId, document, pages);
      res.status(201).json({ document: ingested });
    } catch (err) {
      next(err);
    }
  });

  router.get("/", async (req, res, next) => {
    try {
      const documents = await repos.listDocuments(req.auth!.workspaceId);
      res.json({ documents });
    } catch (err) {
      next(err);
    }
  });

  router.get("/:id", async (req, res, next) => {
    try {
      const document = await repos.getDocument(req.auth!.workspaceId, req.params.id);
      if (!document) throw notFound("Document not found");
      res.json({ document });
    } catch (err) {
      next(err);
    }
  });

  router.delete("/:id", async (req, res, next) => {
    try {
      const deleted = await repos.deleteDocument(req.auth!.workspaceId, req.params.id);
      if (!deleted) throw notFound("Document not found");
      res.status(204).send();
    } catch (err) {
      next(err);
    }
  });

  return router;
}
