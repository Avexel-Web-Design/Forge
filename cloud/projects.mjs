import { cncStore } from './cnc.mjs';
// One SQLite Durable Object per team. Publish each revision and its files atomically.
export function projectStore(storage) {
  const query = (sql, ...args) => [...storage.sql.exec(sql, ...args)];
  query('CREATE TABLE IF NOT EXISTS folders (name TEXT PRIMARY KEY COLLATE NOCASE)');
  query('CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, creator TEXT, name TEXT, folder TEXT, revision INTEGER, updated INTEGER, deleted INTEGER DEFAULT 0)');
  query('CREATE TABLE IF NOT EXISTS versions (project TEXT, revision INTEGER, author TEXT, updated INTEGER, data TEXT, PRIMARY KEY(project,revision))');
  query('CREATE TABLE IF NOT EXISTS files (hash TEXT, chunk INTEGER, data BLOB, PRIMARY KEY(hash,chunk))');
  query('CREATE TABLE IF NOT EXISTS assets (project TEXT, hash TEXT, PRIMARY KEY(project,hash))');
  const json = (data,status=200) => Response.json(data,{status,headers:{'Cache-Control':'no-store'}});
  const error = (message,status=400) => json({error:message},status);
  const conflict = () => error('Another teammate saved changes. Open the latest version or save your edits as a copy.',409);
  const valid = s => typeof s === 'string' && s.trim() && s.length <= 100;
  const cnc = cncStore(query,storage);
  return async request => {
    if (new URL(request.url).pathname.startsWith('/api/cnc/')) return cnc(request);
    const actor = request.headers.get('X-Cam-Account');
    const staff = request.headers.get('X-Cam-Staff') === '1';
    if (!actor) return error('Sign in first.',403);
    const {pathname,searchParams} = new URL(request.url);
    const id = searchParams.get('id');
    const method = request.method;
    const find = () => query('SELECT * FROM projects WHERE id=? AND deleted=0',id)[0];
    if (method === 'GET') {
      if (!id) return json({
        folders:query('SELECT name FROM folders ORDER BY name').map(f=>f.name),
        projects:query('SELECT * FROM projects WHERE deleted=0 ORDER BY updated DESC').map(p=>({...p, canDelete:staff || actor===p.creator}))
      });
      const project = find();
      if (!project) return error('Project unavailable.',404);
      if (searchParams.has('history')) return json(query('SELECT revision,updated,author FROM versions WHERE project=? ORDER BY revision DESC',id));
      const hash = searchParams.get('file');
      if (hash) {
        if (!query('SELECT 1 FROM assets WHERE project=? AND hash=?',id,hash).length) return error('File unavailable.',404);
        return new Response(new Blob(query('SELECT data FROM files WHERE hash=? ORDER BY chunk',hash).map(r=>r.data)),{headers:{'Cache-Control':'private, no-store','Content-Type':'application/octet-stream','X-Content-Type-Options':'nosniff'}});
      }
      const [version] = query('SELECT data FROM versions WHERE project=? AND revision=?',id,Number(searchParams.get('version') || project.revision));
      if (!version) return error('Version unavailable.',404);
      const data = JSON.parse(version.data);
      // Folder membership is library metadata, independent of cut history.
      data.folder = project.folder;
      return json({project,data});
    }
    if (method === 'PATCH' && pathname === '/api/projects/folders') {
      const {original,name} = await request.json();
      if (!valid(original) || !valid(name)) return error('Enter a folder name.');
      const next = name.trim();
      return storage.transactionSync(() => {
        if (!query('SELECT 1 FROM folders WHERE name=? COLLATE BINARY',original).length)
          return error('Folder changed. Reload the library.',409);
        if (next === original) return json({ok:true});
        if (query('SELECT 1 FROM folders WHERE name=? AND name<>? COLLATE BINARY',next,original).length)
          return error('A folder with that name already exists.',409);
        query('UPDATE folders SET name=? WHERE name=?',next,original);
        query('UPDATE projects SET folder=? WHERE folder=?',next,original);
        query('UPDATE deliveries SET folder=? WHERE folder=? AND delivered IS NULL',next,original);
        if (query('SELECT secret FROM receiver')[0].secret)
          query('INSERT INTO folder_moves VALUES(?,?,?)',crypto.randomUUID(),original,next);
        return json({ok:true});
      });
    }
    if (method === 'DELETE') {
      if (pathname === '/api/projects/folders') {
        const name = searchParams.get('name');
        if (!valid(name)) return error('Choose a folder.');
        const deleteProjects = searchParams.get('deleteProjects') === '1';
        return storage.transactionSync(() => {
          const inFolder = query('SELECT creator FROM projects WHERE folder=? COLLATE NOCASE AND deleted=0',name);
          // Bulk deletion follows the per-project rule: leadership, or the project's creator.
          const deletable = deleteProjects ? inFolder.filter(p => staff || actor===p.creator).length : 0;
          if (deletable) {
            if (staff) query('UPDATE projects SET deleted=1 WHERE folder=? COLLATE NOCASE AND deleted=0',name);
            else query('UPDATE projects SET deleted=1 WHERE folder=? COLLATE NOCASE AND deleted=0 AND creator=?',name,actor);
          }
          query("UPDATE projects SET folder='' WHERE folder=? COLLATE NOCASE AND deleted=0",name);
          query('DELETE FROM folders WHERE name=?',name);
          return json({ok:true,deletedProjects:deletable,keptProjects:inFolder.length-deletable});
        });
      }
      const p = find();
      if (!p || (!staff && actor!==p.creator)) return error('Only the creator or team leadership can delete this project.',403);
      if (p.revision !== Number(searchParams.get('revision'))) return conflict();
      query('UPDATE projects SET deleted=1 WHERE id=?',id);
      return json({ok:true});
    }
    if (method !== 'POST') return error('Invalid request.',405);
    if (pathname === '/api/projects/folders') {
      const {name} = await request.json();
      if (!valid(name)) return error('Enter a folder name.');
      query('INSERT OR IGNORE INTO folders VALUES (?)',name.trim());
      return json({ok:true});
    }
    const form = await request.formData();
    const raw = form.get('data');
    if (typeof raw !== 'string' || new TextEncoder().encode(raw).length > 1500000) return error('Project settings too large.',413);
    const data = JSON.parse(raw);
    if (!valid(data.name) || typeof data.folder !== 'string' || !Array.isArray(data.parts)) return error('Invalid project.');
    const files = new Map();
    for (const {hash} of data.parts) {
      if (!/^[a-f0-9]{64}$/.test(hash)) return error('Invalid file reference.');
      if (files.has(hash) || query('SELECT 1 FROM files WHERE hash=? LIMIT 1',hash).length) continue;
      const file = form.get(hash);
      if (!file?.size) return error('Missing DXF.');
      const bytes = await file.arrayBuffer();
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
      if (Array.from(digest, b => b.toString(16).padStart(2,'0')).join('') !== hash) return error('DXF checksum mismatch.');
      files.set(hash,bytes);
    }
    return storage.transactionSync(()=>{
      const key = id || crypto.randomUUID();
      const current = id && find();
      if (id && (!current || current.revision !== Number(form.get('revision')))) return conflict();
      // A folder can be removed while an editor is open or uploading files.
      const folder = current && form.get('previousFolder') === data.folder
        ? current.folder : query('SELECT name FROM folders WHERE name=?',data.folder)[0]?.name || '';
      const revision = (current?.revision || 0)+1, now = Date.now();
      for (const [hash,bytes] of files) {
        for (let i=0;i<bytes.byteLength;i+=500000)
          query('INSERT OR IGNORE INTO files VALUES (?,?,?)',hash,i,bytes.slice(i,i+500000));
      }
      for (const {hash} of data.parts) query('INSERT OR IGNORE INTO assets VALUES (?,?)',key,hash);
      query('INSERT INTO versions VALUES (?,?,?,?,?)',key,revision,actor,now,raw);
      query('INSERT INTO projects(id,creator,name,folder,revision,updated) VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,folder=excluded.folder,revision=excluded.revision,updated=excluded.updated',key,actor,data.name.trim(),folder,revision,now);
      return json({id:key,revision,folder});
    });
  };
}
