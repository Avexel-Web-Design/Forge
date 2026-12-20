import { DatabaseSync } from 'node:sqlite';
import { projectStore } from '../cloud/projects.mjs';

export function testStore() {
  const db = new DatabaseSync(':memory:');
  return projectStore({
    sql:{exec:(sql,...args)=>db.prepare(sql).all(...args.map(a=>a instanceof ArrayBuffer ? new Uint8Array(a) : a))},
    transactionSync(fn) {
      db.exec('BEGIN');
      try { const result = fn(); db.exec('COMMIT'); return result; }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    }
  });
}

export async function connectProjects(page, store, actor='1') {
  await page.route('**/api/projects**',async route=>{
    const req = route.request();
    const request = new Request(req.url(),{method:req.method(),headers:{...req.headers(),'X-Cam-Account':actor},
      body:req.postDataBuffer() ?? undefined});
    const res = await store(request);
    await route.fulfill({status:res.status,headers:Object.fromEntries(res.headers),body:Buffer.from(await res.arrayBuffer())});
  });
}
