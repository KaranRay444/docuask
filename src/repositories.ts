import { randomUUID } from "node:crypto";
import { query, toVectorLiteral, withTransaction } from "./db";
import type { RetrievedChunk } from "./services/prompt";

/**
 * Repository layer. Every document/chunk/usage operation takes a
 * workspaceId and filters on it — tenant isolation lives here, not in the
 * routes, so a route cannot accidentally query across workspaces.
 *
 * Two implementations: Postgres (production) and in-memory (tests and the
 * eval smoke run). The in-memory one mirrors the same semantics, including
 * cosine-similarity ranking, so tests exercise real behaviour without a DB.
 */

export type DocumentStatus = "uploaded" | "processing" | "ready" | "failed";

export interface UserRecord {
  id: string;
  email: string;
  /** Null for Google-only accounts (no password was ever set). */
  passwordHash: string | null;
  /** Display name from Google profile, when linked. */
  name: string | null;
  avatarUrl: string | null;
  /** Google account id (`sub` claim) once linked; null otherwise. */
  googleSub: string | null;
  emailVerified: boolean;
}

/** Profile fields captured from a verified Google id_token. */
export interface GoogleProfileFields {
  googleSub: string;
  name: string | null;
  avatarUrl: string | null;
}

export interface WorkspaceRecord {
  id: string;
  ownerId: string;
  name: string;
}

export type DocumentSource = "upload" | "sample";

export interface DocumentRecord {
  id: string;
  workspaceId: string;
  name: string;
  status: DocumentStatus;
  pageCount: number | null;
  chunkCount: number;
  error: string | null;
  sizeBytes: number | null;
  source: DocumentSource;
  createdAt: string;
}

export interface CreateDocumentOptions {
  sizeBytes?: number | null;
  source?: DocumentSource;
}

export interface ChunkInsert {
  chunkIndex: number;
  pageNumber: number | null;
  content: string;
  embedding: number[];
}

export interface UsageRecord {
  workspaceId: string;
  day: string;
  askCalls: number;
  inputTokens: number;
  outputTokens: number;
}

export interface Repositories {
  createUserWithWorkspace(email: string, passwordHash: string, workspaceName: string): Promise<{ user: UserRecord; workspace: WorkspaceRecord }>;
  /** Google sign-up: passwordless user (email already verified by Google) + default workspace. */
  createGoogleUserWithWorkspace(email: string, profile: GoogleProfileFields, workspaceName: string): Promise<{ user: UserRecord; workspace: WorkspaceRecord }>;
  findUserByEmail(email: string): Promise<UserRecord | null>;
  findUserByGoogleSub(googleSub: string): Promise<UserRecord | null>;
  /**
   * Link a Google identity to an existing account (same verified email),
   * refreshing name/avatar and marking the email verified. The account,
   * its password and its workspace are untouched.
   */
  linkGoogleAccount(userId: string, profile: GoogleProfileFields): Promise<UserRecord | null>;
  findWorkspaceByOwner(ownerId: string): Promise<WorkspaceRecord | null>;
  renameWorkspace(ownerId: string, name: string): Promise<WorkspaceRecord | null>;
  deleteUser(userId: string): Promise<boolean>;

  createDocument(workspaceId: string, name: string, options?: CreateDocumentOptions): Promise<DocumentRecord>;
  listDocuments(workspaceId: string): Promise<DocumentRecord[]>;
  getDocument(workspaceId: string, documentId: string): Promise<DocumentRecord | null>;
  updateDocumentStatus(
    workspaceId: string,
    documentId: string,
    status: DocumentStatus,
    patch?: { pageCount?: number | null; chunkCount?: number; error?: string | null },
  ): Promise<void>;
  deleteDocument(workspaceId: string, documentId: string): Promise<boolean>;

  replaceChunks(workspaceId: string, documentId: string, chunks: ChunkInsert[]): Promise<void>;
  searchChunks(workspaceId: string, embedding: number[], topK: number): Promise<RetrievedChunk[]>;

  recordUsage(workspaceId: string, inputTokens: number | null, outputTokens: number | null): Promise<void>;
  getUsageToday(workspaceId: string): Promise<UsageRecord>;
}

/* ------------------------------------------------------------------ */
/* SQL builders (exported so tenant isolation is unit-testable)        */
/* ------------------------------------------------------------------ */

export function buildChunkSearchQuery(workspaceId: string, embedding: number[], topK: number) {
  return {
    text: `
      SELECT c.document_id, d.name AS document_name, c.chunk_index,
             c.page_number, c.content,
             1 - (c.embedding <=> $2::vector) AS score
      FROM chunks c
      JOIN documents d ON d.id = c.document_id
      WHERE c.workspace_id = $1
        AND d.workspace_id = $1
        AND d.status = 'ready'
      ORDER BY c.embedding <=> $2::vector
      LIMIT $3`,
    params: [workspaceId, toVectorLiteral(embedding), topK] as unknown[],
  };
}

export function buildListDocumentsQuery(workspaceId: string) {
  return {
    text: `SELECT id, workspace_id, name, status, page_count, chunk_count, error, size_bytes, source, created_at
           FROM documents WHERE workspace_id = $1 ORDER BY created_at DESC`,
    params: [workspaceId] as unknown[],
  };
}

export function buildGetDocumentQuery(workspaceId: string, documentId: string) {
  return {
    text: `SELECT id, workspace_id, name, status, page_count, chunk_count, error, size_bytes, source, created_at
           FROM documents WHERE workspace_id = $1 AND id = $2`,
    params: [workspaceId, documentId] as unknown[],
  };
}

export function buildDeleteDocumentQuery(workspaceId: string, documentId: string) {
  return {
    text: `DELETE FROM documents WHERE workspace_id = $1 AND id = $2 RETURNING id`,
    params: [workspaceId, documentId] as unknown[],
  };
}

/* ------------------------------------------------------------------ */
/* Postgres implementation                                             */
/* ------------------------------------------------------------------ */

interface DocumentRow {
  id: string;
  workspace_id: string;
  name: string;
  status: DocumentStatus;
  page_count: number | null;
  chunk_count: number;
  error: string | null;
  size_bytes: string | number | null;
  source: DocumentSource | null;
  created_at: Date | string;
}

function mapDocument(row: DocumentRow): DocumentRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    name: row.name,
    status: row.status,
    pageCount: row.page_count,
    chunkCount: row.chunk_count,
    error: row.error,
    sizeBytes: row.size_bytes === null || row.size_bytes === undefined ? null : Number(row.size_bytes),
    source: row.source === "sample" ? "sample" : "upload",
    createdAt: new Date(row.created_at).toISOString(),
  };
}

interface UserRow {
  id: string;
  email: string;
  password_hash: string | null;
  name: string | null;
  avatar_url: string | null;
  google_sub: string | null;
  email_verified: boolean | null;
}

const USER_COLUMNS = "id, email, password_hash, name, avatar_url, google_sub, email_verified";

function mapUser(row: UserRow): UserRecord {
  return {
    id: row.id,
    email: row.email,
    passwordHash: row.password_hash,
    name: row.name ?? null,
    avatarUrl: row.avatar_url ?? null,
    googleSub: row.google_sub ?? null,
    emailVerified: row.email_verified === true,
  };
}

export class PgRepositories implements Repositories {
  async createUserWithWorkspace(email: string, passwordHash: string, workspaceName: string) {
    return withTransaction(async (client) => {
      const userResult = await client.query(
        `INSERT INTO users (email, password_hash) VALUES ($1, $2)
         RETURNING ${USER_COLUMNS}`,
        [email, passwordHash],
      );
      const userRow = userResult.rows[0] as UserRow;
      const workspaceResult = await client.query(
        `INSERT INTO workspaces (owner_id, name) VALUES ($1, $2)
         RETURNING id, owner_id, name`,
        [userRow.id, workspaceName],
      );
      const workspaceRow = workspaceResult.rows[0];
      return {
        user: mapUser(userRow),
        workspace: { id: workspaceRow.id, ownerId: workspaceRow.owner_id, name: workspaceRow.name },
      };
    });
  }

  async createGoogleUserWithWorkspace(email: string, profile: GoogleProfileFields, workspaceName: string) {
    return withTransaction(async (client) => {
      const userResult = await client.query(
        `INSERT INTO users (email, password_hash, name, avatar_url, google_sub, email_verified)
         VALUES ($1, NULL, $2, $3, $4, TRUE)
         RETURNING ${USER_COLUMNS}`,
        [email, profile.name, profile.avatarUrl, profile.googleSub],
      );
      const userRow = userResult.rows[0] as UserRow;
      const workspaceResult = await client.query(
        `INSERT INTO workspaces (owner_id, name) VALUES ($1, $2)
         RETURNING id, owner_id, name`,
        [userRow.id, workspaceName],
      );
      const workspaceRow = workspaceResult.rows[0];
      return {
        user: mapUser(userRow),
        workspace: { id: workspaceRow.id, ownerId: workspaceRow.owner_id, name: workspaceRow.name },
      };
    });
  }

  async findUserByEmail(email: string): Promise<UserRecord | null> {
    const rows = await query<UserRow>(`SELECT ${USER_COLUMNS} FROM users WHERE email = $1`, [email]);
    return rows[0] ? mapUser(rows[0]) : null;
  }

  async findUserByGoogleSub(googleSub: string): Promise<UserRecord | null> {
    const rows = await query<UserRow>(`SELECT ${USER_COLUMNS} FROM users WHERE google_sub = $1`, [googleSub]);
    return rows[0] ? mapUser(rows[0]) : null;
  }

  async linkGoogleAccount(userId: string, profile: GoogleProfileFields): Promise<UserRecord | null> {
    const rows = await query<UserRow>(
      `UPDATE users
       SET google_sub = $2,
           name = COALESCE($3, name),
           avatar_url = COALESCE($4, avatar_url),
           email_verified = TRUE
       WHERE id = $1
       RETURNING ${USER_COLUMNS}`,
      [userId, profile.googleSub, profile.name, profile.avatarUrl],
    );
    return rows[0] ? mapUser(rows[0]) : null;
  }

  async findWorkspaceByOwner(ownerId: string): Promise<WorkspaceRecord | null> {
    const rows = await query<{ id: string; owner_id: string; name: string }>(
      `SELECT id, owner_id, name FROM workspaces WHERE owner_id = $1 ORDER BY created_at LIMIT 1`,
      [ownerId],
    );
    const row = rows[0];
    return row ? { id: row.id, ownerId: row.owner_id, name: row.name } : null;
  }

  async renameWorkspace(ownerId: string, name: string): Promise<WorkspaceRecord | null> {
    const rows = await query<{ id: string; owner_id: string; name: string }>(
      `UPDATE workspaces SET name = $2
       WHERE id = (SELECT id FROM workspaces WHERE owner_id = $1 ORDER BY created_at LIMIT 1)
       RETURNING id, owner_id, name`,
      [ownerId, name],
    );
    const row = rows[0];
    return row ? { id: row.id, ownerId: row.owner_id, name: row.name } : null;
  }

  async deleteUser(userId: string): Promise<boolean> {
    // Cascades: workspaces -> documents/chunks/usage (FK ON DELETE CASCADE).
    const rows = await query<{ id: string }>(`DELETE FROM users WHERE id = $1 RETURNING id`, [userId]);
    return rows.length > 0;
  }

  async createDocument(
    workspaceId: string,
    name: string,
    options: CreateDocumentOptions = {},
  ): Promise<DocumentRecord> {
    const rows = await query<DocumentRow>(
      `INSERT INTO documents (workspace_id, name, size_bytes, source) VALUES ($1, $2, $3, $4)
       RETURNING id, workspace_id, name, status, page_count, chunk_count, error, size_bytes, source, created_at`,
      [workspaceId, name, options.sizeBytes ?? null, options.source ?? "upload"],
    );
    return mapDocument(rows[0]);
  }

  async listDocuments(workspaceId: string): Promise<DocumentRecord[]> {
    const { text, params } = buildListDocumentsQuery(workspaceId);
    const rows = await query<DocumentRow>(text, params);
    return rows.map(mapDocument);
  }

  async getDocument(workspaceId: string, documentId: string): Promise<DocumentRecord | null> {
    const { text, params } = buildGetDocumentQuery(workspaceId, documentId);
    const rows = await query<DocumentRow>(text, params);
    return rows[0] ? mapDocument(rows[0]) : null;
  }

  async updateDocumentStatus(
    workspaceId: string,
    documentId: string,
    status: DocumentStatus,
    patch: { pageCount?: number | null; chunkCount?: number; error?: string | null } = {},
  ): Promise<void> {
    await query(
      `UPDATE documents
       SET status = $3,
           page_count = COALESCE($4, page_count),
           chunk_count = COALESCE($5, chunk_count),
           error = $6,
           updated_at = now()
       WHERE workspace_id = $1 AND id = $2`,
      [
        workspaceId,
        documentId,
        status,
        patch.pageCount ?? null,
        patch.chunkCount ?? null,
        patch.error ?? null,
      ],
    );
  }

  async deleteDocument(workspaceId: string, documentId: string): Promise<boolean> {
    const { text, params } = buildDeleteDocumentQuery(workspaceId, documentId);
    const rows = await query<{ id: string }>(text, params);
    return rows.length > 0;
  }

  async replaceChunks(workspaceId: string, documentId: string, chunks: ChunkInsert[]): Promise<void> {
    await withTransaction(async (client) => {
      await client.query(`DELETE FROM chunks WHERE workspace_id = $1 AND document_id = $2`, [
        workspaceId,
        documentId,
      ]);
      for (const chunk of chunks) {
        await client.query(
          `INSERT INTO chunks (workspace_id, document_id, chunk_index, page_number, content, embedding)
           VALUES ($1, $2, $3, $4, $5, $6::vector)`,
          [
            workspaceId,
            documentId,
            chunk.chunkIndex,
            chunk.pageNumber,
            chunk.content,
            toVectorLiteral(chunk.embedding),
          ],
        );
      }
    });
  }

  async searchChunks(workspaceId: string, embedding: number[], topK: number): Promise<RetrievedChunk[]> {
    const { text, params } = buildChunkSearchQuery(workspaceId, embedding, topK);
    const rows = await query<{
      document_id: string;
      document_name: string;
      chunk_index: number;
      page_number: number | null;
      content: string;
      score: number;
    }>(text, params);
    return rows.map((row) => ({
      documentId: row.document_id,
      documentName: row.document_name,
      chunkIndex: row.chunk_index,
      pageNumber: row.page_number,
      content: row.content,
      score: Number(row.score),
    }));
  }

  async recordUsage(workspaceId: string, inputTokens: number | null, outputTokens: number | null): Promise<void> {
    await query(
      `INSERT INTO usage_daily (workspace_id, day, ask_calls, input_tokens, output_tokens)
       VALUES ($1, CURRENT_DATE, 1, $2, $3)
       ON CONFLICT (workspace_id, day) DO UPDATE
       SET ask_calls = usage_daily.ask_calls + 1,
           input_tokens = usage_daily.input_tokens + EXCLUDED.input_tokens,
           output_tokens = usage_daily.output_tokens + EXCLUDED.output_tokens`,
      [workspaceId, inputTokens ?? 0, outputTokens ?? 0],
    );
  }

  async getUsageToday(workspaceId: string): Promise<UsageRecord> {
    const rows = await query<{
      day: Date | string;
      ask_calls: number;
      input_tokens: string | number;
      output_tokens: string | number;
    }>(
      `SELECT day, ask_calls, input_tokens, output_tokens
       FROM usage_daily WHERE workspace_id = $1 AND day = CURRENT_DATE`,
      [workspaceId],
    );
    const row = rows[0];
    return {
      workspaceId,
      day: row ? new Date(row.day).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10),
      askCalls: row?.ask_calls ?? 0,
      inputTokens: Number(row?.input_tokens ?? 0),
      outputTokens: Number(row?.output_tokens ?? 0),
    };
  }
}

/* ------------------------------------------------------------------ */
/* In-memory implementation (tests / eval smoke run)                   */
/* ------------------------------------------------------------------ */

function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

interface StoredChunk extends ChunkInsert {
  workspaceId: string;
  documentId: string;
}

export class InMemoryRepositories implements Repositories {
  private users: UserRecord[] = [];
  private workspaces: WorkspaceRecord[] = [];
  private documents: DocumentRecord[] = [];
  private chunks: StoredChunk[] = [];
  private usage = new Map<string, UsageRecord>();

  async createUserWithWorkspace(email: string, passwordHash: string, workspaceName: string) {
    if (this.users.some((u) => u.email === email)) {
      throw Object.assign(new Error("duplicate email"), { code: "23505" });
    }
    const user: UserRecord = {
      id: randomUUID(),
      email,
      passwordHash,
      name: null,
      avatarUrl: null,
      googleSub: null,
      emailVerified: false,
    };
    const workspace: WorkspaceRecord = { id: randomUUID(), ownerId: user.id, name: workspaceName };
    this.users.push(user);
    this.workspaces.push(workspace);
    return { user: { ...user }, workspace: { ...workspace } };
  }

  async createGoogleUserWithWorkspace(email: string, profile: GoogleProfileFields, workspaceName: string) {
    if (this.users.some((u) => u.email === email || u.googleSub === profile.googleSub)) {
      throw Object.assign(new Error("duplicate email or google account"), { code: "23505" });
    }
    const user: UserRecord = {
      id: randomUUID(),
      email,
      passwordHash: null,
      name: profile.name,
      avatarUrl: profile.avatarUrl,
      googleSub: profile.googleSub,
      emailVerified: true,
    };
    const workspace: WorkspaceRecord = { id: randomUUID(), ownerId: user.id, name: workspaceName };
    this.users.push(user);
    this.workspaces.push(workspace);
    return { user: { ...user }, workspace: { ...workspace } };
  }

  async findUserByEmail(email: string): Promise<UserRecord | null> {
    const user = this.users.find((u) => u.email === email);
    return user ? { ...user } : null;
  }

  async findUserByGoogleSub(googleSub: string): Promise<UserRecord | null> {
    const user = this.users.find((u) => u.googleSub === googleSub);
    return user ? { ...user } : null;
  }

  async linkGoogleAccount(userId: string, profile: GoogleProfileFields): Promise<UserRecord | null> {
    const user = this.users.find((u) => u.id === userId);
    if (!user) return null;
    if (this.users.some((u) => u.id !== userId && u.googleSub === profile.googleSub)) {
      throw Object.assign(new Error("google account already linked"), { code: "23505" });
    }
    user.googleSub = profile.googleSub;
    if (profile.name) user.name = profile.name;
    if (profile.avatarUrl) user.avatarUrl = profile.avatarUrl;
    user.emailVerified = true;
    return { ...user };
  }

  async findWorkspaceByOwner(ownerId: string): Promise<WorkspaceRecord | null> {
    return this.workspaces.find((w) => w.ownerId === ownerId) ?? null;
  }

  async renameWorkspace(ownerId: string, name: string): Promise<WorkspaceRecord | null> {
    const workspace = this.workspaces.find((w) => w.ownerId === ownerId);
    if (!workspace) return null;
    workspace.name = name;
    return { ...workspace };
  }

  async deleteUser(userId: string): Promise<boolean> {
    const before = this.users.length;
    const workspaceIds = new Set(
      this.workspaces.filter((w) => w.ownerId === userId).map((w) => w.id),
    );
    this.users = this.users.filter((u) => u.id !== userId);
    if (this.users.length === before) return false;
    this.workspaces = this.workspaces.filter((w) => w.ownerId !== userId);
    this.documents = this.documents.filter((d) => !workspaceIds.has(d.workspaceId));
    this.chunks = this.chunks.filter((c) => !workspaceIds.has(c.workspaceId));
    for (const key of [...this.usage.keys()]) {
      if (workspaceIds.has(key.split(":")[0])) this.usage.delete(key);
    }
    return true;
  }

  async createDocument(
    workspaceId: string,
    name: string,
    options: CreateDocumentOptions = {},
  ): Promise<DocumentRecord> {
    const doc: DocumentRecord = {
      id: randomUUID(),
      workspaceId,
      name,
      status: "uploaded",
      pageCount: null,
      chunkCount: 0,
      error: null,
      sizeBytes: options.sizeBytes ?? null,
      source: options.source ?? "upload",
      createdAt: new Date().toISOString(),
    };
    this.documents.push(doc);
    return { ...doc };
  }

  async listDocuments(workspaceId: string): Promise<DocumentRecord[]> {
    return this.documents
      .filter((d) => d.workspaceId === workspaceId)
      .map((d) => ({ ...d }))
      .reverse();
  }

  async getDocument(workspaceId: string, documentId: string): Promise<DocumentRecord | null> {
    const doc = this.documents.find((d) => d.workspaceId === workspaceId && d.id === documentId);
    return doc ? { ...doc } : null;
  }

  async updateDocumentStatus(
    workspaceId: string,
    documentId: string,
    status: DocumentStatus,
    patch: { pageCount?: number | null; chunkCount?: number; error?: string | null } = {},
  ): Promise<void> {
    const doc = this.documents.find((d) => d.workspaceId === workspaceId && d.id === documentId);
    if (!doc) return;
    doc.status = status;
    if (patch.pageCount !== undefined && patch.pageCount !== null) doc.pageCount = patch.pageCount;
    if (patch.chunkCount !== undefined) doc.chunkCount = patch.chunkCount;
    doc.error = patch.error ?? null;
  }

  async deleteDocument(workspaceId: string, documentId: string): Promise<boolean> {
    const before = this.documents.length;
    this.documents = this.documents.filter(
      (d) => !(d.workspaceId === workspaceId && d.id === documentId),
    );
    if (this.documents.length === before) return false;
    this.chunks = this.chunks.filter(
      (c) => !(c.workspaceId === workspaceId && c.documentId === documentId),
    );
    return true;
  }

  async replaceChunks(workspaceId: string, documentId: string, chunks: ChunkInsert[]): Promise<void> {
    this.chunks = this.chunks.filter(
      (c) => !(c.workspaceId === workspaceId && c.documentId === documentId),
    );
    for (const chunk of chunks) {
      this.chunks.push({ ...chunk, workspaceId, documentId });
    }
  }

  async searchChunks(workspaceId: string, embedding: number[], topK: number): Promise<RetrievedChunk[]> {
    const readyDocs = new Map(
      this.documents
        .filter((d) => d.workspaceId === workspaceId && d.status === "ready")
        .map((d) => [d.id, d]),
    );
    return this.chunks
      .filter((c) => c.workspaceId === workspaceId && readyDocs.has(c.documentId))
      .map((c) => ({
        documentId: c.documentId,
        documentName: readyDocs.get(c.documentId)!.name,
        chunkIndex: c.chunkIndex,
        pageNumber: c.pageNumber,
        content: c.content,
        score: cosineSimilarity(embedding, c.embedding),
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }

  async recordUsage(workspaceId: string, inputTokens: number | null, outputTokens: number | null): Promise<void> {
    const day = new Date().toISOString().slice(0, 10);
    const key = `${workspaceId}:${day}`;
    const existing = this.usage.get(key) ?? {
      workspaceId,
      day,
      askCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
    };
    existing.askCalls += 1;
    existing.inputTokens += inputTokens ?? 0;
    existing.outputTokens += outputTokens ?? 0;
    this.usage.set(key, existing);
  }

  async getUsageToday(workspaceId: string): Promise<UsageRecord> {
    const day = new Date().toISOString().slice(0, 10);
    return (
      this.usage.get(`${workspaceId}:${day}`) ?? {
        workspaceId,
        day,
        askCalls: 0,
        inputTokens: 0,
        outputTokens: 0,
      }
    );
  }
}
