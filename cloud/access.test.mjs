import test from "node:test";
import assert from "node:assert/strict";
import { gate } from "./access.mjs";

const dash = "https://dash.frc7790.com";
const cam = "https://forge.frc7790.com";
const env = { CAM_LOGIN_KEY: "x".repeat(32), CAM_ORIGIN_KEY: "test",
  DASHBOARD: { prepare(sql) {
    assert.match(sql, /a.status='approved'/);
    return {bind(id) {
      assert.match(id, /^google:[a-f0-9]{64}$/);
      return { first: async () => ({id: 7790}) };
    }};
  }}
};
const block = () => assert.fail("reached origin");
test("guest requests cannot use DXF, downloads, or panel data", async () => {
  for (const path of ["/download/x","/part-outline","/session/verify","/onshape/export-face"]) {
    assert.equal((await gate(new Request(cam+path), env, block)).status, 403);
  }
  for (const path of ["/", "/parts", "/layout", "/preview"]) {
    assert.equal((await gate(new Request(cam+path), env, block)).headers.get("Location"), dash+"/forge-login");
  }
  const kiosk = new Request(dash+"/forge-login",{headers:{cookie:"learnfrc_kiosk=1; learnfrc_google_session=token"}});
  assert.equal((await gate(kiosk,env,block)).status,403);
});
test("approved dashboard session, handoff origin and revocation", async () => {
  const first = await gate(new Request(dash+"/forge-login", {headers:{cookie:"learnfrc_google_session=fixture"}}),env,block);
  const page = await first.text();
  assert.doesNotMatch(page, /Open Forge/);
  assert.match(page, /<form method="post" action="https:\/\/forge\.frc7790\.com\/session\/dashboard">/);
  const nonce = page.match(/<script nonce="([^"]+)">document\.forms\[0\]\.submit\(\)<\/script>/)[1];
  assert.ok(first.headers.get("Content-Security-Policy").includes("script-src 'nonce-" + nonce + "'"));
  const ticket = page.match(/value="([^"]+)"/)[1];
  const post = origin => new Request(cam+"/session/dashboard", {method:"POST",headers:{origin},body:new URLSearchParams({ticket})});
  assert.equal((await gate(post(cam),env,block)).status,403);
  const login = await gate(post(dash),env,block);
  assert.equal(login.status,303);
  assert.equal(login.headers.get("location"), cam + "/");
  const cookie = login.headers.get("Set-Cookie").split(";")[0];
  const request = new Request(cam+"/",{headers:{cookie:cookie+"; session=abc; unrelated=drop","X-Cam-Account":"attacker","X-Cam-Staff":"1","X_Cam_Staff":"1"}});
  await gate(request,env,req=>{
    assert.equal(req.headers.get("X-Cam-Account"),"7790");
    assert.equal(req.headers.get("Cookie"),"session=abc");
    assert.equal(req.headers.get("X-Cam-Staff"), "0");
    assert.equal(req.headers.get("X_Cam_Staff"), null);
  });
  for (const role of ["captain", "coach", "mentor", "student"]) {
    const auth = {...env, DASHBOARD:{prepare:()=>({bind:()=>({first:async()=>({id:7790,role})})})}};
    await gate(request, auth, req => {
      assert.equal(req.headers.get("X-Cam-Staff"), role === "student" ? "0" : "1");
    });
  }
  const revoked = {...env, DASHBOARD:{prepare:()=>({bind:()=>({first:async()=>null})})}};
  assert.equal((await gate(request,revoked,block)).status,302);
});


test("legacy bookmarks redirect to clean URLs with query strings intact", async () => {
  for (const path of ["", "/", "/parts", "/layout", "/preview"]) {
    const res = await gate(new Request(cam + "/app" + path + "?debug=1"), env, block);
    assert.equal(res.status, 308);
    assert.equal(res.headers.get("location"), cam + (path || "/") + "?debug=1");
  }
});

test("old project links survive the move to Forge and Dashboard handoff", async () => {
  const suffix = "?project=" + crypto.randomUUID();
  const old = "https://cam.frc7790.com";
  const moved = await gate(new Request(old + "/" + suffix), env, block);
  assert.equal(moved.status, 308);
  assert.equal(moved.headers.get("location"), cam + "/" + suffix);
  const guest = await gate(new Request(moved.headers.get("location")),env,block);
  assert.equal(guest.headers.get("location"), dash + "/forge-login" + suffix);
  const handoff = await gate(new Request(guest.headers.get("location"), {
    headers:{cookie:"learnfrc_google_session=fixture"}
  }),env,block);
  const page = await handoff.text();
  const action = page.match(/action="([^"]+)"/)[1];
  assert.equal(action, cam + "/session/dashboard" + suffix);
  const ticket = page.match(/value="([^"]+)"/)[1];
  const login = await gate(new Request(action, {
    method:"POST",headers:{origin:dash},body:new URLSearchParams({ticket})
  }),env,block);
  assert.equal(login.headers.get("location"),cam + "/" + suffix);
  assert.equal((await gate(new Request(old+"/api/projects",{method:"POST"}),env,block)).status,403);
});

test("Onshape panel signs in with a token when the browser withholds cookies", async () => {
  const panel = cam + "/onshape/element-panel?documentId=d";
  const guest = await gate(new Request(panel), env, block);
  assert.equal(guest.status, 200);
  assert.match(guest.headers.get("Content-Security-Policy"), /frame-ancestors https:\/\/\*\.onshape\.com/);
  assert.match(await guest.text(), /\/session\/panel/);
  // Assets load without credentials, with only the origin key.
  await gate(new Request(cam + "/static/wizard.js"), env, req => {
    assert.equal(req.headers.get("X-Cam-Key"), "test");
    assert.equal(req.headers.get("X-Cam-Account"), null);
  });
  assert.equal((await gate(new Request(cam + "/static/x", {method: "POST", headers: {origin: cam}}), env, block)).status, 403);
  // The sign-in window goes through Dashboard and lands back on /session/panel.
  assert.equal((await gate(new Request(cam + "/session/panel"), env, block)).headers.get("location"), dash + "/forge-login?panel=1");
  const handoff = await gate(new Request(dash + "/forge-login?panel=1", {headers: {cookie: "learnfrc_google_session=fixture"}}), env, block);
  const page = await handoff.text();
  const ticket = page.match(/value="([^"]+)"/)[1];
  const login = await gate(new Request(page.match(/action="([^"]+)"/)[1], {
    method: "POST", headers: {origin: dash}, body: new URLSearchParams({ticket})}), env, block);
  assert.equal(login.headers.get("location"), cam + "/session/panel");
  const cookie = login.headers.get("Set-Cookie").split(";")[0];
  const minted = await (await gate(new Request(cam + "/session/panel", {headers: {cookie}}), env, block)).text();
  const token = JSON.parse(minted.match(/forgeToken: ("[^"]+")/)[1]);
  // The token opens the panel page and authenticates API calls.
  await gate(new Request(panel + "&forge_token=" + token), env, req => {
    assert.equal(req.headers.get("X-Cam-Account"), "7790");
    assert.equal(new URL(req.url).searchParams.get("forge_token"), null);
  });
  await gate(new Request(cam + "/onshape/export-face", {method: "POST", headers: {origin: cam, authorization: "Bearer " + token}}),
    env, req => assert.equal(req.headers.get("authorization"), null));
  // It is not a cookie substitute, and a cookie value is not a panel token.
  assert.equal((await gate(new Request(cam + "/download/x", {headers: {cookie: "__Host-baywatch=" + token}}), env, block)).status, 403);
  assert.equal((await gate(new Request(cam + "/download/x", {headers: {authorization: "Bearer " + cookie.split("=")[1]}}), env, block)).status, 403);
});
