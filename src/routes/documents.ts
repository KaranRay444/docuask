import { Router, type NextFunction, type Request, type Response } from "express";
import multer from "multer";
import type { AppConfig } from "../config";
import { badRequest, conflict, notFound, payloadTooLarge } from "../errors";
import { requireAuth } from "../middleware/auth";
import type { AiProviders } from "../providers";
import type { Repositories } from "../repositories";
import { extractPdfPages, ingestDocument } from "../services/ingestion";
import { addSampleDocument, SAMPLE_QUESTIONS } from "../services/sample";

/** Strip paths/control chars and cap length; keep the name recognisable. */
export function sanitiseFileName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? "document.pdf";
  const clean = base.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return (clean || "document.pdf").slice(0, 180);
}

export function documentsRouter(repos: Repositories, providers: AiProviders, cfg: AppConfig): Router {
  const router = Router();
  router.use(requireAuth(cfg));

  const maxUploadMb = Math.round(cfg.maxUploadBytes / (1024 * 1024));
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: cfg.maxUploadBytes, files: 1 },
    fileFilter: (_req, file, cb) => {
      const isPdf =
        file.mimetype === "application/pdf" || file.originalname.toLowerCase().endsWith(".pdf");
      if (isPdf) cb(null, true);
      else cb(badRequest("Only PDF files are supported. Convert the document to PDF and try again."));
    },
  });

  // Multer errors (oversize etc.) become clean API errors, never 500s.
  const uploadSingle = (req: Request, res: Response, next: NextFunction) => {
    upload.single("file")(req, res, (err: unknown) => {
      if (!err) return next();
      if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
        return next(
          payloadTooLarge(
            `That PDF is larger than the ${maxUploadMb} MB limit. Compress or split it and try again.`,
          ),
        );
      }
      if (err instanceof multer.MulterError) {
        return next(badRequest(`Upload rejected: ${err.message}`));
      }
      return next(err);
    });
  };

  router.post("/", uploadSingle, async (req, res, next) => {
    try {
      if (!req.file) throw badRequest("Attach a PDF file as form field 'file' (only PDFs are supported)");
      const workspaceId = req.auth!.workspaceId;
      const existing = await repos.listDocuments(workspaceId);
      if (existing.length >= cfg.maxDocumentsPerWorkspace) {
        throw conflict(
          `This workspace already has ${existing.length} documents (limit ${cfg.maxDocumentsPerWorkspace}). Delete one before uploading another.`,
        );
      }
      // Create the record first so a corrupt/empty/oversize-page PDF still
      // shows up in the list as Failed with the reason, not a silent error.
      const document = await repos.createDocument(workspaceId, sanitiseFileName(req.file.originalname), {
        sizeBytes: req.file.size,
        source: "upload",
      });
      try {
        const pages = await extractPdfPages(req.file.buffer, { maxPages: cfg.maxPdfPages });
        const ingested = await ingestDocument(repos, providers, cfg, workspaceId, document, pages);
        res.status(201).json({ document: ingested });
      } catch (err) {
        // ingestDocument already marks its own failures; extraction errors
        // happen before it runs, so mark those here (idempotent either way).
        const message = err instanceof Error ? err.message : "Ingestion failed";
        await repos
          .updateDocumentStatus(workspaceId, document.id, "failed", { error: message })
          .catch(() => undefined);
        throw err;
      }
    } catch (err) {
      next(err);
    }
  });

  // One-click sample handbook so a new workspace can ask a cited question
  // immediately. Idempotent per workspace (see services/sample.ts).
  router.post("/sample", async (req, res, next) => {
    try {
      const result = await addSampleDocument(repos, providers, cfg, req.auth!.workspaceId);
      res.status(result.created ? 201 : 200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get("/sample/questions", (_req, res) => {
    res.json({ suggestedQuestions: SAMPLE_QUESTIONS });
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
