"use strict";
/* DocuAsk web UI — vanilla JS SPA, hash routing.
   Views: #/login, #/signup, #/documents, #/ask
   Talks only to the JSON API; no answer is ever fabricated client-side. */

const root = document.getElementById("root");
const toastEl = document.getElementById("toast");
const SESSION_KEY = "docuask.session";
const MAX_QUESTION_CHARS = 500;
const REFUSAL_TEXT = "This is not covered in the uploaded documents.";
const SAMPLE_QUESTIONS = [
  "What time does the kitchen take the last order?",
  "How much is the family combo for four, and what does it include?",
  "What is the refund policy for a wrong or cold dish?",
  "How many days of paid leave do full-time staff get?",
  "Is home delivery free, and above what order value?",
];
const GENERIC_QUESTIONS = [
  "What is the refund policy?",
  "What are the opening hours?",
  "How do I escalate a complaint?",
];

function formatBytes(bytes) {
  if (!bytes && bytes !== 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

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

/* Sign-in methods this deployment offers (Google button shows only when
   the server has OAuth credentials configured). */
let authProviders = null;
async function loadAuthProviders() {
  if (authProviders) return authProviders;
  try {
    authProviders = await api("/api/auth/providers");
  } catch {
    authProviders = { emailPassword: true, google: false };
  }
  return authProviders;
}

const googleLogo = `<svg class="google-logo" viewBox="0 0 48 48" aria-hidden="true"><path fill="#FFC107" d="M43.6 20.1H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.9 1.2 8 3l5.7-5.7C34.3 6.1 29.3 4 24 4 13 4 4 13 4 24s9 20 20 20 20-9 20-20c0-1.3-.1-2.6-.4-3.9z"/><path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.9 1.2 8 3l5.7-5.7C34.3 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.1H42V20H24v8h11.3c-.8 2.3-2.3 4.3-4.1 5.6l6.2 5.2C36.9 39.2 44 34 44 24c0-1.3-.1-2.6-.4-3.9z"/></svg>`;

/** "Continue with Google" + divider, or nothing when not configured. */
function googleAuthHtml(providers) {
  if (!providers?.google) return "";
  return `
    <a class="btn btn-google btn-block" href="/auth/google">${googleLogo}<span>Continue with Google</span></a>
    <div class="auth-divider" aria-hidden="true"><span>or</span></div>`;
}

/* Fixed messages for the error codes the OAuth callback redirects with. */
const AUTH_ERROR_MESSAGES = {
  google_not_configured: "Google sign-in is not set up on this deployment yet. Use email and password.",
  google_cancelled: "Google sign-in was cancelled. You can try again, or use email and password.",
  google_unverified: "Your Google account email is not verified, so it can't be used to sign in. Verify it with Google, or use email and password.",
  google_conflict: "This email is already linked to a different Google account. Sign in with your password instead.",
  google_failed: "Google sign-in didn't complete. Please try again, or use email and password.",
};
function authErrorHtml(code) {
  const message = AUTH_ERROR_MESSAGES[code];
  return message ? `<div class="form-error visible">${esc(message)}</div>` : "";
}

const brandMark = `<span class="brand-mark"><svg viewBox="0 0 32 32" fill="none"><path d="M10 6h8l4 4v16H10z" stroke="white" stroke-width="2.2"/><path d="M13.5 15h5M13.5 19.5h5" stroke="white" stroke-width="2.2" stroke-linecap="round"/></svg></span>`;
const brand = `<span class="brand">${brandMark}DocuAsk</span>`;

/* ------------------------------------------------------------------ */
/* Routing                                                             */
/* ------------------------------------------------------------------ */
function route() {
  clearInterval(pollTimer);
  pollTimer = null;
  const hash = location.hash || "#/";
  // Hash routes may carry a query (e.g. #/login?auth_error=google_failed
  // after a Google sign-in attempt); route on the path part only.
  const [hashPath, hashQuery = ""] = hash.split("?");
  const query = new URLSearchParams(hashQuery);
  if (["#how", "#features", "#sample"].includes(hashPath)) {
    const target = document.getElementById(hashPath.slice(1));
    if (target) { target.scrollIntoView({ behavior: "smooth" }); return; }
    renderLanding().then(() =>
      document.getElementById(hashPath.slice(1))?.scrollIntoView({ behavior: "smooth" }));
    return;
  }
  if (hashPath === "#/" || hashPath === "#" || hashPath === "") return renderLanding();
  if (!session) {
    if (hashPath === "#/signup") return renderSignup();
    return renderLogin(query.get("auth_error"));
  }
  if (hashPath === "#/documents") return renderDocuments();
  if (hashPath === "#/settings") return renderSettings();
  if (hashPath === "#/login" || hashPath === "#/signup") { location.hash = "#/ask"; return; }
  return renderAsk();
}
window.addEventListener("hashchange", route);


/* ------------------------------------------------------------------ */
/* Landing page                                                        */
/* ------------------------------------------------------------------ */
async function renderLanding() {
  await loadHealth();
  const limits = health?.limits || {};
  const maxMb = limits.maxUploadMb || 10;
  const maxPages = limits.maxPdfPages || 100;
  const cta = session
    ? `<a class="btn btn-primary btn-lg" href="#/ask">Open your workspace</a>
       <a class="btn btn-ghost btn-lg" href="#/documents">Your documents</a>`
    : `<a class="btn btn-primary btn-lg" href="#/signup">Try it with the sample handbook</a>
       <a class="btn btn-ghost btn-lg" href="#/login">Log in</a>`;
  root.innerHTML = `
  <div class="landing">
    <header class="landing-nav">
      <a href="#/" class="brand-link">${brand}</a>
      <nav class="landing-links">
        <a href="#how">How it works</a><a href="#features">Features</a><a href="#sample">Sample</a>
      </nav>
      <div class="landing-nav-cta">
        ${session ? `<a class="btn btn-primary" href="#/ask">Open workspace</a>`
                  : `<a class="btn btn-ghost" href="#/login">Log in</a><a class="btn btn-primary" href="#/signup">Get started</a>`}
      </div>
    </header>

    <section class="hero">
      <div class="hero-copy">
        <p class="eyebrow">Grounded answers · Page-level citations · Honest refusals</p>
        <h1>Your documents already have the answers. Ask them.</h1>
        <p class="hero-lede">Upload your policies, menus, SOPs and manuals as PDFs. DocuAsk answers
        in plain language using <strong>only</strong> those documents — and shows the exact
        document, page and snippet behind every answer, so anyone can check it in seconds.</p>
        <div class="hero-ctas">${cta}</div>
        <p class="hero-fine">No PDF handy? A sample restaurant handbook is built in — add it in one
        click after signup and ask your first cited question in under a minute.</p>
      </div>
      <div class="hero-demo" aria-label="Example answer with citations">
        <div class="demo-q">“What time does the kitchen take the last order?”</div>
        <div class="answer-card demo-card">
          <div class="answer-text">The kitchen takes its last order at <strong>10:30 pm</strong>,
          and the restaurant closes at 11:00 pm.<button type="button" class="ref" title="Source 1">1</button></div>
          <div class="citations">
            <div class="citations-label">Sources</div>
            <div class="citation-chips">
              <span class="citation-chip static"><span class="chip-ref">1</span>
              <span class="chip-doc">Sample — Restaurant Operations Handbook.pdf</span>
              <span class="chip-page">p. 1</span></span>
            </div>
            <div class="snippet-panel visible">
              <div class="snip-head">Sample handbook <span>· page 1</span></div>
              <div class="snip-body">“…open every day from 11:00 am to 11:00 pm. The kitchen takes
              its last order at 10:30 pm…”</div>
            </div>
          </div>
        </div>
        <p class="demo-caption">Illustrative example from the built-in sample handbook.</p>
      </div>
    </section>

    <section class="landing-section" id="how">
      <h2>How it works</h2>
      <div class="how-grid">
        <div class="how-card"><div class="step-num">1</div><h3>Upload a PDF</h3>
          <p>Policies, menus, SOPs, manuals — up to ${maxMb} MB and ${maxPages} pages each.
          Text is extracted page by page and indexed for search.</p></div>
        <div class="how-card"><div class="step-num">2</div><h3>Ask in plain language</h3>
          <p>DocuAsk retrieves the most relevant sections from <em>your workspace only</em>
          and answers from those sections, nothing else.</p></div>
        <div class="how-card"><div class="step-num">3</div><h3>Check the citation</h3>
          <p>Every answer carries source chips with document and page. Click one to see the
          exact text the answer came from.</p></div>
      </div>
    </section>

    <section class="landing-section" id="features">
      <h2>Built to not make things up</h2>
      <div class="feature-grid">
        <div class="feature-card"><h3>Grounded, not guessed</h3>
          <p>The model is restricted to retrieved context from your documents. No outside
          knowledge, no plausible-sounding invention.</p></div>
        <div class="feature-card"><h3>Honest refusals</h3>
          <p>When your documents don't cover a question, DocuAsk says “Not in your documents”
          instead of guessing — and doesn't spend a model call doing it.</p></div>
        <div class="feature-card"><h3>Private workspaces</h3>
          <p>Documents, search and usage are scoped to your workspace at the data layer.
          Nothing is shared across accounts.</p></div>
        <div class="feature-card"><h3>Clear limits &amp; usage</h3>
          <p>Upload size, page and document limits are stated up front, and your daily
          question and token usage is visible in the workspace.</p></div>
      </div>
    </section>

    <section class="landing-section sample-section" id="sample">
      <div>
        <h2>See it work in under a minute</h2>
        <p>The built-in sample is a five-page restaurant operations handbook — hours,
        menu pricing, refunds, delivery and staff policies. Add it to your workspace
        with one click, then try:</p>
        <ul class="sample-qs">${SAMPLE_QUESTIONS.slice(0, 3).map((q) => `<li>“${esc(q)}”</li>`).join("")}</ul>
        <p>Then ask something it doesn't cover — say, quantum entanglement — and watch
        it refuse instead of inventing an answer. Delete the sample whenever you like.</p>
      </div>
      <div class="sample-cta-card">
        <h3>${session ? "Add the sample to your workspace" : "Start with the sample"}</h3>
        <p>${session ? "One click adds the handbook; you'll land on the Ask page with questions ready."
                     : "Create a free workspace, add the sample handbook in one click, and ask away."}</p>
        ${session
          ? `<button class="btn btn-primary btn-block" id="landing-sample-btn">Add sample &amp; ask</button>`
          : `<a class="btn btn-primary btn-block" href="#/signup">Create account</a>
             <p class="sample-cta-sub">Already have one? <a href="#/login">Log in</a></p>`}
      </div>
    </section>

    <footer class="landing-footer">
      <span>${brand}</span>
      <span>Answers from your documents, with receipts.</span>
      <span><a href="#/login">Log in</a> · <a href="#/signup">Sign up</a></span>
    </footer>
  </div>`;
  document.getElementById("landing-sample-btn")?.addEventListener("click", addSampleAndAsk);
}

/** Add the sample handbook (idempotent) and jump to Ask with questions ready. */
async function addSampleAndAsk(btn) {
  if (btn) { btn.disabled = true; btn.textContent = "Adding sample…"; }
  try {
    const result = await api("/api/documents/sample", { method: "POST", body: {} });
    toast(result.created ? "Sample handbook added — ask it anything." : "Sample handbook is already in your workspace.");
    sessionStorage.setItem("docuask.sampleQuestions", "1");
    location.hash = "#/ask";
    route();
  } catch (err) {
    toast(err.message, true);
    if (btn) { btn.disabled = false; btn.textContent = "Add sample & ask"; }
  }
}

/* ------------------------------------------------------------------ */
/* Auth views                                                          */
/* ------------------------------------------------------------------ */
function authLayout(cardHtml) {
  root.innerHTML = `
  <div class="auth-layout">
    <aside class="auth-aside">
      <div>
        <a href="#/" class="brand-link light">${brand}</a>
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
  document.querySelector("[data-toggle-password]")?.addEventListener("click", (e) => {
    const input = document.getElementById("password");
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    e.currentTarget.textContent = show ? "Hide" : "Show";
    e.currentTarget.setAttribute("aria-label", show ? "Hide password" : "Show password");
  });
}

async function renderLogin(authError) {
  const providers = await loadAuthProviders();
  authLayout(`
    <a href="#/" class="back-home">← Back to home</a>
    <span class="mobile-brand">${brand}</span>
    <h2>Welcome back</h2>
    <p class="sub">Log in to your DocuAsk workspace.</p>
    ${authErrorHtml(authError)}
    ${googleAuthHtml(providers)}
    <div class="form-error" id="form-error"></div>
    <form id="login-form" novalidate>
      <div class="field">
        <label for="email">Email</label>
        <input class="input" id="email" type="email" autocomplete="email" required placeholder="you@company.com" />
      </div>
      <div class="field">
        <label for="password">Password</label>
        <div class="password-wrap">
          <input class="input" id="password" type="password" autocomplete="current-password" required placeholder="Your password" />
          <button type="button" class="password-toggle" data-toggle-password aria-label="Show password">Show</button>
        </div>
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

async function renderSignup() {
  const providers = await loadAuthProviders();
  authLayout(`
    <a href="#/" class="back-home">← Back to home</a>
    <span class="mobile-brand">${brand}</span>
    <h2>Create your workspace</h2>
    <p class="sub">Add the sample handbook in one click, or upload your first PDF — either way, under a minute.</p>
    ${googleAuthHtml(providers)}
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
        <div class="password-wrap">
          <input class="input" id="password" type="password" autocomplete="new-password" required minlength="8" placeholder="At least 8 characters" />
          <button type="button" class="password-toggle" data-toggle-password aria-label="Show password">Show</button>
        </div>
        <p class="hint">At least 8 characters.</p>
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
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email)) {
    errorEl.textContent = "That email address doesn't look right.";
    errorEl.classList.add("visible");
    return;
  }
  if (path.endsWith("signup") && body.password.length < 8) {
    errorEl.textContent = "Password must be at least 8 characters.";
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
const iconSettings = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="3.2"/><path d="M19 12a7 7 0 0 0-.1-1.2l2-1.6-2-3.4-2.4 1a7 7 0 0 0-2-1.2L14 3h-4l-.5 2.6a7 7 0 0 0-2 1.2l-2.4-1-2 3.4 2 1.6A7 7 0 0 0 5 12c0 .4 0 .8.1 1.2l-2 1.6 2 3.4 2.4-1a7 7 0 0 0 2 1.2L10 21h4l.5-2.6a7 7 0 0 0 2-1.2l2.4 1 2-3.4-2-1.6c.1-.4.1-.8.1-1.2z"/></svg>`;
const iconAsk = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M21 12a8 8 0 0 1-8 8H4l2.2-2.9A8 8 0 1 1 21 12z"/><path d="M9.5 10.5h.01M12.5 10.5h.01M15.5 10.5h.01" stroke-linecap="round" stroke-width="2.4"/></svg>`;

function shell(active, mainHtml) {
  root.innerHTML = `
  <div class="shell">
    <aside class="sidebar">
      <a href="#/" class="brand-link">${brand}</a>
      <div class="workspace-box">
        <div class="ws-label">Workspace</div>
        <div class="ws-name">${esc(session.workspace?.name || "My workspace")}</div>
        <div class="ws-email">${esc(session.user?.email || "")}</div>
      </div>
      <nav class="nav">
        <a href="#/documents" class="${active === "documents" ? "active" : ""}">${iconDocs}Documents</a>
        <a href="#/ask" class="${active === "ask" ? "active" : ""}">${iconAsk}Ask</a>
        <a href="#/settings" class="${active === "settings" ? "active" : ""}">${iconSettings}Settings</a>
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
    location.hash = "#/";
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
    const { usage, documents } = await api("/api/ask/usage");
    box.innerHTML = `Questions today<br /><strong>${esc(usage.askCalls)}</strong>
      <span class="usage-sub">${esc(documents?.ready ?? 0)} ready doc${documents?.ready === 1 ? "" : "s"} ·
      ${esc((usage.inputTokens || 0) + (usage.outputTokens || 0))} tokens</span>`;
  } catch {
    box.innerHTML = `Questions today<br /><strong>—</strong>`;
  }
}

/* ------------------------------------------------------------------ */
/* Settings view                                                       */
/* ------------------------------------------------------------------ */
async function renderSettings() {
  shell("settings", `
    <div class="page">
      <div class="page-head"><h1>Settings</h1>
      <p>Workspace details, usage and limits for this account.</p></div>
      <div id="settings-area"><p style="color:var(--muted)">Loading…</p></div>
    </div>`);
  const area = document.getElementById("settings-area");
  let data;
  try {
    data = await api("/api/ask/usage");
  } catch (err) {
    area.innerHTML = `<div class="empty-state"><h3>Couldn't load settings</h3><p>${esc(err.message)}</p></div>`;
    return;
  }
  const { usage, limits, documents } = data;
  // Google-only accounts have no password; older sessions predate the
  // flag and belong to password accounts.
  const hasPassword = session.user?.hasPassword !== false;
  const row = (k, v) => `<div class="kv-row"><span>${esc(k)}</span><strong>${esc(v)}</strong></div>`;
  area.innerHTML = `
    <section class="settings-card">
      <h2>Workspace</h2>
      <form id="rename-form" class="rename-form">
        <div class="field" style="flex:1;margin:0">
          <label for="ws-name">Workspace name</label>
          <input class="input" id="ws-name" maxlength="80" value="${esc(session.workspace?.name || "")}" />
        </div>
        <button class="btn btn-primary" type="submit">Save</button>
      </form>
      <p class="settings-sub">Signed in as ${esc(session.user?.name ? `${session.user.name} · ` : "")}${esc(session.user?.email || "")}</p>
    </section>
    <section class="settings-card">
      <h2>Usage today</h2>
      ${row("Questions asked", usage.askCalls)}
      ${row("Input tokens", usage.inputTokens)}
      ${row("Output tokens", usage.outputTokens)}
      ${row("Documents", `${documents.total} total · ${documents.ready} ready${documents.failed ? ` · ${documents.failed} failed` : ""}`)}
      ${row("Indexed pages / sections", `${documents.pages} pages · ${documents.sections} sections`)}
    </section>
    <section class="settings-card">
      <h2>Limits</h2>
      ${row("Max PDF size", `${limits.maxUploadMb} MB`)}
      ${row("Max pages per PDF", limits.maxPdfPages)}
      ${row("Max documents per workspace", limits.maxDocumentsPerWorkspace)}
      ${row("Max question length", `${limits.maxQuestionChars} characters`)}
      ${row("Ask rate limit", `${limits.askRateLimitPerMinute} questions / minute`)}
    </section>
    <section class="settings-card danger-card">
      <h2>Delete account</h2>
      <p class="settings-sub">Permanently deletes your account, workspace, every document and
      all indexed content. This cannot be undone. ${hasPassword
        ? "Enter your password to confirm."
        : "Type your account email to confirm."}</p>
      <form id="delete-form" class="rename-form">
        <div class="field" style="flex:1;margin:0">
          <label for="delete-confirm">${hasPassword ? "Password" : "Account email"}</label>
          <input class="input" id="delete-confirm" type="${hasPassword ? "password" : "email"}"
            autocomplete="${hasPassword ? "current-password" : "email"}"
            placeholder="${hasPassword ? "" : esc(session.user?.email || "")}" />
        </div>
        <button class="btn btn-danger" type="submit">Delete account</button>
      </form>
      <div class="form-error" id="delete-error" style="margin-top:14px"></div>
    </section>`;
  document.getElementById("rename-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = document.getElementById("ws-name").value.trim();
    if (!name) return toast("Workspace name can't be empty.", true);
    try {
      const { workspace } = await api("/api/auth/workspace", { method: "PATCH", body: { name } });
      saveSession({ ...session, workspace });
      toast("Workspace renamed.");
      route();
    } catch (err) { toast(err.message, true); }
  });
  document.getElementById("delete-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const confirmation = document.getElementById("delete-confirm").value.trim();
    const errorEl = document.getElementById("delete-error");
    if (!confirmation) {
      errorEl.textContent = hasPassword
        ? "Enter your password to confirm deletion."
        : "Type your account email to confirm deletion.";
      errorEl.classList.add("visible");
      return;
    }
    if (!confirm("Delete your account and all documents permanently?")) return;
    try {
      await api("/api/auth/me", {
        method: "DELETE",
        body: hasPassword ? { password: confirmation } : { confirmEmail: confirmation },
      });
      saveSession(null);
      toast("Account deleted.");
      location.hash = "#/";
      route();
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.classList.add("visible");
    }
  });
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
  await loadHealth();
  const maxMb = health?.limits?.maxUploadMb || 10;
  const maxPages = health?.limits?.maxPdfPages || 100;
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
        <div class="dz-sub">PDF only, up to ${maxMb} MB and ${maxPages} pages. Text-based PDFs work best — scanned images can't be read yet.</div>
      </div>
      <div id="sample-area"></div>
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
  const sample = documents.find((d) => d.source === "sample");
  const sampleArea = document.getElementById("sample-area");
  if (sampleArea) {
    sampleArea.innerHTML = sample && sample.status === "ready"
      ? `<div class="sample-card ready">
           <div><strong>Sample handbook is in your workspace</strong>
           <p>Try a ready-made question, or ask your own — then delete the sample whenever you like.</p></div>
           <button class="btn btn-primary" id="sample-ask-btn">Ask the sample</button>
         </div>`
      : `<div class="sample-card">
           <div><strong>New here? Start with the sample handbook</strong>
           <p>One click adds a five-page restaurant operations handbook (hours, menu, refunds,
           delivery, staff policies) so you can see a cited answer in under a minute — no PDF needed.</p></div>
           <button class="btn btn-primary" id="sample-add-btn">Add sample handbook</button>
         </div>`;
    document.getElementById("sample-add-btn")?.addEventListener("click", (e) => addSampleAndAsk(e.currentTarget));
    document.getElementById("sample-ask-btn")?.addEventListener("click", () => {
      sessionStorage.setItem("docuask.sampleQuestions", "1");
      location.hash = "#/ask";
      route();
    });
  }
  if (documents.length === 0) {
    area.innerHTML = `
      <div class="empty-state">
        <h3>No documents yet</h3>
        <p>DocuAsk answers only from what you upload. Add the sample above for an instant
        demo, or upload your first PDF, then ask it anything.</p>
        <div class="steps">
          <div class="step"><div class="step-num">1</div><strong>Add a document</strong><span>Sample handbook, or your own PDF</span></div>
          <div class="step"><div class="step-num">2</div><strong>Wait for “Ready”</strong><span>Usually a few seconds</span></div>
          <div class="step"><div class="step-num">3</div><strong>Ask a question</strong><span>Answers cite document and page</span></div>
        </div>
      </div>`;
    return;
  }
  const readyCount = documents.filter((d) => d.status === "ready").length;
  const totalPages = documents.reduce((s, d) => s + (d.pageCount || 0), 0);
  const totalSections = documents.reduce((s, d) => s + (d.chunkCount || 0), 0);
  const failedCount = documents.filter((d) => d.status === "failed").length;
  area.innerHTML = `
    <div class="stat-row">
      <div class="stat"><strong>${documents.length}</strong><span>documents</span></div>
      <div class="stat"><strong>${readyCount}</strong><span>ready to answer</span></div>
      <div class="stat"><strong>${totalPages}</strong><span>pages indexed</span></div>
      <div class="stat"><strong>${totalSections}</strong><span>searchable sections</span></div>
      ${failedCount ? `<div class="stat stat-bad"><strong>${failedCount}</strong><span>failed</span></div>` : ""}
    </div>
    <div class="doc-list-head">
      <h2 class="doc-section-title" style="margin:0">Your documents</h2>
      ${documents.length > 3 ? `<input class="input doc-search" id="doc-search" type="search" placeholder="Filter by name…" aria-label="Filter documents by name" />` : ""}
    </div>
    <div class="doc-list" id="doc-list">
      ${documents.map((d) => `
        <div class="doc-row" data-doc-name="${esc(d.name.toLowerCase())}">
          <div class="doc-icon">PDF</div>
          <div class="doc-meta">
            <div class="doc-name" title="${esc(d.name)}">${esc(d.name)}
              ${d.source === "sample" ? `<span class="source-badge">Sample</span>` : ""}</div>
            <div class="doc-sub">${[
              d.pageCount ? `${d.pageCount} page${d.pageCount === 1 ? "" : "s"}` : null,
              d.status === "ready" ? `${d.chunkCount} searchable sections` : null,
              formatBytes(d.sizeBytes),
              formatDate(d.createdAt),
            ].filter(Boolean).join(" · ")}</div>
            ${d.status === "failed" && d.error ? `<div class="doc-error">${esc(d.error)} Delete it and upload a fixed copy to retry.</div>` : ""}
            ${d.status === "processing" || d.status === "uploaded" ? `<div class="doc-sub">Reading and indexing — this usually takes a few seconds…</div>` : ""}
          </div>
          ${statusBadge(d.status)}
          <button class="btn btn-danger-ghost" data-delete="${esc(d.id)}" data-name="${esc(d.name)}">Delete</button>
        </div>`).join("")}
    </div>
    <p class="doc-none-match" id="doc-none-match" hidden>No documents match that filter.</p>
    ${readyCount > 0 ? `<p style="margin-top:20px;font-size:14px;color:var(--muted)">Ready when you are — <a href="#/ask">ask your documents a question →</a></p>` : ""}
  `;
  document.getElementById("doc-search")?.addEventListener("input", (e) => {
    const q = e.target.value.trim().toLowerCase();
    let visible = 0;
    area.querySelectorAll(".doc-row").forEach((row) => {
      const show = !q || row.dataset.docName.includes(q);
      row.style.display = show ? "" : "none";
      if (show) visible += 1;
    });
    document.getElementById("doc-none-match").hidden = visible > 0;
  });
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
  const maxBytes = (health?.limits?.maxUploadMb || 10) * 1024 * 1024;
  if (file.size > maxBytes) {
    toast(`That PDF is larger than ${health?.limits?.maxUploadMb || 10} MB. Compress or split it and try again.`, true);
    return;
  }
  if (file.size === 0) {
    toast("That file is empty. Choose a PDF with content.", true);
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
      await refreshDocuments(); // failed uploads appear in the list with the reason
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
async function renderAsk() {
  shell("ask", `
    <div class="chat-page">
      <div class="chat-head">
        <div>
          <h1>Ask your documents</h1>
          <p>Answers come only from your uploaded PDFs, with citations you can check.</p>
        </div>
        <button class="btn btn-ghost" id="clear-chat-btn" hidden>Clear chat</button>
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
  let allDocs = [];
  try {
    const { documents } = await api("/api/documents");
    allDocs = documents;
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
        <p style="margin-top:20px;display:flex;gap:10px;justify-content:center;flex-wrap:wrap">
          <button class="btn btn-primary" id="ask-sample-btn">Add sample handbook &amp; ask</button>
          <a class="btn btn-ghost" href="#/documents">Upload a PDF</a></p>
      </div>`;
    document.getElementById("ask-sample-btn")?.addEventListener("click", (e) => addSampleAndAsk(e.currentTarget));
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
        ${(readyDocs.some((d) => d.source === "sample") ? SAMPLE_QUESTIONS : GENERIC_QUESTIONS)
          .map((q) => `<button type="button" class="example-q" data-q="${esc(q)}"><span>${esc(q)}</span><span class="arrow">→</span></button>`).join("")}
      </div>
      ${readyDocs.some((d) => d.source === "sample")
        ? `<p class="chat-empty-note">These questions are for the sample handbook. Try one that isn't
           covered — like “Explain quantum entanglement” — to see an honest refusal.</p>` : ""}
    </div>`;
  scroll.querySelectorAll(".example-q").forEach((btn) => {
    btn.addEventListener("click", () => {
      textarea.value = btn.dataset.q;
      document.getElementById("composer").requestSubmit();
    });
  });

  const historyKey = `docuask.chat.${session.workspace?.id || "ws"}`;
  const clearBtn = document.getElementById("clear-chat-btn");
  const savedChat = sessionStorage.getItem(historyKey);
  if (savedChat) {
    document.getElementById("chat-empty")?.remove();
    scroll.insertAdjacentHTML("beforeend", savedChat);
    scroll.querySelectorAll(".msg-assistant").forEach((card) => wireCitations(card));
    clearBtn.hidden = false;
    scrollChatToBottom(scroll);
  }
  clearBtn.addEventListener("click", () => {
    sessionStorage.removeItem(historyKey);
    route();
  });
  window.__docuaskSaveChat = () => {
    const html = [...scroll.querySelectorAll(".msg")].map((m) => m.outerHTML).join("");
    if (html) { sessionStorage.setItem(historyKey, html); clearBtn.hidden = false; }
  };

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
    window.__docuaskSaveChat?.();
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
      <div class="snip-head">${esc(c.documentName)}${c.pageNumber ? ` <span>· page ${c.pageNumber}</span>` : ""}${typeof c.score === "number" ? ` <span>· relevance ${Math.round(c.score * 100)}%</span>` : ""}</div>
      <div class="snip-body">${esc(c.snippet)}</div>
    </div>`).join("");
  return `
  <div class="msg msg-assistant"><div class="answer-card">
    <div class="answer-text">${answerHtml}</div>
    <div class="answer-actions"><button type="button" class="copy-btn" data-copy>Copy answer</button></div>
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
  cardEl.querySelector("[data-copy]")?.addEventListener("click", async (e) => {
    const text = cardEl.querySelector(".answer-text")?.innerText || "";
    try {
      await navigator.clipboard.writeText(text);
      e.currentTarget.textContent = "Copied";
      setTimeout(() => { e.currentTarget.textContent = "Copy answer"; }, 1600);
    } catch { toast("Copy failed — select the text manually.", true); }
  });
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
