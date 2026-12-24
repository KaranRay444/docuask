"use strict";
/* DocuAsk web UI — vanilla JS SPA, hash routing.
   Views: #/login, #/signup, #/documents, #/ask
   Talks only to the JSON API; no answer is ever fabricated client-side. */

const root = document.getElementById("root");
const toastEl = document.getElementById("toast");
const SESSION_KEY = "docuask.session";
const MAX_QUESTION_CHARS = 500;
const REFUSAL_TEXT = "This is not covered in the uploaded documents.";

let session = loadSession();
let health = null; // /health payload, fetched once per load
let pollTimer = null;

function loadSession() {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}
function saveSession(next) {
  session = next;
  if (next) localStorage.setItem(SESSION_KEY, JSON.stringify(next));
  else localStorage.removeItem(SESSION_KEY);
}

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

let toastTimer = null;
function toast(message, isError = false) {
  toastEl.textContent = message;
  toastEl.className = "toast visible" + (isError ? " error" : "");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove("visible"), 3600);
}

/** API helper. Throws Error with the server's message on non-2xx. */
async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  if (session?.token) headers["Authorization"] = `Bearer ${session.token}`;
  let res;
  try {
    res = await fetch(path, {
      method: options.method || "GET",
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
  } catch {
    throw new Error("Could not reach the server. Check your connection and try again.");
  }
  if (res.status === 401 && session) {
    saveSession(null);
    location.hash = "#/login";
    throw new Error("Your session expired. Please log in again.");
  }
  if (res.status === 204) return null;
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.error?.message || `Request failed (${res.status})`);
  }
  return data;
}

async function loadHealth() {
  if (health) return health;
  try {
    health = await api("/health");
  } catch {
    health = { ai: "unknown", database: "unknown" };
  }
  return health;
}
const isDemoAi = () => health && !String(health.ai).startsWith("live");

const brandMark = `<span class="brand-mark"><svg viewBox="0 0 32 32" fill="none"><path d="M10 6h8l4 4v16H10z" stroke="white" stroke-width="2.2"/><path d="M13.5 15h5M13.5 19.5h5" stroke="white" stroke-width="2.2" stroke-linecap="round"/></svg></span>`;
const brand = `<span class="brand">${brandMark}DocuAsk</span>`;

/* ------------------------------------------------------------------ */
/* Routing                                                             */
/* ------------------------------------------------------------------ */
function route() {
  clearInterval(pollTimer);
  pollTimer = null;
  const hash = location.hash || "#/ask";
  if (!session) {
    if (hash === "#/signup") return renderSignup();
    return renderLogin();
  }
  if (hash === "#/documents") return renderDocuments();
  return renderAsk(); // default + #/ask; logged-in users skip auth pages
}
window.addEventListener("hashchange", route);

/* ------------------------------------------------------------------ */
/* Auth views                                                          */
/* ------------------------------------------------------------------ */
function authLayout(cardHtml) {
  root.innerHTML = `
  <div class="auth-layout">
    <aside class="auth-aside">
      <div>
        ${brand}
        <div style="height:64px"></div>
        <h1>Answers from your documents. With receipts.</h1>
        <p class="lede">Upload your policies, menus, SOPs and manuals. Ask in plain
        language and get answers that cite the exact document and page.</p>
        <ul class="auth-points">
          <li><span class="tick">✓</span><div><strong>Grounded, not guessed</strong>
            <span>Answers use only your uploaded documents — never outside knowledge.</span></div></li>
          <li><span class="tick">✓</span><div><strong>Citations on every answer</strong>
            <span>See the source document, page and snippet behind each claim.</span></div></li>
          <li><span class="tick">✓</span><div><strong>Honest refusals</strong>
            <span>When your documents don't cover it, DocuAsk says so instead of inventing.</span></div></li>
        </ul>
      </div>
      <p class="fineprint">Your workspace is private to your account. Documents are never shared across workspaces.</p>
    </aside>
    <main class="auth-main"><div class="auth-card">${cardHtml}</div></main>
  </div>`;
}

function renderLogin() {
  authLayout(`
    <span class="mobile-brand">${brand}</span>
    <h2>Welcome back</h2>
    <p class="sub">Log in to your DocuAsk workspace.</p>
    <div class="form-error" id="form-error"></div>
    <form id="login-form" novalidate>
      <div class="field">
        <label for="email">Email</label>
        <input class="input" id="email" type="email" autocomplete="email" required placeholder="you@company.com" />
      </div>
      <div class="field">
        <label for="password">Password</label>
        <input class="input" id="password" type="password" autocomplete="current-password" required placeholder="Your password" />
      </div>
      <button class="btn btn-primary btn-block" id="submit-btn" type="submit">Log in</button>
    </form>
    <p class="auth-switch">New to DocuAsk? <a href="#/signup">Create an account</a></p>
  `);
  document.getElementById("login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    await submitAuth("/api/auth/login", {
      email: document.getElementById("email").value.trim(),
      password: document.getElementById("password").value,
    });
  });
}

function renderSignup() {
  authLayout(`
    <span class="mobile-brand">${brand}</span>
    <h2>Create your workspace</h2>
    <p class="sub">Upload your first PDF in under a minute.</p>
    <div class="form-error" id="form-error"></div>
    <form id="signup-form" novalidate>
      <div class="field">
        <label for="workspace">Workspace name</label>
        <input class="input" id="workspace" type="text" autocomplete="organization" maxlength="80" placeholder="e.g. Sunrise Cafe" />
        <p class="hint">Your business or team name. You can leave this blank.</p>
      </div>
      <div class="field">
        <label for="email">Email</label>
        <input class="input" id="email" type="email" autocomplete="email" required placeholder="you@company.com" />
      </div>
      <div class="field">
        <label for="password">Password</label>
        <input class="input" id="password" type="password" autocomplete="new-password" required minlength="8" placeholder="At least 8 characters" />
      </div>
      <button class="btn btn-primary btn-block" id="submit-btn" type="submit">Create account</button>
    </form>
    <p class="auth-switch">Already have an account? <a href="#/login">Log in</a></p>
  `);
  document.getElementById("signup-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const workspaceName = document.getElementById("workspace").value.trim();
    await submitAuth("/api/auth/signup", {
      email: document.getElementById("email").value.trim(),
      password: document.getElementById("password").value,
      ...(workspaceName ? { workspaceName } : {}),
    });
  });
}

async function submitAuth(path, body) {
  const errorEl = document.getElementById("form-error");
  const btn = document.getElementById("submit-btn");
  errorEl.classList.remove("visible");
  if (!body.email || !body.password) {
    errorEl.textContent = "Enter your email and password.";
    errorEl.classList.add("visible");
    return;
  }
  btn.disabled = true;
  btn.textContent = "Please wait…";
  try {
    const result = await api(path, { method: "POST", body });
    saveSession({ token: result.token, user: result.user, workspace: result.workspace });
    location.hash = "#/documents";
    route();
  } catch (err) {
    errorEl.textContent = err.message;
    errorEl.classList.add("visible");
    btn.disabled = false;
    btn.textContent = path.endsWith("signup") ? "Create account" : "Log in";
  }
}

/* ------------------------------------------------------------------ */
/* App shell                                                           */
/* ------------------------------------------------------------------ */
const iconDocs = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M7 3h7l4 4v14H7z"/><path d="M14 3v4h4M10 13h5M10 17h5"/></svg>`;
const iconAsk = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M21 12a8 8 0 0 1-8 8H4l2.2-2.9A8 8 0 1 1 21 12z"/><path d="M9.5 10.5h.01M12.5 10.5h.01M15.5 10.5h.01" stroke-linecap="round" stroke-width="2.4"/></svg>`;

function shell(active, mainHtml) {
  root.innerHTML = `
  <div class="shell">
    <aside class="sidebar">
      ${brand}
      <div class="workspace-box">
        <div class="ws-label">Workspace</div>
        <div class="ws-name">${esc(session.workspace?.name || "My workspace")}</div>
        <div class="ws-email">${esc(session.user?.email || "")}</div>
      </div>
      <nav class="nav">
        <a href="#/documents" class="${active === "documents" ? "active" : ""}">${iconDocs}Documents</a>
        <a href="#/ask" class="${active === "ask" ? "active" : ""}">${iconAsk}Ask</a>
      </nav>
      <div class="sidebar-foot">
        <div class="usage-box" id="usage-box">Questions today<br /><strong>—</strong></div>
        <div class="demo-note" id="demo-note" hidden>
          Demo mode: no AI key is configured on the server, so answers come from a
          stand-in provider. Retrieval and citations are real; wording is not.
        </div>
        <button class="logout-btn" id="logout-btn">Log out</button>
      </div>
    </aside>
    <main class="main">${mainHtml}</main>
  </div>`;
  document.getElementById("logout-btn").addEventListener("click", () => {
    saveSession(null);
    location.hash = "#/login";
    route();
  });
  refreshUsage();
  loadHealth().then(() => {
    const note = document.getElementById("demo-note");
    if (note && isDemoAi()) note.hidden = false;
  });
}

async function refreshUsage() {
  const box = document.getElementById("usage-box");
  if (!box) return;
  try {
    const { usage } = await api("/api/ask/usage");
    box.innerHTML = `Questions today<br /><strong>${esc(usage.askCalls)}</strong>`;
  } catch {
    box.innerHTML = `Questions today<br /><strong>—</strong>`;
  }
}

/* ------------------------------------------------------------------ */
/* Documents view                                                      */
/* ------------------------------------------------------------------ */
function statusBadge(status) {
  const label = { ready: "Ready", processing: "Processing", uploaded: "Uploaded", failed: "Failed" }[status] || status;
  return `<span class="badge badge-${esc(status)}"><span class="dot"></span>${esc(label)}</span>`;
}

function formatDate(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

async function renderDocuments() {
  shell("documents", `
    <div class="page">
      <div class="page-head">
        <h1>Documents</h1>
        <p>Upload the PDFs your answers should come from — policies, menus, SOPs, manuals.
        DocuAsk reads them page by page so every answer can cite its source.</p>
      </div>
      <div class="dropzone" id="dropzone" role="button" tabindex="0" aria-label="Upload a PDF">
        <div class="dz-icon"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M12 16V4m0 0 4 4m-4-4L8 8"/><path d="M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3"/></svg></div>
        <div class="dz-title">Drop a PDF here, or click to browse</div>
        <div class="dz-sub">PDF only, up to 10 MB. Text-based PDFs work best — scanned images can't be read yet.</div>
      </div>
      <input type="file" id="file-input" accept="application/pdf,.pdf" hidden />
      <div class="upload-progress" id="upload-progress">
        <div class="up-row"><span class="up-name" id="up-name"></span><span id="up-status"></span></div>
        <div class="progress-track"><div class="progress-fill" id="up-fill"></div></div>
      </div>
      <div id="doc-area"><p style="color:var(--muted);margin-top:28px">Loading documents…</p></div>
    </div>
  `);

  const dropzone = document.getElementById("dropzone");
  const fileInput = document.getElementById("file-input");
  dropzone.addEventListener("click", () => fileInput.click());
  dropzone.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); fileInput.click(); }
  });
  ["dragenter", "dragover"].forEach((ev) =>
    dropzone.addEventListener(ev, (e) => { e.preventDefault(); dropzone.classList.add("dragging"); }));
  ["dragleave", "drop"].forEach((ev) =>
    dropzone.addEventListener(ev, (e) => { e.preventDefault(); dropzone.classList.remove("dragging"); }));
  dropzone.addEventListener("drop", (e) => {
    const file = e.dataTransfer?.files?.[0];
    if (file) uploadFile(file);
  });
  fileInput.addEventListener("change", () => {
    if (fileInput.files?.[0]) uploadFile(fileInput.files[0]);
    fileInput.value = "";
  });

  await refreshDocuments();
}

async function refreshDocuments() {
  const area = document.getElementById("doc-area");
  if (!area) return;
  let documents;
  try {
    ({ documents } = await api("/api/documents"));
  } catch (err) {
    area.innerHTML = `<div class="empty-state"><h3>Couldn't load documents</h3><p>${esc(err.message)}</p></div>`;
    return;
  }
  renderDocList(documents);
  // Poll while anything is still being ingested.
  clearInterval(pollTimer);
  if (documents.some((d) => d.status === "uploaded" || d.status === "processing")) {
    pollTimer = setInterval(refreshDocuments, 2000);
  }
}

function renderDocList(documents) {
  const area = document.getElementById("doc-area");
  if (!area) return;
  if (documents.length === 0) {
    area.innerHTML = `
      <div class="empty-state">
        <h3>No documents yet</h3>
        <p>DocuAsk answers only from what you upload. Add your first PDF above, then ask it anything.</p>
        <div class="steps">
          <div class="step"><div class="step-num">1</div><strong>Upload a PDF</strong><span>Policy, menu, SOP — anything written down</span></div>
          <div class="step"><div class="step-num">2</div><strong>Wait for “Ready”</strong><span>Usually a few seconds</span></div>
          <div class="step"><div class="step-num">3</div><strong>Ask a question</strong><span>Answers cite document and page</span></div>
        </div>
      </div>`;
    return;
  }
  const readyCount = documents.filter((d) => d.status === "ready").length;
  area.innerHTML = `
    <h2 class="doc-section-title">Your documents <span class="count">${documents.length} total · ${readyCount} ready to answer</span></h2>
    <div class="doc-list">
      ${documents.map((d) => `
        <div class="doc-row">
          <div class="doc-icon">PDF</div>
          <div class="doc-meta">
            <div class="doc-name" title="${esc(d.name)}">${esc(d.name)}</div>
            <div class="doc-sub">${[
              d.pageCount ? `${d.pageCount} page${d.pageCount === 1 ? "" : "s"}` : null,
              d.status === "ready" ? `${d.chunkCount} searchable sections` : null,
              formatDate(d.createdAt),
            ].filter(Boolean).join(" · ")}</div>
            ${d.status === "failed" && d.error ? `<div class="doc-error">${esc(d.error)}</div>` : ""}
          </div>
          ${statusBadge(d.status)}
          <button class="btn btn-danger-ghost" data-delete="${esc(d.id)}" data-name="${esc(d.name)}">Delete</button>
        </div>`).join("")}
    </div>
    ${readyCount > 0 ? `<p style="margin-top:20px;font-size:14px;color:var(--muted)">Ready when you are — <a href="#/ask">ask your documents a question →</a></p>` : ""}
  `;
  area.querySelectorAll("[data-delete]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!confirm(`Delete “${btn.dataset.name}”? Its content will no longer be used in answers.`)) return;
      btn.disabled = true;
      try {
        await api(`/api/documents/${btn.dataset.delete}`, { method: "DELETE" });
        toast("Document deleted");
        await refreshDocuments();
      } catch (err) {
        toast(err.message, true);
        btn.disabled = false;
      }
    });
  });
}

function uploadFile(file) {
  const isPdf = file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
  if (!isPdf) {
    toast("Only PDF files are supported.", true);
    return;
  }
  if (file.size > 10 * 1024 * 1024) {
    toast("That PDF is larger than 10 MB.", true);
    return;
  }
  const wrap = document.getElementById("upload-progress");
  const fill = document.getElementById("up-fill");
  const status = document.getElementById("up-status");
  document.getElementById("up-name").textContent = file.name;
  wrap.classList.add("visible");
  fill.className = "progress-fill";
  fill.style.width = "0%";
  status.textContent = "Uploading…";

  const form = new FormData();
  form.append("file", file);
  const xhr = new XMLHttpRequest();
  xhr.open("POST", "/api/documents");
  if (session?.token) xhr.setRequestHeader("Authorization", `Bearer ${session.token}`);
  xhr.upload.addEventListener("progress", (e) => {
    if (e.lengthComputable) {
      const pct = Math.round((e.loaded / e.total) * 100);
      fill.style.width = `${pct}%`;
      status.textContent = pct < 100 ? `Uploading… ${pct}%` : "Reading and indexing…";
      if (pct >= 100) fill.classList.add("indeterminate");
    }
  });
  xhr.addEventListener("load", async () => {
    wrap.classList.remove("visible");
    let data = null;
    try { data = JSON.parse(xhr.responseText); } catch { /* handled below */ }
    if (xhr.status >= 200 && xhr.status < 300) {
      const doc = data?.document;
      if (doc?.status === "failed") toast(doc.error || "That PDF could not be read.", true);
      else toast("Document ready — you can ask about it now.");
      await refreshDocuments();
    } else if (xhr.status === 401) {
      saveSession(null);
      location.hash = "#/login";
      route();
    } else {
      toast(data?.error?.message || `Upload failed (${xhr.status})`, true);
    }
  });
  xhr.addEventListener("error", () => {
    wrap.classList.remove("visible");
    toast("Upload failed. Check your connection and try again.", true);
  });
  xhr.send(form);
}

/* ------------------------------------------------------------------ */
/* Ask view                                                            */
/* ------------------------------------------------------------------ */
const EXAMPLE_QUESTIONS = [
  "What is the refund policy?",
  "What are the opening hours?",
  "How do I escalate a complaint?",
];

async function renderAsk() {
  shell("ask", `
    <div class="chat-page">
      <div class="chat-head">
        <h1>Ask your documents</h1>
        <p>Answers come only from your uploaded PDFs, with citations you can check.</p>
      </div>
      <div class="chat-scroll" id="chat-scroll">
        <p style="color:var(--muted);text-align:center;padding-top:30px">Checking your documents…</p>
      </div>
      <div class="composer-wrap">
        <form class="composer" id="composer">
          <textarea id="question" rows="1" maxlength="${MAX_QUESTION_CHARS}"
            placeholder="Ask something your documents should know…" aria-label="Your question"></textarea>
          <button class="btn btn-primary send-btn" id="send-btn" type="submit">Ask</button>
        </form>
        <div class="composer-meta">
          <span>Enter to ask · Shift+Enter for a new line</span>
          <span id="char-count">0 / ${MAX_QUESTION_CHARS}</span>
        </div>
      </div>
    </div>
  `);

  const scroll = document.getElementById("chat-scroll");
  const textarea = document.getElementById("question");
  const sendBtn = document.getElementById("send-btn");
  let readyDocs = [];
  try {
    const { documents } = await api("/api/documents");
    readyDocs = documents.filter((d) => d.status === "ready");
  } catch (err) {
    scroll.innerHTML = `<div class="empty-state"><h3>Couldn't load your documents</h3><p>${esc(err.message)}</p></div>`;
    textarea.disabled = true;
    sendBtn.disabled = true;
    return;
  }

  if (readyDocs.length === 0) {
    scroll.innerHTML = `
      <div class="chat-empty">
        <h3>Nothing to ask yet</h3>
        <p>DocuAsk answers only from your documents, and none are ready yet.
        Upload a PDF first — it takes a few seconds to become searchable.</p>
        <p style="margin-top:20px"><a class="btn btn-primary" href="#/documents">Upload a PDF</a></p>
      </div>`;
    textarea.disabled = true;
    textarea.placeholder = "Upload a document first…";
    sendBtn.disabled = true;
    return;
  }

  scroll.innerHTML = `
    <div class="chat-empty" id="chat-empty">
      <h3>What would you like to know?</h3>
      <p>Searching ${readyDocs.length} ready document${readyDocs.length === 1 ? "" : "s"} in
      ${esc(session.workspace?.name || "your workspace")}. Try one of these, or ask your own:</p>
      <div class="example-questions">
        ${EXAMPLE_QUESTIONS.map((q) => `<button type="button" class="example-q" data-q="${esc(q)}"><span>${esc(q)}</span><span class="arrow">→</span></button>`).join("")}
      </div>
    </div>`;
  scroll.querySelectorAll(".example-q").forEach((btn) => {
    btn.addEventListener("click", () => {
      textarea.value = btn.dataset.q;
      document.getElementById("composer").requestSubmit();
    });
  });

  textarea.addEventListener("input", () => {
    document.getElementById("char-count").textContent = `${textarea.value.length} / ${MAX_QUESTION_CHARS}`;
    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(textarea.scrollHeight, 140)}px`;
  });
  textarea.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      document.getElementById("composer").requestSubmit();
    }
  });
  document.getElementById("composer").addEventListener("submit", async (e) => {
    e.preventDefault();
    const question = textarea.value.trim();
    if (question.length < 3) {
      toast("Ask a slightly longer question.", true);
      return;
    }
    textarea.value = "";
    textarea.dispatchEvent(new Event("input"));
    await ask(question, scroll, sendBtn, textarea);
  });
  textarea.focus();
}

function scrollChatToBottom(scroll) {
  scroll.scrollTop = scroll.scrollHeight;
}

async function ask(question, scroll, sendBtn, textarea) {
  document.getElementById("chat-empty")?.remove();
  scroll.insertAdjacentHTML("beforeend", `
    <div class="msg msg-user"><div class="bubble">${esc(question)}</div></div>
    <div class="msg msg-assistant" id="pending-answer">
      <div class="typing" aria-label="Thinking"><span></span><span></span><span></span></div>
    </div>`);
  scrollChatToBottom(scroll);
  sendBtn.disabled = true;
  try {
    const result = await api("/api/ask", { method: "POST", body: { question } });
    document.getElementById("pending-answer")?.remove();
    scroll.insertAdjacentHTML("beforeend", renderAnswer(result));
    wireCitations(scroll.lastElementChild);
  } catch (err) {
    document.getElementById("pending-answer")?.remove();
    scroll.insertAdjacentHTML("beforeend", `
      <div class="msg msg-assistant"><div class="refusal-card">
        <span class="r-icon">⚠</span>
        <div><strong>That question couldn't be answered</strong><p>${esc(err.message)}</p></div>
      </div></div>`);
  } finally {
    sendBtn.disabled = false;
    scrollChatToBottom(scroll);
    refreshUsage();
    textarea.focus();
  }
}

function renderAnswer(result) {
  const isRefusal = result.generated === false || result.answer.trim() === REFUSAL_TEXT;
  if (isRefusal) {
    return `
    <div class="msg msg-assistant"><div class="refusal-card">
      <span class="r-icon"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.8-3.8M8.5 11h5"/></svg></span>
      <div>
        <strong>Not in your documents</strong>
        <p>Your uploaded documents don't cover this, so DocuAsk won't guess.
        Try rephrasing, or <a href="#/documents">upload a document</a> that contains the answer.</p>
      </div>
    </div></div>`;
  }
  const citations = result.citations || [];
  // Turn [n] markers in the answer into clickable reference chips.
  const answerHtml = esc(result.answer).replace(/\[(\d+)\]/g, (match, n) =>
    citations.some((c) => c.ref === Number(n))
      ? `<button type="button" class="ref" data-ref="${n}" title="Show source ${n}">${n}</button>`
      : match,
  );
  const chips = citations.map((c) => `
    <button type="button" class="citation-chip" data-ref="${c.ref}">
      <span class="chip-ref">${c.ref}</span>
      <span class="chip-doc">${esc(c.documentName)}</span>
      ${c.pageNumber ? `<span class="chip-page">p. ${c.pageNumber}</span>` : ""}
    </button>`).join("");
  const panels = citations.map((c) => `
    <div class="snippet-panel" data-panel="${c.ref}">
      <div class="snip-head">${esc(c.documentName)}${c.pageNumber ? ` <span>· page ${c.pageNumber}</span>` : ""}</div>
      <div class="snip-body">${esc(c.snippet)}</div>
    </div>`).join("");
  return `
  <div class="msg msg-assistant"><div class="answer-card">
    <div class="answer-text">${answerHtml}</div>
    ${citations.length ? `
    <div class="citations">
      <div class="citations-label">Sources — click to see the exact text</div>
      <div class="citation-chips">${chips}</div>
      ${panels}
    </div>` : ""}
  </div></div>`;
}

function wireCitations(cardEl) {
  if (!cardEl) return;
  cardEl.querySelectorAll("[data-ref]").forEach((el) => {
    el.addEventListener("click", () => {
      const panel = cardEl.querySelector(`[data-panel="${el.dataset.ref}"]`);
      if (!panel) return;
      const wasVisible = panel.classList.contains("visible");
      cardEl.querySelectorAll(".snippet-panel").forEach((p) => p.classList.remove("visible"));
      if (!wasVisible) panel.classList.add("visible");
    });
  });
}

route();
