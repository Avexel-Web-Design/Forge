import test from "node:test";
import assert from "node:assert/strict";
import { gate } from "./access.mjs";

const dash = "https://dash.frc7790.com";
const cam = "https://cam.frc7790.com";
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
  assert.equal((await gate(new Request(cam), env, block)).headers.get("Location"), dash+"/cam-login");
  const kiosk = new Request(dash+"/cam-login",{headers:{cookie:"learnfrc_kiosk=1; learnfrc_google_session=token"}});
  assert.equal((await gate(kiosk,env,block)).status,403);
});
test("approved dashboard session, handoff origin and revocation", async () => {
  const first = await gate(new Request(dash+"/cam-login", {headers:{cookie:"learnfrc_google_session=fixture"}}),env,block);
  const ticket = (await first.text()).match(/value="([^"]+)"/)[1];
  const post = origin => new Request(cam+"/session/dashboard", {method:"POST",headers:{origin},body:new URLSearchParams({ticket})});
  assert.equal((await gate(post(cam),env,block)).status,403);
  const login = await gate(post(dash),env,block);
  assert.equal(login.status,303);
  const cookie = login.headers.get("Set-Cookie").split(";")[0];
  const request = new Request(cam+"/app",{headers:{cookie:cookie+"; session=abc; unrelated=drop","X-Cam-Account":"attacker"}});
  await gate(request,env,req=>{
    assert.equal(req.headers.get("X-Cam-Account"),"7790");
    assert.equal(req.headers.get("Cookie"),"session=abc");
  });
  const revoked = {...env, DASHBOARD:{prepare:()=>({bind:()=>({first:async()=>null})})}};
  assert.equal((await gate(request,revoked,block)).status,302);
});
