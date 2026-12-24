# DocuAsk

A RAG (retrieval-augmented generation) support desk. A business uploads its
PDFs — policies, menus, SOPs, manuals — and staff or customers ask questions
in plain language. Answers come only from the uploaded documents and carry
citations back to the source document and page. When the documents do not
contain the answer, DocuAsk says so instead of guessing.

## Why

Every business already has the answers written down somewhere; finding them
is the slow part. A generic chatbot is not the fix, because it will invent
plausible-sounding answers. DocuAsk is built around the opposite property:
grounded answers with citations, a fixed refusal when the context is
missing, and a small eval harness that measures retrieval quality instead
of assuming it.

## How it works

```
Upload PDF
  -> extract text page by page
  -> chunk (paragraph-aware, ~1200 chars, 200-char overlap)
  -> embed each chunk (Gemini embeddings)
  -> store chunks + vectors in Postgres (pgvector)

Ask a question
  -> embed the question
  -> cosine-similarity search over this workspace's chunks only (top-k)
  -> if nothing clears the similarity floor: fixed refusal, no model call
  -> otherwise: grounded prompt with numbered context blocks
  -> Gemini generation via the Interactions API
  -> answer + citations (document, page, snippet, score)
```

Key properties:

- **Tenant isolation.** Every document, chunk and usage query is scoped by
  `workspace_id` in the repository layer, so routes cannot query across
  workspaces. Covered by tests at both the SQL-builder and HTTP level.
- **Hallucination guardrails.** The prompt restricts the model to the
  retrieved context, requires bracket citations, and defines an exact
  refusal sentence. Retrieval below the similarity floor short-circuits to
  that refusal without spending a model call.
- **Cost control.** Per-workspace rate limit on the ask endpoint, a maximum
  question length, and daily per-workspace usage tracking (calls and
  tokens) for visibility and future quotas.
- **Provider boundary.** Embeddings and generation sit behind small
  interfaces. With no API key configured, a deterministic fake provider
  (hashed bag-of-words embeddings) runs the whole pipeline, so development,
  tests and the eval smoke run work offline with no credentials.
- **Graceful degradation.** The app boots without a database or API key;
  `/health` reports what is configured and DB-backed routes return a clear
  503 instead of crashing.

## API

All responses use one error shape: `{ "error": { "code", "message" } }`.
Authenticated routes need `Authorization: Bearer <token>`.

| Method | Route | Description |
| --- | --- | --- |
| GET | `/health` | Status, DB/AI configuration, model names |
| POST | `/api/auth/signup` | Create account + workspace, returns JWT |
| POST | `/api/auth/login` | Log in, returns JWT |
| POST | `/api/documents` | Upload a PDF (multipart field `file`), ingests it |
| GET | `/api/documents` | List workspace documents |
| GET | `/api/documents/:id` | One document (status, pages, chunks) |
| DELETE | `/api/documents/:id` | Delete document and its chunks |
| POST | `/api/ask` | `{ "question": "..." }` -> answer + citations |
| GET | `/api/ask/usage` | Today's ask calls and token usage for the workspace |

Document status moves `uploaded -> processing -> ready` (or `failed` with an
error message). Ingestion currently runs inside the upload request —
embedding is one batched API call, so this takes seconds — and the status
model already supports moving it to a background queue later.

## Web UI

The same server hosts a dependency-free web UI (`public/`: one HTML shell,
one stylesheet, one vanilla-JS SPA with hash routing — no build step):

- **Auth** (`#/login`, `#/signup`) — wired to the JWT endpoints; the session
  (token, user, workspace) is kept in `localStorage`, expired sessions are
  bounced back to login, and logged-out users cannot reach app views.
- **Documents** (`#/documents`) — drag-and-drop or click-to-browse PDF
  upload with progress, status badges that poll while a document is
  `uploaded`/`processing`, page/section counts, delete with confirmation,
  and a guided empty state (upload → ready → ask).
- **Ask** (`#/ask`) — chat view with example questions, a typing indicator,
  answers whose `[n]` markers and source chips open the exact cited snippet
  (document + page), a distinct "Not in your documents" state for refusals,
  and a questions-today counter from the usage endpoint. With no ready
  documents the composer is disabled and the user is sent to upload first.

The UI never fabricates answers: it renders exactly what `/api/ask`
returns. When the server runs the fake provider (no `GEMINI_API_KEY`),
`/health` says so and the sidebar shows a demo-mode note — retrieval and
citations are real, answer wording comes from the stand-in provider.

## Running it

Requirements: Node.js 20+, and for real data a PostgreSQL database with the
pgvector extension (Neon works out of the box).

```bash
npm install
cp .env.example .env   # fill in DATABASE_URL, JWT_SECRET, GEMINI_API_KEY
npm run migrate        # applies migrations/ (enables pgvector, creates tables)
npm run dev            # or: npm run build && npm start
```

Without `DATABASE_URL` and `GEMINI_API_KEY` the server still boots with the
fake provider; DB-backed routes return 503 until the database is set.

To demo the full UI + API locally with no database and no key:

```bash
DOCUASK_DEMO_MODE=1 npm run dev   # then open http://localhost:4000
```

Demo mode swaps Postgres for the in-memory repositories (same semantics,
including cosine ranking); data is lost on restart. It only activates when
`DATABASE_URL` is unset, and must never be enabled in production.

### Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `4000` | HTTP port |
| `DATABASE_URL` | — | Postgres connection string (pgvector required) |
| `JWT_SECRET` | dev placeholder | JWT signing secret; set a long random value in production |
| `JWT_EXPIRES_IN` | `7d` | Token lifetime |
| `GEMINI_API_KEY` | — | Gemini API key. Deployment environment only; never commit it |
| `GEMINI_MODEL` | `gemini-3-flash-preview` | Generation model (Interactions API); change without code edits |
| `GEMINI_EMBEDDING_MODEL` | `gemini-embedding-001` | Embedding model |
| `EMBEDDING_DIMENSIONS` | `768` | Must match the `vector(n)` column in the migration |
| `CHUNK_SIZE_CHARS` | `1200` | Target chunk size |
| `CHUNK_OVERLAP_CHARS` | `200` | Overlap carried between chunks |
| `ASK_TOP_K` | `5` | Chunks retrieved per question |
| `ASK_MIN_SIMILARITY` | `0.05` | Cosine floor below which DocuAsk refuses without a model call |
| `ASK_RATE_LIMIT_PER_MINUTE` | `20` | Per-workspace ask rate limit |
| `MAX_QUESTION_CHARS` | `500` | Maximum question length |
| `MAX_UPLOAD_MB` | `10` | Maximum PDF size |
| `DOCUASK_DEMO_MODE` | — | `1` = in-memory data for local UI demo (only without `DATABASE_URL`) |

Generation calls the Interactions API
(`POST https://generativelanguage.googleapis.com/v1beta/interactions`,
key in the `x-goog-api-key` header, body `{ "model": GEMINI_MODEL, "input": prompt }`).
Embeddings use `batchEmbedContents`. Both are parsed defensively: non-2xx
responses and unexpected shapes become clean errors, and response bodies are
never echoed back to clients.

## Tests and eval

```bash
npm test          # 47 tests, no database or API key needed
npm run eval      # retrieval eval over the sample corpus
```

Tests cover chunking, prompt grounding, citation formatting, the rate
limiter, Interactions API request construction and response parsing (mocked
fetch), tenant isolation (SQL builders, in-memory repository, and full HTTP
flow), auth, PDF upload ingestion, the no-context refusal, rate limiting,
static UI serving with SPA fallback (API misses stay JSON 404s), and demo
mode wiring. The repository interface has an in-memory implementation with the
same semantics as Postgres — including cosine ranking — so the HTTP surface
is tested end to end offline.

The eval harness (`eval/`) ingests three sample documents (refund policy,
menu/pricing, staff SOP) and scores 20 questions on whether the expected
document is retrieved in the top-k. With the fake provider it is a smoke
test (hit@5 19/20, top-1 17/20 on the sample set); with a real key it
measures actual embedding quality. Retrieval is evaluated separately from
generation because it decides whether the model ever sees the right context.

## Design decisions and trade-offs

- **Chunk size ~1200 chars with 200 overlap.** Large enough to keep a policy
  paragraph intact, small enough that citations stay specific. Overlap
  protects answers that straddle a boundary. Both are env-tunable; the eval
  harness is how a change gets justified.
- **Page-aware chunking.** Text is extracted per page so citations can name
  a page number, which is what makes an answer checkable by a human.
- **Refusal before generation.** If retrieval is weak, the model is never
  called. This is cheaper and removes the most common hallucination path.
- **One workspace per user (for now).** Documents hang off the workspace,
  not the user, so team workspaces can be added without moving ownership.
- **In-memory rate limiter.** Correct for a single instance; the interface
  is ready to move to Redis for multi-instance deployments.
- **Inline ingestion.** Simpler and honest at this scale; the status model
  (`uploaded/processing/ready/failed`) is the seam for a queue later.
- **Scanned PDFs are rejected with a clear message.** OCR is out of scope
  for the MVP rather than silently producing empty documents.

## Stack

Node.js, TypeScript, Express, PostgreSQL + pgvector, Gemini (Interactions
API for generation, batch embeddings), JWT auth, zod validation, vitest +
supertest.
