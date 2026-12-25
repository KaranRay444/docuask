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
| GET | `/api/auth/providers` | Which sign-in methods are configured (`{ emailPassword, google }`) |
| GET | `/auth/google` | Start "Continue with Google" (302 to Google) |
| GET | `/auth/google/callback` | Google OAuth redirect URI; signs in, hands session to the UI |
| POST | `/api/documents` | Upload a PDF (multipart field `file`), ingests it |
| POST | `/api/documents/sample` | Add the built-in sample handbook (idempotent per workspace) |
| GET | `/api/documents` | List workspace documents |
| GET | `/api/documents/:id` | One document (status, pages, chunks) |
| DELETE | `/api/documents/:id` | Delete document and its chunks |
| POST | `/api/ask` | `{ "question": "..." }` -> answer + citations |
| GET | `/api/ask/usage` | Today's usage, configured limits, and document counts |
| PATCH | `/api/auth/workspace` | Rename the workspace |
| DELETE | `/api/auth/me` | Delete account + workspace + documents (password-confirmed; Google-only accounts confirm by typing their email) |

Document status moves `uploaded -> processing -> ready` (or `failed` with an
error message). Ingestion currently runs inside the upload request —
embedding is one batched API call, so this takes seconds — and the status
model already supports moving it to a background queue later. Failed uploads
(corrupt, password-protected, scanned/empty, over the page limit) stay in the
document list as `failed` with the reason, and oversize files get a clean
`413` instead of a server error. Limits: 10 MB and 100 pages per PDF, 50
documents per workspace by default (all env-tunable, shown in the UI).

### Sample handbook (one-click demo)

A new workspace does not need a PDF handy: **Add sample handbook** ingests a
bundled five-page fictional restaurant operations handbook (hours, menu
pricing, refunds, delivery, staff policies) through the same
chunk → embed → store pipeline as an upload, so citations point at real
pages. It is idempotent per workspace (re-adding returns the existing copy),
labelled `Sample`, deletable like any document, and ships with suggested
questions so the first cited answer is under a minute away.

## Web UI

The same server hosts a dependency-free web UI (`public/`: one HTML shell,
one stylesheet, one vanilla-JS SPA with hash routing — no build step):

- **Landing** (`#/`) — value proposition, how it works, an illustrative cited
  answer from the sample handbook, feature/limit summary and sample CTA.
- **Auth** (`#/login`, `#/signup`) — email/password wired to the JWT
  endpoints, plus a **Continue with Google** button (shown only when the
  server has Google OAuth credentials configured — see below); the session
  (token, user, workspace) is kept in `localStorage`, expired sessions are
  bounced back to login, and logged-out users cannot reach app views.
- **Documents** (`#/documents`) — one-click sample handbook card, drag-and-drop
  or click-to-browse PDF upload with progress and stated limits, workspace
  stats (documents/ready/pages/sections), name filter, status badges that poll
  while a document is `uploaded`/`processing`, size/page/section metadata,
  failed documents with the reason and retry guidance, delete with
  confirmation, and a guided empty state.
- **Ask** (`#/ask`) — chat view with example questions, a typing indicator,
  answers whose `[n]` markers and source chips open the exact cited snippet
  (document + page), a distinct "Not in your documents" state for refusals,
  a questions-today counter from the usage endpoint, copy-answer, chat
  history kept for the browser session with a clear-chat action, and
  sample-aware suggested questions when the handbook is present. With no
  ready documents the composer is disabled and the user can add the sample
  or upload first.
- **Settings** (`#/settings`) — rename the workspace, today's usage (questions
  and tokens), document counts, all configured limits, and password-confirmed
  account deletion (cascades to workspace, documents and chunks).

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
| `MAX_PDF_PAGES` | `100` | Maximum pages per PDF |
| `MAX_DOCUMENTS_PER_WORKSPACE` | `50` | Maximum documents per workspace |
| `DOCUASK_DEMO_MODE` | — | `1` = in-memory data for local UI demo (only without `DATABASE_URL`) |
| `GOOGLE_CLIENT_ID` | — | Google OAuth web client ID; with the secret, enables "Continue with Google" |
| `GOOGLE_CLIENT_SECRET` | — | Google OAuth client secret. Deployment environment only; never commit it |
| `GOOGLE_REDIRECT_URI` | derived | Exact OAuth redirect URI registered in Google Cloud Console (see below) |
| `APP_BASE_URL` | — | Public base URL, used to derive the redirect URI when `GOOGLE_REDIRECT_URI` is unset |

### Continue with Google (optional)

Email/password sign-in always works. To also offer Google sign-in:

1. Open [Google Cloud Console](https://console.cloud.google.com/) and pick
   (or create) a project.
2. Go to **APIs & Services → OAuth consent screen**. Choose **External**,
   set the app name (DocuAsk), support email and developer contact email,
   add the scopes `openid`, `email` and `profile` (the defaults), then
   **Publish app** so any Google account can sign in (while the app is in
   "Testing", only listed test users can).
3. Go to **APIs & Services → Credentials → Create credentials → OAuth
   client ID**. Application type: **Web application**. Name it e.g.
   `DocuAsk web`.
4. Under **Authorized redirect URIs** add exactly:

   ```
   https://docuask.karanrajbhar.in/auth/google/callback
   ```

   For local development you may add a second one:
   `http://localhost:4000/auth/google/callback`. No JavaScript origins are
   needed — the flow is fully server-side.
5. Copy the **Client ID** and **Client secret** into the deployment
   environment (e.g. Vercel → Project → Settings → Environment Variables,
   Production), then redeploy:

   ```
   GOOGLE_CLIENT_ID=<client id>.apps.googleusercontent.com
   GOOGLE_CLIENT_SECRET=<client secret>
   GOOGLE_REDIRECT_URI=https://docuask.karanrajbhar.in/auth/google/callback
   APP_BASE_URL=https://docuask.karanrajbhar.in
   ```

   `GOOGLE_REDIRECT_URI` must match step 4 character for character. The
   secret belongs in the deployment environment only — never in the repo.

How it behaves once configured (authorization-code flow with `state`
CSRF protection, PKCE and `nonce`; the id_token signature is verified
against Google's JWKS before anything is trusted):

- **New email** → a passwordless account + default workspace is created
  (name/avatar from Google), exactly like signup.
- **Same email as an existing account** → the Google identity is linked
  to that account. Password, workspace and documents are kept, so both
  sign-in methods land in the same workspace. Linking requires Google to
  report the email as verified; an unverified Google email is refused,
  and an email already linked to a different Google account is refused
  rather than re-linked.
- The session issued is the same JWT as password login. Google-only
  accounts delete themselves from Settings by typing their email
  (password accounts still confirm with their password).
- **Not configured** (either credential missing) → the Google button is
  hidden, `/health` reports `googleAuth: "not configured"`, and
  `/auth/google` redirects back to login with a friendly message.

Generation calls the Interactions API
(`POST https://generativelanguage.googleapis.com/v1beta/interactions`,
key in the `x-goog-api-key` header, body `{ "model": GEMINI_MODEL, "input": prompt }`).
Embeddings use `batchEmbedContents`. Both are parsed defensively: non-2xx
responses and unexpected shapes become clean errors, and response bodies are
never echoed back to clients.

## Tests and eval

```bash
npm test          # 81 tests, no database or API key needed
npm run eval      # retrieval eval over the sample corpus
```

Tests cover chunking, prompt grounding, citation formatting, the rate
limiter, Interactions API request construction and response parsing (mocked
fetch), tenant isolation (SQL builders, in-memory repository, and full HTTP
flow), auth, PDF upload ingestion, the sample handbook flow (add, idempotency,
cited answer, refusal, delete/re-add), ingestion errors (corrupt, renamed
non-PDF, empty/scanned, password-protected message mapping), size/page/document
limits, usage+limits reporting, workspace rename and account deletion, the
no-context refusal, rate limiting, Google sign-in (mocked token/JWKS
endpoints with real RS256 id_tokens: new-account creation, existing-email
linking preserving data, unverified-email and different-account refusal,
state/cookie tampering, bad signature/audience/nonce/expiry, and the
unconfigured state), landing/settings UI markers, static UI
serving with SPA fallback (API misses stay JSON 404s), and demo mode wiring. The repository interface has an in-memory implementation with the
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
