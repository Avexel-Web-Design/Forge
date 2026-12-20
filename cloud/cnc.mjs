// Only the Worker can supply the program. Never accept G-code from the browser.
export async function enqueue(req, origin, store) {
  if (req.method !== 'POST') return new Response(null, { status: 405 });
  const { id, revision, token } = (await req.json().catch(() => null)) || {};
  if (
    typeof token !== 'string' ||
    !/^[\w-]{43}$/.test(token) ||
    typeof id !== 'string' ||
    id.length > 100 ||
    !Number.isInteger(revision)
  )
    return Response.json({ error: 'Save and preview the project first.' }, { status: 400 });
  const url = new URL('/download/' + token, req.url);
  const headers = new Headers({ 'X-Cam-Transfer': '1' });
  for (const h of ['X-Cam-Key', 'X-Cam-Account', 'X-Cam-Staff', 'Cookie'])
    if (req.headers.has(h)) headers.set(h, req.headers.get(h));
  const file = await origin(new Request(url, { headers, redirect: 'manual' }));
  if (file.status !== 200 || !file.headers.get('Content-Disposition')?.startsWith('attachment'))
    return Response.json(
      { error: 'Program expired or settings changed. Regenerate the preview.' },
      { status: 409 },
    );
  return store(
    new Request(new URL('/api/cnc/send', url), {
      method: 'POST',
      headers: {
        'X-Cam-Account': headers.get('X-Cam-Account'),
        'X-Project': encodeURIComponent(id),
        'X-Revision': String(revision),
      },
      body: await file.arrayBuffer(),
    }),
  );
}

export function cncStore(q, storage) {
  q('CREATE TABLE IF NOT EXISTS folder_moves (id TEXT PRIMARY KEY, original TEXT, destination TEXT)');
  q(
    'CREATE TABLE IF NOT EXISTS receiver (slot INTEGER PRIMARY KEY, code TEXT, expires INTEGER, secret TEXT, seen INTEGER DEFAULT 0)',
  );
  q('INSERT OR IGNORE INTO receiver(slot) VALUES(1)');
  q(
    'CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY, actor TEXT, folder TEXT, name TEXT, created INTEGER, delivered INTEGER)',
  );
  q('CREATE TABLE IF NOT EXISTS programs (id TEXT, part INTEGER, bytes BLOB, PRIMARY KEY(id,part))');
  const reply = (body, status = 200) =>
    Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
  const denied = () => reply({ error: 'Access denied.' }, 403);
  const digest = async (value) =>
    Array.from(
      new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))),
      (b) => b.toString(16).padStart(2, '0'),
    ).join('');
  return async (req) => {
    const path = new URL(req.url).pathname;
    const actor = req.headers.get('X-Cam-Account');
    const staff = req.headers.get('X-Cam-Staff') === '1';
    const post = req.method === 'POST';
    if (path === '/api/cnc/device') {
      const auth = req.headers.get('Authorization') || '';
      if (!post || !/^Bearer [\da-f-]{36,72}$/.test(auth)) return denied();
      const hash = await digest(auth.slice(7));
      // Only a pairing request needs a fresh long-lived credential.
      const secret = auth.length === 43 ? crypto.randomUUID() + crypto.randomUUID() : null;
      const next = secret && (await digest(secret));
      const [device] = q('SELECT * FROM receiver');
      if (secret && device.code === hash && device.expires > Date.now()) {
        q('UPDATE receiver SET code=NULL, secret=?, seen=?', next, Date.now());
        return reply({ secret });
      }
      if (device.secret !== hash) return denied();
      q('UPDATE receiver SET seen=?', Date.now());
      const ack = req.headers.get('X-Delivered');
      if (ack)
        storage.transactionSync(() => {
          q('DELETE FROM folder_moves WHERE id=?', ack);
          q('UPDATE deliveries SET delivered=? WHERE id=? AND delivered IS NULL', Date.now(), ack);
          q('DELETE FROM programs WHERE id=?', ack);
          q(
            'DELETE FROM deliveries WHERE id IN (SELECT id FROM deliveries WHERE delivered IS NOT NULL ORDER BY delivered DESC LIMIT -1 OFFSET 100)',
          );
        });
      // Older receivers only understand file deliveries.
      if (req.headers.get('X-Folder-Moves') === '1') {
        const [move] = q('SELECT * FROM folder_moves ORDER BY rowid LIMIT 1');
        if (move) return reply({id:move.id,original:move.original,folder:move.destination});
      }
      const [job] = q(
        'SELECT id,folder,name FROM deliveries WHERE delivered IS NULL ORDER BY rowid LIMIT 1',
      );
      if (!job) return reply({});
      const chunks = q('SELECT bytes FROM programs WHERE id=? ORDER BY part', job.id);
      return reply({
        ...job,
        chunks: chunks.map(({ bytes }) => {
          const data = new Uint8Array(bytes);
          let binary = '';
          for (let i = 0; i < data.length; i += 8192)
            binary += String.fromCharCode(...data.subarray(i, i + 8192));
          return btoa(binary);
        }),
      });
    }
    if (!actor) return denied();
    if (path === '/api/cnc/status' && req.method === 'GET') {
      const [device] = q('SELECT * FROM receiver');
      return reply({
        staff,
        paired: !!device.secret,
        online: Date.now() - device.seen < 45000,
        jobs: q('SELECT * FROM deliveries ORDER BY rowid DESC LIMIT 125'),
      });
    }
    if (!post) return denied();
    if (path === '/api/cnc/pair' && staff) {
      const code = crypto.randomUUID();
      q('UPDATE receiver SET code=?, expires=?', await digest(code), Date.now() + 300000);
      return reply({ code });
    }
    if (path === '/api/cnc/revoke' && staff) {
      q('UPDATE receiver SET code=NULL,secret=NULL,seen=0');
      return reply({});
    }
    if (path === '/api/cnc/send') {
      const bytes = new Uint8Array(await req.arrayBuffer());
      if (!bytes.length || bytes.length > 4 * 1024 * 1024)
        return reply({ error: 'Program must be under 4 MiB.' }, 413);
      if (!q('SELECT secret FROM receiver')[0].secret)
        return reply({ error: 'Pair the receiver first.' }, 409);
      const [project] = q(
        'SELECT * FROM projects WHERE id=? AND deleted=0',
        decodeURIComponent(req.headers.get('X-Project')),
      );
      if (!project || project.revision !== Number(req.headers.get('X-Revision')))
        return reply({ error: 'Project changed. Reopen and preview it again.' }, 409);
      if (q('SELECT count(*) AS n FROM deliveries WHERE delivered IS NULL')[0].n >= 25)
        return reply({ error: 'Queue full. Connect the receiver.' }, 409);
      const id = crypto.randomUUID();
      storage.transactionSync(() => {
        q(
          'INSERT INTO deliveries VALUES(?,?,?,?,?,NULL)',
          id,
          actor,
          project.folder,
          project.name + '.nc',
          Date.now(),
        );
        for (let i = 0; i < bytes.length; i += 500000)
          q('INSERT INTO programs VALUES(?,?,?)', id, i, bytes.slice(i, i + 500000).buffer);
      });
      return reply({ id });
    }
    return denied();
  };
}
