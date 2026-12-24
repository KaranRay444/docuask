import type { NextFunction, Request, Response } from "express";
import { ZodError } from "zod";

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export const badRequest = (message: string) => new HttpError(400, "bad_request", message);
export const unauthorized = (message = "Authentication required") =>
  new HttpError(401, "unauthorized", message);
export const notFound = (message = "Not found") => new HttpError(404, "not_found", message);
export const payloadTooLarge = (message: string) => new HttpError(413, "file_too_large", message);
export const conflict = (message: string) => new HttpError(409, "conflict", message);
export const tooManyRequests = (message = "Rate limit exceeded") =>
  new HttpError(429, "rate_limited", message);
export const serviceUnavailable = (message: string) =>
  new HttpError(503, "service_unavailable", message);

/** Single error shape for the whole API: { error: { code, message } }. */
export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction): void {
  if (err instanceof ZodError) {
    const message = err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    res.status(400).json({ error: { code: "validation_error", message } });
    return;
  }
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: { code: err.code, message: err.message } });
    return;
  }
  console.error("Unhandled error:", err);
  res.status(500).json({ error: { code: "internal_error", message: "Internal server error" } });
}
