import type { AppConfig } from "../config";
import type { AiProviders } from "../providers";
import type { DocumentRecord, Repositories } from "../repositories";
import { ingestDocument, type ExtractedPage } from "./ingestion";

/**
 * Bundled sample document: a generic restaurant operations handbook.
 *
 * Purpose: a brand-new user can see the whole loop — ingest, ask, cited
 * answer, honest refusal — in under a minute, without hunting for a PDF
 * first. The content is invented for this demo (no real business), and it
 * goes through exactly the same chunk -> embed -> store pipeline as an
 * uploaded PDF, so citations point at real pages of the handbook.
 *
 * Idempotency: one sample per workspace. Re-adding returns the existing
 * ready sample instead of duplicating it; a failed sample is replaced.
 * Users can delete it like any other document.
 */

export const SAMPLE_DOCUMENT_NAME = "Sample — Restaurant Operations Handbook.pdf";

export const SAMPLE_QUESTIONS: string[] = [
  "What time does the kitchen take the last order?",
  "How much is the family combo for four, and what does it include?",
  "What is the refund policy for a wrong or cold dish?",
  "How many days of paid leave do full-time staff get?",
  "Is home delivery free, and above what order value?",
];

export const SAMPLE_PAGES: ExtractedPage[] = [
  {
    pageNumber: 1,
    text: [
      "Restaurant Operations Handbook — sample document.",
      "This handbook is a sample bundled with DocuAsk so you can try asking questions immediately. It describes a fictional neighbourhood restaurant. Replace it with your own PDFs whenever you are ready; you can delete this sample at any time.",
      "Opening hours. The restaurant is open every day from 11:00 am to 11:00 pm. The kitchen takes its last order at 10:30 pm. On public holidays the restaurant opens at 12:00 noon and closes at 10:00 pm, with the last kitchen order at 9:30 pm.",
      "Reservations. Tables for up to seven guests can be booked on the same day. Groups of eight or more need a reservation at least one day in advance. The private dining room seats 20 guests and requires a minimum spend of 8,000 rupees. A reservation is held for 15 minutes past the booked time, after which the table is released.",
    ].join("\n\n"),
  },
  {
    pageNumber: 2,
    text: [
      "Menu and pricing.",
      "Butter chicken costs 340 rupees and serves one. Paneer tikka costs 260 rupees. Dal makhani costs 220 rupees. Garlic naan costs 60 rupees per piece. Veg biryani costs 240 rupees and chicken biryani costs 320 rupees. Jain preparations, made without onion and garlic, are available on request at no extra charge.",
      "Combos and offers. The family combo for four costs 999 rupees and includes two curries, four garlic naans, jeera rice and gulab jamun for dessert. The weekday lunch thali costs 199 rupees and is served between 12:00 pm and 3:00 pm, Monday to Friday. A 10 percent discount applies to takeaway orders above 500 rupees. Offers cannot be combined with each other.",
      "Allergies. Dishes containing peanuts, tree nuts, dairy or gluten are marked on the menu. Guests with an allergy should inform the server before ordering, and the kitchen will prepare the dish in a separate pan on request.",
    ].join("\n\n"),
  },
  {
    pageNumber: 3,
    text: [
      "Refunds and replacements.",
      "If a dish arrives wrong, cold or undercooked, tell your server within 15 minutes of it being served. The kitchen will remake the dish free of charge, or remove it from the bill if you prefer — your choice. Refunds for a dish that has been mostly eaten cannot be offered.",
      "Takeaway and delivery orders. If an item is missing from a takeaway or delivery order, report it within 2 hours and the amount for the missing item is refunded to the original payment method within 5 to 7 business days. If a delivered order arrives more than 45 minutes late, the delivery fee is waived automatically.",
      "Advance bookings. The private dining room booking amount is fully refundable if cancelled at least 48 hours before the reservation. Cancellations within 48 hours receive a 50 percent refund. No-shows are not refunded.",
    ].join("\n\n"),
  },
  {
    pageNumber: 4,
    text: [
      "Home delivery.",
      "Home delivery is free on orders above 399 rupees within 5 kilometres of the restaurant. Orders below 399 rupees carry a delivery fee of 40 rupees. Delivery is available from 11:30 am to 10:30 pm every day. The average delivery time is 35 to 45 minutes; during peak dinner hours it can take up to 60 minutes.",
      "Payment. The restaurant accepts cash, cards and UPI. Split bills are supported for dine-in groups. A GST invoice with the restaurant's tax details can be requested at the counter or by email within 7 days of the visit.",
    ].join("\n\n"),
  },
  {
    pageNumber: 5,
    text: [
      "Staff policies.",
      "Opening procedure. Staff must report 30 minutes before opening. The shift lead checks the cash float of 2,000 rupees, verifies the previous day's closing report, and switches on the POS terminal. Any cash mismatch above 50 rupees must be reported to the manager immediately.",
      "Leave policy. Full-time staff receive 18 days of paid leave per year, accrued monthly. Leave requests must be submitted at least 7 days in advance. Sick leave beyond two consecutive days requires a medical certificate. Unused leave can be carried forward up to 5 days into the next year.",
      "Escalation. Customer complaints that cannot be resolved at the counter go to the shift lead. Refunds above 1,000 rupees need manager approval. Safety incidents must be logged in the incident register the same day and informed to the owner within 2 hours.",
    ].join("\n\n"),
  },
];

export interface SampleResult {
  document: DocumentRecord;
  /** False when an existing ready sample was returned unchanged. */
  created: boolean;
  suggestedQuestions: string[];
}

export async function addSampleDocument(
  repos: Repositories,
  providers: AiProviders,
  cfg: AppConfig,
  workspaceId: string,
): Promise<SampleResult> {
  const existing = (await repos.listDocuments(workspaceId)).find(
    (doc) => doc.source === "sample" && doc.name === SAMPLE_DOCUMENT_NAME,
  );
  if (existing && existing.status === "ready") {
    return { document: existing, created: false, suggestedQuestions: SAMPLE_QUESTIONS };
  }
  if (existing) {
    // A failed/partial sample should not block a fresh attempt.
    await repos.deleteDocument(workspaceId, existing.id);
  }
  const sizeBytes = SAMPLE_PAGES.reduce((sum, page) => sum + Buffer.byteLength(page.text, "utf8"), 0);
  const document = await repos.createDocument(workspaceId, SAMPLE_DOCUMENT_NAME, {
    sizeBytes,
    source: "sample",
  });
  const ingested = await ingestDocument(repos, providers, cfg, workspaceId, document, SAMPLE_PAGES);
  return { document: ingested, created: true, suggestedQuestions: SAMPLE_QUESTIONS };
}
