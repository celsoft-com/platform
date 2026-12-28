import type { ConsentClient } from "./connections.js";
import { escape, platformPage } from "./html.js";
// Sign-in, sign-up and password screens every app with auth gets. Class names are part of the
// public interface: an app restyles them with its own stylesheet, loaded after this one.

export const SCREEN_PATHS = ["/login", "/signup", "/forgot", "/reset", "/consent"] as const;
export type ScreenPath = (typeof SCREEN_PATHS)[number];

interface Field {
  name: string;
  label: string;
  type: string;
  autocomplete: string;
}

interface Screen {
  title: string;
  intro?: string;
  fields: Field[];
  button: string;
  links: [string, string][];
}

// Password managers pair a saved password with the field marked "username", even when it holds an email.
const email: Field = { name: "email", label: "Email", type: "email", autocomplete: "username" };
const password = (autocomplete: string, label = "Password"): Field => ({ name: "password", label, type: "password", autocomplete });

const SCREENS: Record<ScreenPath, Screen> = {
  "/login": {
    title: "Sign in",
    fields: [email, password("current-password")],
    button: "Sign in",
    links: [["/signup", "Create an account"], ["/forgot", "Forgot your password?"]],
  },
  "/signup": {
    title: "Create an account",
    fields: [{ name: "name", label: "Name", type: "text", autocomplete: "name" }, email, password("new-password")],
    button: "Create account",
    links: [["/login", "Already have an account? Sign in"]],
  },
  "/forgot": {
    title: "Reset your password",
    intro: "Enter your email and we'll send you a link to choose a new password.",
    fields: [email],
    button: "Send reset link",
    links: [["/login", "Back to sign in"]],
  },
  "/reset": {
    title: "Choose a new password",
    fields: [password("new-password", "New password")],
    button: "Change password",
    links: [["/login", "Back to sign in"]],
  },
  // Where an AI client a person is connecting asks to act as them, through the app's MCP server;
  // its intro and level describe the client, from consentBody.
  "/consent": {
    title: "Allow access",
    // Asked again, so a script running on the app's own pages cannot allow a client by itself.
    fields: [password("current-password", "Your password")],
    button: "Allow",
    links: [["#deny", "Deny"]],
  },
};

export function isScreen(pathname: string): pathname is ScreenPath {
  return (SCREEN_PATHS as readonly string[]).includes(pathname);
}

// What the consent screen says about the client asking: its name, which whoever registered it chose,
// where its codes go, and a warning when that is not Claude or this machine.
function consentBody(client: ConsentClient | null): { intro: string; fields: string } {
  const name = escape(client?.name || "An AI app");
  const hosts = client?.hosts.length ? client.hosts.map((h) => `<strong class="platform-host">${escape(h)}</strong>`).join(", ") : "an unknown address";
  const verified = client?.verified ?? false;
  const warning = verified
    ? ""
    : `<p class="platform-warning" role="alert"><strong>Unverified app.</strong> It is not Claude: its name was chosen by whoever registered it, and what you allow goes to ${hosts}.</p>`;
  const level = (value: string, text: string) => `<option value="${value}"${value === (verified ? "manage" : "read") ? " selected" : ""}>${text}</option>`;
  return {
    intro: `${name} wants to use this app as you<span class="platform-scopes"></span>. Its access goes to ${hosts}. Allow it only if you started connecting it yourself.`,
    fields:
      warning +
      `<label class="platform-field"><span class="platform-label">Level</span><select class="platform-input" name="cap">` +
      level("read", "read: look, never change") + level("create", "create") + level("write", "write") + level("delete", "delete") + level("manage", "manage: all you can do") +
      `</select></label>`,
  };
}

// What the reset screen is told: whether the app has AI clients on, and how many working API tokens
// the person its link is for has.
export interface ResetFacts {
  mcp?: boolean;
  apiTokens?: number;
}

// What a new password always ends, naming only what the app has turned on.
function resetIntro({ mcp }: ResetFacts): string {
  return `A new password signs you out everywhere within a minute${mcp ? " and disconnects every AI client you connected" : ""}.`;
}

function endTokensBox(count: number): string {
  return `<label class="platform-check"><input name="endApiTokens" type="checkbox" checked><span>Also end my ${count === 1 ? "API token" : `${count} API tokens`}` +
    `<small>Scripts and tools using ${count === 1 ? "it stop working at once and need a new one" : "them stop working at once and need new ones"}. Untick only if nobody else could have known your password.</small></span></label>`;
}

// `client` is the client the consent screen asks about, or null when it is unknown.
export function renderScreen(path: ScreenPath, appName: string, stylesheet: string | undefined, client: ConsentClient | null = null, reset: ResetFacts = {}): Response {
  const screen = SCREENS[path];
  const consent = path === "/consent" ? consentBody(client) : undefined;
  const intro = consent?.intro ?? (path === "/reset" ? resetIntro(reset) : screen.intro);
  const fields = (consent?.fields ?? "") + screen.fields
    .map(
      (f) => `<label class="platform-field"><span class="platform-label">${f.label}</span>` +
        `<input class="platform-input" id="${f.name}" name="${f.name}" type="${f.type}" autocomplete="${f.autocomplete}" required${f.type === "password" ? ' minlength="8"' : ""}></label>`,
    )
    .join("") + (path === "/reset" && reset.apiTokens ? endTokensBox(reset.apiTokens) : "");
  // A link to another screen carries the query along; an in-page action such as #deny is no link to carry.
  const links = screen.links.map(([href, text]) => (href.startsWith("#") ? `<a href="${href}" data-action="${href.slice(1)}">${text}</a>` : `<a href="${href}" data-carry>${text}</a>`)).join("");
  return platformPage({
    title: screen.title,
    appName,
    stylesheet,
    style: STYLE,
    page: path.slice(1),
    script: SCRIPT,
    body: `<main class="platform-card">
<p class="platform-app">${escape(appName)}</p>
<h1 class="platform-title">${screen.title}</h1>
${intro ? `<p class="platform-intro">${intro}</p>` : ""}
<form class="platform-form" method="post" action="${path}" novalidate>${path === "/reset" ? '<input id="email" name="email" type="email" autocomplete="username" hidden>' : ""}${fields}
<p class="platform-error" role="alert" hidden></p>
<button class="platform-button" type="submit">${screen.button}</button></form>
<div class="platform-message" role="status" hidden></div>
<nav class="platform-links">${links}</nav>
</main>`,
  });
}

// An AI client may open its sign-in in a popup and wait for window.opener on its callback page, which
// the screens' Cross-Origin-Opener-Policy would cut off for good. So a client's sign-in first gets a
// page that takes and shows nothing secret and keeps its opener: with no opener it goes straight on to
// the screen; with one it opens the screen in a window of its own, and once that is done finishes
// here. The screens send the policy whatever this page is made to do, so nothing rests on it.
const APART = "platform_window";

export function startsApart(url: URL): boolean {
  return (url.pathname === "/login" || url.pathname === "/consent") && url.searchParams.has("sig") && !url.searchParams.has(APART);
}

export function renderApartScreen(url: URL, appName: string, stylesheet: string | undefined): Response {
  const id = crypto.randomUUID();
  const screen = (value: string) => {
    const to = new URL(url);
    to.searchParams.set(APART, value);
    return escape(to.pathname + to.search);
  };
  return platformPage(
    {
      title: "Connect an app",
      appName,
      stylesheet,
      style: STYLE,
      page: "connect",
      script: APART_SCRIPT,
      body: `<main class="platform-card" data-window="${id}" hidden>
<p class="platform-app">${escape(appName)}</p>
<h1 class="platform-title">Connect an app</h1>
<p class="platform-intro">Another app opened this window to connect to ${escape(appName)}. Sign in and decide in a new window, which that app can't see into.</p>
<a class="platform-button" href="${screen(id)}" target="_blank" rel="noopener">Continue</a>
<div class="platform-message" role="status" hidden><p>Finish in the new window. This one then goes on by itself.</p></div>
<nav class="platform-links"><a href="${screen("1")}" data-here>No new window? Continue here</a></nav>
</main>`,
    },
    200,
    { "cross-origin-opener-policy": "unsafe-none" },
  );
}

// The code never comes through here, where a page on the app's origin that opened this window could
// read it: asking to authorize again has the server send a new one straight to the client.
const APART_SCRIPT = `
const card = document.querySelector(".platform-card");
if (!window.opener) location.replace(document.querySelector("[data-here]").href);
else {
  card.hidden = false;
  document.querySelector(".platform-button").addEventListener("click", () => { document.querySelector(".platform-message").hidden = false; });
  const channel = new BroadcastChannel("platform-window:" + card.dataset.window);
  channel.onmessage = ({ data }) => {
    if (data === "done") { channel.postMessage("ready"); return; }
    if (!data || data.finish === undefined) return;
    if (data.finish) { location.replace(data.finish); return; }
    const query = new URLSearchParams(location.search);
    for (const k of ["sig", "exp", "ba_param", "ba_iat", "ba_pl", "prompt", "max_age"]) query.delete(k);
    location.replace("/api/auth/oauth2/authorize?" + query);
  };
}
`;

const STYLE = `
:root{--platform-bg:#f4f6f8;--platform-card:#fff;--platform-fg:#1b2430;--platform-muted:#5d6a78;--platform-line:#d5dce3;--platform-accent:#2554c7;--platform-on-accent:#fff;--platform-error:#b42318;color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{--platform-bg:#11161c;--platform-card:#19212a;--platform-fg:#e6ebf0;--platform-muted:#9aa7b4;--platform-line:#2c3742;--platform-accent:#7aa2ff;--platform-on-accent:#0b1220;--platform-error:#ff8a80}}
*{box-sizing:border-box}
[hidden]{display:none!important}
body.platform-screen{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px 16px;background:var(--platform-bg);color:var(--platform-fg);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
.platform-card{width:100%;max-width:380px;background:var(--platform-card);border:1px solid var(--platform-line);border-radius:12px;padding:28px 24px;display:flex;flex-direction:column;gap:16px}
.platform-app{margin:0;font-size:13px;letter-spacing:.06em;text-transform:uppercase;color:var(--platform-muted)}
.platform-title{margin:0;font-size:24px;line-height:1.2}
.platform-intro{margin:0;color:var(--platform-muted)}
.platform-form{display:flex;flex-direction:column;gap:14px}
.platform-field{display:flex;flex-direction:column;gap:6px;font-size:14px;font-weight:600}
.platform-check{display:flex;align-items:flex-start;gap:10px;font-size:14px;font-weight:600}
.platform-check input{flex:none;width:18px;height:18px;margin:2px 0 0;accent-color:var(--platform-accent)}
.platform-check small{display:block;font-size:13px;font-weight:400;color:var(--platform-muted)}
.platform-input{font:inherit;font-weight:400;padding:10px 12px;border:1px solid var(--platform-line);border-radius:8px;background:var(--platform-bg);color:inherit}
.platform-input:focus-visible,.platform-check input:focus-visible,.platform-button:focus-visible,.platform-links a:focus-visible{outline:2px solid var(--platform-accent);outline-offset:2px}
.platform-button{font:inherit;font-weight:600;padding:11px 14px;border:0;border-radius:8px;background:var(--platform-accent);color:var(--platform-on-accent);cursor:pointer}
a.platform-button{text-align:center;text-decoration:none}
.platform-button[disabled]{opacity:.6;cursor:progress}
.platform-error{margin:0;color:var(--platform-error);font-size:14px}
.platform-warning{margin:0;padding:10px 12px;border:1px solid var(--platform-error);border-radius:8px;color:var(--platform-error);font-size:14px}
.platform-host{word-break:break-all}
.platform-message{display:flex;flex-direction:column;gap:12px}
.platform-message p{margin:0}
.platform-code{font:600 18px/1.4 ui-monospace,Menlo,monospace;letter-spacing:.04em;padding:12px;border:1px dashed var(--platform-line);border-radius:8px;text-align:center;word-break:break-all;user-select:all}
.platform-links{display:flex;flex-direction:column;gap:6px;font-size:14px}
.platform-links a{color:var(--platform-accent)}
`;

const SCRIPT = `
const page = document.body.dataset.page;
const params = new URLSearchParams(location.search);
// Only a path on this site, as the browser itself reads it, so "//x", "/\\x" and the like stay here.
const next = (p => { try { const u = new URL(p, location.origin); return p[0] === "/" && u.origin === location.origin ? u.pathname + u.search + u.hash : "/"; } catch { return "/"; } })(params.get("next") || "/");
// An AI client signing in through OAuth arrives with a signed query; it rides along on sign-in,
// sign-up and consent, and the answer says where to go next. Kept to the signed parameters only.
const oauthQuery = (() => {
  if (!params.has("sig")) return undefined;
  const signed = new Set(params.getAll("ba_param"));
  if (!signed.size) return undefined;
  return new URLSearchParams([...params].filter(([k]) => k === "sig" || k === "ba_param" || signed.has(k))).toString();
})();
const carried = new URLSearchParams([...params].filter(([k]) => k === "next" || k === "invitation" || oauthQuery)).toString();
for (const a of document.querySelectorAll("[data-carry]")) if (carried) a.href += "?" + carried;
const form = document.querySelector(".platform-form");
const error = document.querySelector(".platform-error");
const message = document.querySelector(".platform-message");

async function post(path, body) {
  const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), credentials: "same-origin" });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(r.status === 429 ? "Too many attempts. Wait a minute, then try again." : data.message || "That didn't work. Try again.");
  return data || {};
}

function say(...parts) {
  form.hidden = true;
  message.replaceChildren(...parts.map(p => typeof p === "string" ? Object.assign(document.createElement("p"), { textContent: p }) : p));
  message.hidden = false;
}

// Where an AI client's sign-in goes next: another screen, or back to the client. In a window of its
// own (renderApartScreen) the window the client opened goes back instead; if it is gone, this one does.
async function follow(data) {
  if (!data || !data.url) return false;
  const apart = params.get("platform_window");
  const to = new URL(data.url, location.origin);
  if (to.origin === location.origin && to.searchParams.has("sig")) {
    if (apart) to.searchParams.set("platform_window", apart);
    location.replace(to.href);
  } else if (apart && apart !== "1" && await handBack(apart, to)) {
    say("Done. You can close this window.");
    window.close();
  } else location.assign(data.url);
  return true;
}

// False when no window answers. A frozen one that wakes later is told nothing, so it goes nowhere.
// Only an answer without a code, such as a refusal, is passed on as it is.
function handBack(id, to) {
  return new Promise(answered => {
    const channel = new BroadcastChannel("platform-window:" + id);
    const end = taken => { channel.onmessage = null; channel.close(); answered(taken); };
    channel.onmessage = ({ data }) => {
      if (data !== "ready") return;
      channel.postMessage({ finish: to.searchParams.has("code") ? null : to.href });
      end(true);
    };
    channel.postMessage("done");
    setTimeout(() => end(false), 1500);
  });
}

async function finish() {
  const invitation = params.get("invitation");
  if (invitation && await askToJoin(invitation)) return;
  location.assign(next);
}

// An invitation in the address joins an organization only once the person says so here, so a link
// someone else sent never joins them unasked. False when it is not one of theirs.
async function askToJoin(id) {
  const mine = await fetch("/api/platform/invitations", { credentials: "same-origin" }).then(r => r.ok ? r.json() : []).catch(() => []);
  const found = Array.isArray(mine) && mine.find(i => i && i.id === id);
  if (!found) return false;
  const join = Object.assign(document.createElement("button"), { type: "button", className: "platform-button", textContent: "Join " + found.organization });
  const later = Object.assign(document.createElement("a"), { href: next, textContent: "Not now" });
  const failed = Object.assign(document.createElement("p"), { className: "platform-error", role: "alert", hidden: true });
  const links = Object.assign(document.createElement("nav"), { className: "platform-links" });
  links.append(later);
  join.addEventListener("click", async () => {
    join.disabled = true;
    failed.hidden = true;
    try {
      await post("/api/platform/invitations/" + encodeURIComponent(id) + "/accept", {});
      location.assign(next);
    } catch (err) { failed.textContent = err.message; failed.hidden = false; join.disabled = false; }
  });
  say((found.invitedBy || "Someone") + " invited you to join " + found.organization + (found.team ? ", in the team " + found.team : "") + ".", failed, join, links);
  return true;
}

const actions = {
  login: async v => { if (!(await follow(await post("/api/auth/sign-in/email", { email: v.email, password: v.password, oauth_query: oauthQuery })))) await finish(); },
  signup: async v => {
    const data = await post("/api/auth/sign-up/email", { name: v.name, email: v.email, password: v.password, invite: params.get("invite") || undefined, oauth_query: oauthQuery, callbackURL: "/login" + (carried ? "?" + carried : "") });
    if (await follow(data)) return;
    if (data.token) return finish();
    // An invitation's own link proved the address, so there is nothing to confirm.
    if (data.user && data.user.emailVerified) return actions.login(v);
    say("Check your email for a link to confirm your address. It signs you in.");
  },
  forgot: async v => { await post("/api/auth/request-password-reset", { email: v.email, redirectTo: "/reset?email=" + encodeURIComponent(v.email) }); say("If that address has an account, a reset link is on its way."); },
  reset: async v => {
    const box = form.querySelector('[name="endApiTokens"]');
    const { apiTokens } = await post("/api/auth/reset-password", { newPassword: v.password, token: params.get("token"), endApiTokens: box ? box.checked : undefined });
    if (params.has("confirmed")) return actions.login({ email: params.get("email"), password: v.password });
    const tokens = n => n === 1 ? "Your API token" : "Your " + n + " API tokens";
    const became = apiTokens?.ended ? " " + tokens(apiTokens.ended) + " ended." : apiTokens?.kept ? " " + tokens(apiTokens.kept) + (apiTokens.kept === 1 ? " still works." : " still work.") : "";
    say("Your password is changed." + became + " Sign in with it now.");
  },
  consent: async v => { await follow(await post("/api/auth/oauth2/consent", { accept: true, cap: v.cap, password: v.password, oauth_query: oauthQuery })); },
};

if (page === "consent") {
  const deny = document.querySelector('[data-action="deny"]');
  deny?.addEventListener("click", async e => {
    e.preventDefault();
    try { await follow(await post("/api/auth/oauth2/consent", { accept: false, oauth_query: oauthQuery })); }
    catch (err) { error.textContent = err.message; error.hidden = false; }
  });
  const scopes = { openid: "know who you are", profile: "see your name", email: "see your email address", offline_access: "stay connected until you disconnect it" };
  const wants = (params.get("scope") || "").split(" ").filter(Boolean).map(s => scopes[s] || s);
  if (wants.length) document.querySelector(".platform-scopes").textContent = ", to " + wants.join(", ");
}

form.addEventListener("submit", async e => {
  e.preventDefault();
  error.hidden = true;
  if (!form.reportValidity()) return;
  const button = form.querySelector("button");
  button.disabled = true;
  try { await actions[page](Object.fromEntries(new FormData(form))); }
  catch (err) { error.textContent = err.message; error.hidden = false; }
  finally { button.disabled = false; }
});

// An invitation links to /signup?email=...&invite=..., the address it was sent to and its token.
if (page === "signup" && params.get("email")) form.querySelector('[name="email"]').value = params.get("email");
// The reset link carries the email, so a password manager knows which saved login to update.
if (page === "reset") document.getElementById("email").value = params.get("email") || "";
// Confirming an address leads here to choose the account's password, since one set before was dropped.
if (page === "reset" && params.has("confirmed")) {
  document.querySelector(".platform-title").textContent = "Choose your password";
  document.querySelector("button").textContent = "Set password";
  document.querySelector(".platform-intro").hidden = true;
}
if (page === "reset" && (params.get("error") || !params.get("token"))) {
  document.querySelector(".platform-intro").hidden = true;
  say("That reset link has expired or was already used. Ask for a new one from the sign-in page.");
}
if (page === "login" && !oauthQuery) fetch("/api/auth/get-session", { credentials: "same-origin" }).then(r => r.json()).then(s => s && s.session && finish()).catch(() => {});
`;

// The API tokens screen: the signed-in person's tokens, making one shown exactly once, and revoking.
export const TOKENS_PATH = "/tokens";

export function renderTokensScreen(appName: string, stylesheet: string | undefined): Response {
  return platformPage({
    title: "API tokens",
    appName,
    stylesheet,
    style: STYLE + TOKENS_STYLE,
    page: "tokens",
    script: TOKENS_SCRIPT,
    body: `<main class="platform-card platform-wide">
<p class="platform-app">${escape(appName)}</p>
<h1 class="platform-title">API tokens</h1>
<p class="platform-intro">A token lets a script call this app's API as you, sent as <code>Authorization: Bearer &lt;token&gt;</code>. Its level caps what it can do, so a leaked token can do no more.</p>
<form class="platform-form" novalidate>
<label class="platform-field"><span class="platform-label">Name</span><input class="platform-input" name="name" required maxlength="100" placeholder="What it is for"></label>
<label class="platform-field"><span class="platform-label">Level</span><select class="platform-input" name="cap">
<option value="read">read: look, never change</option><option value="create">create</option><option value="write">write</option><option value="delete">delete</option><option value="manage" selected>manage: all you can do</option></select></label>
<label class="platform-field"><span class="platform-label">Expires after (days, 1 to 365)</span><input class="platform-input" name="days" type="number" min="1" max="365" value="90" required></label>
<label class="platform-field"><span class="platform-label">Your password</span><input class="platform-input" name="password" type="password" autocomplete="current-password" required></label>
<p class="platform-error" role="alert" hidden></p>
<button class="platform-button" type="submit">Make a token</button></form>
<div class="platform-message" role="status" hidden></div>
<ul class="platform-tokens"></ul>
<nav class="platform-links"><a href="/">Back to the app</a></nav>
</main>`,
  });
}

const TOKENS_STYLE = `
.platform-wide{max-width:560px}
.platform-tokens{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px}
.platform-tokens li{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:10px 0;border-top:1px solid var(--platform-line);font-size:14px}
.platform-tokens small{display:block;color:var(--platform-muted)}
.platform-tokens button{font:inherit;padding:6px 10px;border:1px solid var(--platform-line);border-radius:8px;background:transparent;color:var(--platform-error);cursor:pointer}
`;

const TOKENS_SCRIPT = `
const form = document.querySelector(".platform-form");
const error = document.querySelector(".platform-error");
const message = document.querySelector(".platform-message");
const list = document.querySelector(".platform-tokens");

async function post(path, body) {
  const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), credentials: "same-origin" });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.message || data.error || "That didn't work. Try again.");
  return data;
}

const when = d => d ? new Date(d).toLocaleString() : "never";

async function load() {
  const r = await fetch("/api/auth/api-key/list", { credentials: "same-origin" });
  if (r.status === 401) { location.assign("/login?next=" + encodeURIComponent("/tokens")); return; }
  const data = await r.json().catch(() => []);
  const keys = Array.isArray(data) ? data : (data.apiKeys || []);
  list.replaceChildren(...keys.map(k => {
    const li = document.createElement("li");
    const text = document.createElement("div");
    const name = document.createElement("strong");
    name.textContent = k.name || "(no name)";
    const meta = document.createElement("small");
    const cap = (k.metadata && k.metadata.cap) || "manage";
    meta.textContent = (k.start || "") + "… · level " + cap + " · last used " + when(k.lastRequest) + " · expires " + when(k.expiresAt);
    text.append(name, meta);
    const revoke = document.createElement("button");
    revoke.type = "button";
    revoke.textContent = "Revoke";
    revoke.onclick = async () => {
      if (!confirm("Revoke " + (k.name || "this token") + "? Scripts using it stop working at once.")) return;
      try { await post("/api/auth/api-key/delete", { keyId: k.id }); load(); }
      catch (err) { error.textContent = err.message; error.hidden = false; }
    };
    li.append(text, revoke);
    return li;
  }));
}

form.addEventListener("submit", async e => {
  e.preventDefault();
  error.hidden = true;
  if (!form.reportValidity()) return;
  const v = Object.fromEntries(new FormData(form));
  try {
    const made = await post("/api/auth/api-key/create", { name: v.name, expiresIn: Number(v.days) * 86400, metadata: { cap: v.cap }, password: v.password });
    const note = document.createElement("p");
    note.textContent = "Copy it now; it is never shown again.";
    const code = document.createElement("p");
    code.className = "platform-code";
    code.textContent = made.key;
    message.replaceChildren(note, code);
    message.hidden = false;
    form.reset();
    load();
  } catch (err) { error.textContent = err.message; error.hidden = false; }
});

load();
`;

// The invitations screen: the owner and admins invite an address to sign up, and revoke open ones.
export function renderInvitesScreen(appName: string, stylesheet: string | undefined): Response {
  return platformPage({
    title: "Invitations",
    appName,
    stylesheet,
    style: STYLE + TOKENS_STYLE,
    page: "invites",
    script: INVITES_SCRIPT,
    body: `<main class="platform-card platform-wide">
<p class="platform-app">${escape(appName)}</p>
<h1 class="platform-title">Invitations</h1>
<p class="platform-intro">Sign-up is invite-only. An invitation lets one address create an account within 14 days; it is emailed a link.</p>
<form class="platform-form" novalidate>
<label class="platform-field"><span class="platform-label">Email</span><input class="platform-input" name="email" type="email" required autocomplete="off"></label>
<p class="platform-error" role="alert" hidden></p>
<button class="platform-button" type="submit">Invite</button></form>
<div class="platform-message" role="status" hidden></div>
<ul class="platform-tokens"></ul>
<nav class="platform-links"><a href="/">Back to the app</a></nav>
</main>`,
  });
}

const INVITES_SCRIPT = `
const form = document.querySelector(".platform-form");
const error = document.querySelector(".platform-error");
const message = document.querySelector(".platform-message");
const list = document.querySelector(".platform-tokens");
const fail = err => { error.textContent = err.message; error.hidden = false; };

async function call(method, path, body) {
  const r = await fetch(path, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body), credentials: "same-origin" });
  if (r.status === 401) { location.assign("/login?next=" + encodeURIComponent("/invites")); return; }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.message || data.error || "That didn't work. Try again.");
  return data;
}

async function load() {
  const invites = (await call("GET", "/api/platform/invites")) || [];
  list.replaceChildren(...invites.map(i => {
    const li = document.createElement("li");
    const text = document.createElement("div");
    const address = document.createElement("strong");
    address.textContent = i.email;
    const meta = document.createElement("small");
    meta.textContent = "expires " + new Date(i.expiresAt).toLocaleString();
    text.append(address, meta);
    const revoke = document.createElement("button");
    revoke.type = "button";
    revoke.textContent = "Revoke";
    revoke.onclick = async () => {
      if (!confirm("Revoke the invitation for " + i.email + "?")) return;
      try { await call("DELETE", "/api/platform/invites/" + i.id); load(); } catch (err) { fail(err); }
    };
    li.append(text, revoke);
    return li;
  }));
}

form.addEventListener("submit", async e => {
  e.preventDefault();
  error.hidden = true;
  if (!form.reportValidity()) return;
  const email = new FormData(form).get("email");
  try {
    await call("POST", "/api/platform/invites", { email });
    message.replaceChildren(Object.assign(document.createElement("p"), { textContent: "Invited " + email + "; they were emailed a link." }));
    message.hidden = false;
    form.reset();
    load();
  } catch (err) { fail(err); }
});

load().catch(fail);
`;

// The connected apps screen: each AI client the signed-in person allowed over MCP, where its access
// goes and its level, and revoking it.
export function renderConnectedAppsScreen(appName: string, stylesheet: string | undefined): Response {
  return platformPage({
    title: "Connected apps",
    appName,
    stylesheet,
    style: STYLE + TOKENS_STYLE,
    page: "connected-apps",
    script: CONNECTED_APPS_SCRIPT,
    body: `<main class="platform-card platform-wide">
<p class="platform-app">${escape(appName)}</p>
<h1 class="platform-title">Connected apps</h1>
<p class="platform-intro">AI apps you allowed to use this app as you. Revoke one to end its access at once.</p>
<p class="platform-error" role="alert" hidden></p>
<p class="platform-message" role="status" hidden>No apps are connected.</p>
<ul class="platform-tokens"></ul>
<nav class="platform-links"><a href="/">Back to the app</a></nav>
</main>`,
  });
}

const CONNECTED_APPS_SCRIPT = `
const error = document.querySelector(".platform-error");
const empty = document.querySelector(".platform-message");
const list = document.querySelector(".platform-tokens");
const fail = err => { error.textContent = err.message; error.hidden = false; };

async function call(method, path) {
  const r = await fetch(path, { method, credentials: "same-origin" });
  if (r.status === 401) { location.assign("/login?next=" + encodeURIComponent("/connected-apps")); return; }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.message || data.error || "That didn't work. Try again.");
  return data;
}

async function load() {
  const apps = (await call("GET", "/api/platform/connected-apps")) || [];
  empty.hidden = apps.length > 0;
  list.replaceChildren(...apps.map(a => {
    const li = document.createElement("li");
    const text = document.createElement("div");
    const name = document.createElement("strong");
    name.textContent = (a.name || "(no name)") + (a.verified ? "" : " (unverified)");
    const meta = document.createElement("small");
    meta.textContent = "access goes to " + a.hosts.join(", ") + " · level " + a.cap + " · connected " + new Date(a.connectedAt).toLocaleString();
    text.append(name, meta);
    const revoke = document.createElement("button");
    revoke.type = "button";
    revoke.textContent = "Revoke";
    revoke.onclick = async () => {
      if (!confirm("Revoke " + (a.name || "this app") + "? It stops working at once.")) return;
      try { await call("DELETE", "/api/platform/connected-apps/" + a.id); load(); } catch (err) { fail(err); }
    };
    li.append(text, revoke);
    return li;
  }));
}

load().catch(fail);
`;
