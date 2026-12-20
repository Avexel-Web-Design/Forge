import { EncryptJWT, jwtDecrypt } from "jose";

const dash = "https://dash.frc7790.com";
export const forge = "https://forge.frc7790.com";
export const legacy = "https://cam.frc7790.com";
const cookieName = "__Host-baywatch";
const cookie = (req, name) => req.headers.get("cookie")?.split(/;\s*/).find(c => c.startsWith(name + "="))?.slice(name.length + 1);
const deny = () => new Response("Sign in through the team dashboard.", { status: 403 });
const html = (body, policy) => new Response(body, { headers: {
  "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; " + policy,
  "Referrer-Policy": "origin"
}});

// Match LearnFRC's session lookup, including approval and logout on every request.
// Dashboard cookies stay on dash. Only an encrypted, short-lived grant crosses hosts.
async function member(env, id) {
  return env.DASHBOARD.prepare(
    "SELECT a.id, a.role FROM sessions s JOIN accounts a ON a.id=s.account_id " +
    "WHERE s.id=? AND s.expires_at>? AND a.status='approved' " +
    "AND (a.google_subject IS NOT NULL OR a.secondary_google_subject IS NOT NULL)"
  ).bind(id, new Date().toISOString()).first();
}

async function seal(key, sid, audience, duration) {
  return new EncryptJWT({ sid }).setProtectedHeader({ alg: "dir", enc: "A256GCM" })
    .setIssuer(dash).setAudience(audience).setExpirationTime(duration).encrypt(key);
}
async function open(key, value, audience) {
  if (!value) return null;
  try {
    return (await jwtDecrypt(value, key, { issuer: dash, audience, keyManagementAlgorithms: ["dir"],
      contentEncryptionAlgorithms: ["A256GCM"] })).payload.sid;
  } catch { return null; }
}

export async function gate(request, env, forward) {
  const url = new URL(request.url);
  if (url.origin === legacy) {
    if (!["GET","HEAD"].includes(request.method)) return deny();
    url.hostname = new URL(forge).hostname;
    return Response.redirect(url, 308);
  }
  // Only forward a project identifier through login, never an arbitrary return URL.
  const project = url.searchParams.get("project");
  const suffix = /^[a-f0-9-]{36}$/i.test(project || "") ? "?project=" + project : "";
  if (!env.CAM_LOGIN_KEY || env.CAM_LOGIN_KEY.length < 32) return deny();
  const key = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(env.CAM_LOGIN_KEY)));
  if (url.origin === dash) {
    if (url.pathname !== "/forge-login" || request.method !== "GET" || cookie(request, "learnfrc_kiosk")) return deny();
    const token = cookie(request, "learnfrc_google_session");
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token || ""));
    const sid = "google:" + Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
    if (!token || !await member(env, sid)) {
      return html(`<p><a href="/login" target="_blank" rel="noopener">Sign in to Dashboard</a>, then <a href="${forge}/${suffix}">continue to Forge</a>.</p>`, "frame-ancestors 'none'");
    }
    const ticket = await seal(key, sid, "handoff", "60s");
    const nonce = crypto.randomUUID();
    return html(`<!doctype html><title>Signing in to Forge</title>
      <form method="post" action="${forge}/session/dashboard${suffix}">
        <input type="hidden" name="ticket" value="${ticket}">
        <noscript><button>Continue to Forge</button></noscript>
      </form>
      <script nonce="${nonce}">document.forms[0].submit()</script>`,
      `frame-ancestors 'none'; form-action ${forge}; script-src 'nonce-${nonce}'`);
  }
  if (url.origin !== forge) return deny();
  if (/^\/app(?:\/(?:parts|layout|preview)?)?$/.test(url.pathname)) {
    url.pathname = url.pathname.slice(4) || "/";
    return Response.redirect(url, 308);
  }
  if (url.pathname === "/session/dashboard") {
    if (request.method !== "POST" || request.headers.get("origin") !== dash) return deny();
    const sid = await open(key, (await request.formData()).get("ticket"), "handoff");
    if (!sid || !await member(env, sid)) return deny();
    const value = await seal(key, sid, forge, "8h");
    return new Response(null, {status: 303, headers: {Location: forge + "/" + suffix, "Cache-Control": "no-store",
      "Set-Cookie": cookieName + "=" + value + "; Path=/; Secure; HttpOnly; SameSite=None; Max-Age=28800"}});
  }
  if (!["GET","HEAD"].includes(request.method) && request.headers.get("origin") !== forge) return deny();
  const sid = await open(key, cookie(request, cookieName), forge);
  const actor = sid && await member(env, sid);
  if (!actor) {
    if (["/", "/parts", "/layout", "/toolpaths", "/settings", "/preview"].includes(url.pathname)) return Response.redirect(dash + "/forge-login" + suffix, 302);
    if (["/onshape/element-panel", "/onshape-panel"].includes(url.pathname)) {
      return html('<a href="' + dash + '/forge-login" target="_top">Sign in with Dashboard</a>, then reopen this panel.', "frame-ancestors https://*.onshape.com");
    }
    return deny();
  }
  const headers = new Headers(request.headers);
  for (const h of ["authorization","cookie","x-forwarded-host","x-forwarded-proto","x-cam-account","x-cam-key"]) headers.delete(h);
  for (const name of Array.from(headers.keys())) {
    if (name.replaceAll("_", "-").startsWith("x-cam-")) headers.delete(name);
  }
  const session = cookie(request, "session");
  if (session) headers.set("Cookie", "session=" + session);
  headers.set("X-Cam-Staff", ["captain", "mentor", "coach"].includes(actor.role) ? "1" : "0");
  headers.set("X-Cam-Account", String(actor.id));
  headers.set("X-Cam-Key", env.CAM_ORIGIN_KEY);
  headers.set("X-Forwarded-Proto", "https");
  headers.set("X-Forwarded-Host", url.host);
  return forward(new Request(request, { headers, redirect: "manual" }));
}
