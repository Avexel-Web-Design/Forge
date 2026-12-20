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
