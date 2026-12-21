import { library } from './library.mjs';
import { enqueue } from './cnc.mjs';
import { projectStore } from './projects.mjs';
import { Container, getContainer } from "@cloudflare/containers";
import { gate, forge, legacy } from "./access.mjs";

export class Cam extends Container {
  defaultPort = 8080;
  sleepAfter = "30m";
  envVars = {BAYWATCH_BUDGET: "http://budget.internal", ...Object.fromEntries(["CAM_ORIGIN_KEY", "FLASK_SECRET_KEY", "ONSHAPE_CLIENT_ID",
    "ONSHAPE_CLIENT_SECRET"].filter(k => this.env[k]).map(k => [k, this.env[k]]))};
}

// Assign through the base class setter that registers the egress handler.
Cam.outboundByHost = {
  "budget.internal": (req, env) => env.BUDGET.getByName("team-7790").fetch(req)
};

export default {
  fetch(request, env) {
    if (!env.CAM_ORIGIN_KEY || !env.FLASK_SECRET_KEY) return new Response("Not configured", {status: 503});
    const url = new URL(request.url);
    const store = req => env.PROJECTS.getByName("team-7790").fetch(req);
    const origin = req => getContainer(env.CAM, "team-7790").fetch(req);
    // Existing paired receivers still poll the original endpoint.
    if ([forge, legacy].includes(url.origin) && url.pathname === '/api/cnc/device')
      return store(request);
    return gate(request, env, req => {
      if (url.pathname === '/api/cnc/send') return enqueue(req,origin,store);
      if (url.pathname.startsWith('/api/cnc/') || url.pathname.startsWith('/api/projects')) return store(req);
      return library(req) ?? origin(req);
    });
  }
};

// Only the container's intercepted outbound requests reach this object. No
// public route exposes team CAD or gives the Python process dashboard D1 access.
export { ContainerProxy } from "@cloudflare/containers";
import { DurableObject } from "cloudflare:workers";

export class Budget extends DurableObject {
  async fetch(request) {
    const path = new URL(request.url).pathname;
    const storage = this.ctx.storage;
    if (path === "/machine") {
      const update = request.method === "PUT" ? await request.json() : null;
      return storage.transaction(async tx => {
        const current = await tx.get("machine") || { revision: 0 };
        if (!update) return Response.json(current);
        if (update.revision !== current.revision) return Response.json({ conflict: true });
        const next = { ...update, revision: current.revision + 1 };
        await tx.put("machine", next);
        return Response.json(next);
      });
    }
    if (path === "/usage") {
      const key = "usage:" + new Date().getUTCFullYear();
      const count = await storage.get(key) || 0;
      if (request.method === "POST") await storage.put(key, count + 1);
      return Response.json(count);
    }
    // Onshape OAuth tokens per Dashboard account, so a container restart keeps them.
    const account = path.match(/^\/onshape-tokens\/(\d{1,12})$/)?.[1];
    if (account) {
      const key = "onshape-tokens:" + account;
      if (request.method === "PUT") await storage.put(key, await request.text());
      else if (request.method === "DELETE") await storage.delete(key);
      else {
        const value = await storage.get(key);
        return value ? new Response(value, {headers: {"Content-Type": "application/json"}}) : new Response(null, {status: 404});
      }
      return new Response(null, {status: 204});
    }
    if (!/^\/[a-f0-9]{64}$/.test(path)) return new Response(null, {status: 400});
    // Immutable blobs can exceed a single storage value. Publish them atomically.
    if (request.method === "PUT") {
      const bytes = new Uint8Array(await request.arrayBuffer());
      const chunk = 100_000;
      if (!bytes.length || bytes.length > 8_000_000) return new Response(null, {status: 204});
      const entries = {[path]: Math.ceil(bytes.length / chunk)};
      for (let i = 0; i < entries[path]; i++) entries[path + ":" + i] = bytes.slice(i * chunk, (i + 1) * chunk);
      await storage.put(entries);
      return new Response(null, {status: 204});
    }
    const count = await storage.get(path);
    if (!count) return new Response(null, {status: 404});
    const keys = Array.from({length: count}, (_, i) => path + ":" + i);
    const chunks = await storage.get(keys);
    return new Response(new Blob(keys.map(key => chunks.get(key))));
  }
}

export class Projects extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.handle = projectStore(ctx.storage);
  }
  async fetch(request) {
    try { return await this.handle(request); }
    catch (err) {
      console.error("Project request failed", err.message);
      return Response.json({error:"Project request failed. Try again."}, {status:500});
    }
  }
}
