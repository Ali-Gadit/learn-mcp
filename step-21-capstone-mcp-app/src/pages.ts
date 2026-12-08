const BASE_STYLES = `
  body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #f8fafc; margin: 0; padding: 24px; display: flex; justify-content: center; align-items: center; min-height: 100vh; }
  .card { background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 28px; width: 100%; max-width: 420px; box-shadow: 0 10px 30px rgba(0,0,0,0.4); }
  h1 { margin: 0 0 8px; font-size: 1.35rem; }
  p { color: #94a3b8; font-size: 0.92rem; margin: 0 0 18px; }
  label { display: block; font-size: 0.85rem; margin: 12px 0 4px; color: #cbd5e1; }
  input, select { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-size: 0.95rem; }
  button { width: 100%; margin-top: 16px; padding: 11px; border-radius: 8px; border: none; background: #2563eb; color: #fff; font-weight: 600; font-size: 0.95rem; cursor: pointer; }
  button.secondary { background: #334155; margin-top: 10px; }
  button:disabled { opacity: 0.6; cursor: wait; }
  .tabs { display: flex; gap: 8px; margin-bottom: 12px; }
  .tabs button { margin-top: 0; background: #0f172a; border: 1px solid #334155; }
  .tabs button.active { background: #2563eb; border-color: #2563eb; }
  .error { color: #fca5a5; font-size: 0.88rem; margin-top: 12px; min-height: 1.2em; }
  .ok { color: #86efac; font-size: 0.9rem; margin-top: 12px; }
  .hidden { display: none; }
`;

export function renderLoginPage(): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Stockroom MCP — Sign In</title>
  <style>${BASE_STYLES}</style>
</head>
<body>
  <div class="card">
    <h1>Stockroom MCP Sign In</h1>
    <p>Sign in or create an account to connect your company workspace.</p>
    <div class="tabs">
      <button type="button" id="tab-signin" class="active">Sign In</button>
      <button type="button" id="tab-signup">Create Account</button>
    </div>
    <form id="auth-form">
      <div id="name-wrap" class="hidden">
        <label for="name">Full name</label>
        <input id="name" name="name" type="text" autocomplete="name" placeholder="Ali Gadit" />
      </div>
      <label for="email">Work email</label>
      <input id="email" name="email" type="email" required autocomplete="email" placeholder="rep@stockroom.example" />
      <label for="password">Password (min 8 chars)</label>
      <input id="password" name="password" type="password" required minlength="8" autocomplete="current-password" />
      <button type="submit" id="submit-btn">Sign In</button>
      <div class="error" id="err"></div>
    </form>
  </div>
  <script>
    const oauthQuery = window.location.search.startsWith("?") ? window.location.search.slice(1) : "";
    let mode = "signin";
    const tabIn = document.getElementById("tab-signin");
    const tabUp = document.getElementById("tab-signup");
    const nameWrap = document.getElementById("name-wrap");
    const submitBtn = document.getElementById("submit-btn");
    const errEl = document.getElementById("err");

    tabIn.onclick = () => {
      mode = "signin";
      tabIn.classList.add("active");
      tabUp.classList.remove("active");
      nameWrap.classList.add("hidden");
      submitBtn.textContent = "Sign In";
      errEl.textContent = "";
    };
    tabUp.onclick = () => {
      mode = "signup";
      tabUp.classList.add("active");
      tabIn.classList.remove("active");
      nameWrap.classList.remove("hidden");
      submitBtn.textContent = "Create Account";
      errEl.textContent = "";
    };

    document.getElementById("auth-form").onsubmit = async (e) => {
      e.preventDefault();
      errEl.textContent = "";
      submitBtn.disabled = true;
      try {
        const email = document.getElementById("email").value.trim();
        const password = document.getElementById("password").value;
        const name = document.getElementById("name").value.trim() || email.split("@")[0];
        const endpoint = mode === "signup" ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email";
        const body = mode === "signup" ? { email, password, name } : { email, password };
        const res = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify(body),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.message || data.error || "Authentication failed");
        }
        const nextUrl = new URLSearchParams(oauthQuery).get("next");
        if (nextUrl && nextUrl.startsWith("/")) {
          window.location.href = nextUrl;
          return;
        }
        if (oauthQuery) {
          const contRes = await fetch("/api/auth/oauth2/continue", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "include",
            body: JSON.stringify({
              oauth_query: oauthQuery,
              ...(mode === "signup" ? { created: true } : { selected: true }),
            }),
          });
          const contData = await contRes.json().catch(() => ({}));
          if (!contRes.ok || !contData.url) {
            throw new Error(contData.message || contData.error_description || "Failed to resume OAuth flow");
          }
          window.location.href = contData.url;
          return;
        }
        window.location.href = "/consent";
      } catch (err) {
        errEl.textContent = err.message || String(err);
      } finally {
        submitBtn.disabled = false;
      }
    };
  </script>
</body>
</html>`;

  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

export function renderConsentPage(): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Stockroom MCP — Authorize Connector</title>
  <style>${BASE_STYLES}</style>
</head>
<body>
  <div class="card">
    <h1>Authorize Stockroom MCP</h1>
    <p id="scope-info">Choose the company workspace for this connector session and approve access.</p>
    <label for="org-select">Company workspace</label>
    <select id="org-select"></select>
    <button type="button" id="approve-btn">Allow Access</button>
    <button type="button" id="deny-btn" class="secondary">Deny</button>
    <div class="error" id="err"></div>
  </div>
  <script>
    const oauthQuery = window.location.search.startsWith("?") ? window.location.search.slice(1) : "";
    const selectEl = document.getElementById("org-select");
    const approveBtn = document.getElementById("approve-btn");
    const denyBtn = document.getElementById("deny-btn");
    const errEl = document.getElementById("err");

    async function loadOrgs() {
      const res = await fetch("/api/auth/organization/list", { credentials: "include" });
      if (!res.ok) {
        window.location.href = "/login" + (oauthQuery ? "?" + oauthQuery : "");
        return;
      }
      const orgs = await res.json();
      selectEl.innerHTML = "";
      for (const org of orgs) {
        const opt = document.createElement("option");
        opt.value = org.id;
        opt.textContent = org.name;
        selectEl.appendChild(opt);
      }
      if (orgs.length === 0) {
        errEl.textContent = "No company membership found for this user.";
        approveBtn.disabled = true;
      }
    }

    async function submitConsent(accept) {
      errEl.textContent = "";
      approveBtn.disabled = true;
      denyBtn.disabled = true;
      try {
        if (accept && selectEl.value) {
          const activeRes = await fetch("/api/auth/organization/set-active", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "include",
            body: JSON.stringify({ organizationId: selectEl.value }),
          });
          if (!activeRes.ok) {
            throw new Error("Could not select company workspace.");
          }
        }
        const res = await fetch("/api/auth/oauth2/consent", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify({ accept, oauth_query: oauthQuery }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.url) {
          throw new Error(data.message || data.error_description || "Consent failed");
        }
        window.location.href = data.url;
      } catch (err) {
        errEl.textContent = err.message || String(err);
        approveBtn.disabled = false;
        denyBtn.disabled = false;
      }
    }

    approveBtn.onclick = () => submitConsent(true);
    denyBtn.onclick = () => submitConsent(false);
    loadOrgs();
  </script>
</body>
</html>`;

  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

export function renderAcceptInvitePage(invitationId: string): Response {
  const safeId = invitationId.replace(/[<>"'&]/g, "");
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Stockroom MCP — Accept Company Invitation</title>
  <style>${BASE_STYLES}</style>
</head>
<body>
  <div class="card">
    <h1>Join Company Workspace</h1>
    <p>Sign in with your verified email address matching the invitation to join this Stockroom company.</p>
    <button type="button" id="accept-btn">Accept Invitation</button>
    <div class="error" id="err"></div>
    <div class="ok" id="ok"></div>
  </div>
  <script>
    const inviteId = "${safeId}";
    const btn = document.getElementById("accept-btn");
    const errEl = document.getElementById("err");
    const okEl = document.getElementById("ok");

    btn.onclick = async () => {
      errEl.textContent = "";
      okEl.textContent = "";
      btn.disabled = true;
      try {
        const res = await fetch("/api/invitations/accept", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify({ invitationId: inviteId }),
        });
        const data = await res.json().catch(() => ({}));
        if (res.status === 401) {
          window.location.href = "/login?next=" + encodeURIComponent(window.location.pathname + window.location.search);
          return;
        }
        if (!res.ok) {
          throw new Error(data.error || data.message || "Could not accept invitation.");
        }
        okEl.textContent = "Joined " + (data.organizationName || data.organizationId) + " as " + data.role + ".";
      } catch (err) {
        errEl.textContent = err.message || String(err);
      } finally {
        btn.disabled = false;
      }
    };
  </script>
</body>
</html>`;

  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

export function renderPrivacyPage(): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Stockroom MCP — Privacy Policy</title>
  <style>${BASE_STYLES}</style>
</head>
<body>
  <div class="card">
    <h1>Stockroom Inventory MCP — Privacy Policy</h1>
    <p>Stockroom Inventory processes company supplier directories, warehouse SKU stock counts, purchase orders, supplier policy embeddings, and subscription plan usage strictly under verified OAuth 2.1 company isolation (Postgres Forced Row-Level Security and tenant-scoped Durable Objects).</p>
    <p><strong>No In-Chat Card Collection:</strong> Payment details are collected exclusively on Stripe's hosted Checkout pages and never stored inside Stockroom MCP tools or widgets.</p>
    <p><strong>Data Retention &amp; Revocation:</strong> Company administrators can remove members, purge drafts via TTL expiry, and cancel subscriptions at any time. Audit and security telemetry redact bearer tokens, database URIs, and secret material before persistence.</p>
    <p>Contact: support@stockroom-demo.example</p>
  </div>
</body>
</html>`;
  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

export function renderTermsPage(): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Stockroom MCP — Terms of Service</title>
  <style>${BASE_STYLES}</style>
</head>
<body>
  <div class="card">
    <h1>Stockroom Inventory MCP — Terms of Service</h1>
    <p>Access to the Stockroom Inventory MCP Server requires a verified organization account authorized through Better Auth OAuth 2.1. Usage is metered monthly per company according to the active Free ($0 / 50 calls), Pro ($49 / 2,000 calls), or Team ($149 / 10,000 calls) subscription tier.</p>
    <p><strong>Billing &amp; Cancellation:</strong> Plan upgrades are managed through Stripe Checkout (Test Mode in this capstone). Subscription cancellation immediately downgrades the company to the Free plan.</p>
    <p><strong>Acceptable Use:</strong> Workspaces are isolated by tenant. Attempting cross-tenant queries, unconfirmed destructive actions, or prompt-injection extraction violates these terms.</p>
  </div>
</body>
</html>`;
  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

export function renderBillingNoticePage(params: {
  title: string;
  heading: string;
  body: string;
}): Response {
  const safe = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${safe(params.title)}</title>
  <style>${BASE_STYLES}</style>
</head>
<body>
  <div class="card">
    <h1>${safe(params.heading)}</h1>
    <p>${safe(params.body)}</p>
  </div>
</body>
</html>`;
  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}
