import test from 'node:test';
import assert from 'node:assert/strict';
import { testStore } from '../tests/project-store.mjs';
import { enqueue } from './cnc.mjs';

test('AltMill pairing, checked download, folder snapshot, retries, acknowledgement and revocation', async () => {
  const store = testStore();
  const base = 'https://forge.frc7790.com/api/';
  const member = { 'X-Cam-Account': '2' };
  const staff = { ...member, 'X-Cam-Staff': '1' };
  const post = (path, headers = staff, body) =>
    store(new Request(base + path, { method: 'POST', headers, body }));
  const status = async () => (await store(new Request(base + 'cnc/status', { headers: member }))).json();
  const device = (key, ack = '') =>
    post('cnc/device', { Authorization: 'Bearer ' + key, 'X-Delivered': ack });
  assert.equal((await post('cnc/pair', member)).status, 403);
  const { code } = await (await post('cnc/pair')).json();
  const { secret } = await (await device(code)).json();
  assert.equal((await device(code)).status, 403);
  assert.equal((await status()).online, true);
  await post('projects/folders', staff, JSON.stringify({ name: 'Arm' }));
  const fd = new FormData();
  fd.set('data', JSON.stringify({ name: 'Plate', folder: 'Arm', parts: [] }));
  fd.set('revision', '0');
  const { id, revision } = await (await post('projects', staff, fd)).json();
  const bytes = Buffer.alloc(700001, 55);
  const send = (rev, ok = true) =>
    enqueue(
      new Request(base + 'cnc/send', {
        method: 'POST',
        headers: member,
        body: JSON.stringify({ id, revision: rev, token: 'a'.repeat(43), folder: 'wrong' }),
      }),
      (req) => {
        assert.equal(req.headers.get('X-Cam-Transfer'), '1');
        return new Response(bytes, {
          status: ok ? 200 : 409,
          headers: { 'Content-Disposition': 'attachment; filename=part.nc' },
        });
      },
      store,
    );
  assert.equal((await send(revision, false)).status, 409);
  assert.equal((await send(revision + 1)).status, 409);
  const queued = await (await send(revision)).json();
  const job = await (await device(secret)).json();
  assert.equal(job.folder, 'Arm');
  assert.equal(job.name, 'Plate.nc');
  assert.deepEqual(Buffer.concat(job.chunks.map((c) => Buffer.from(c, 'base64'))), bytes);
  assert.equal((await (await device(secret)).json()).id, queued.id);
  assert.deepEqual(await (await device(secret, queued.id)).json(), {});
  assert.ok((await status()).jobs[0].delivered);
  await send(revision);
  const rename = (original,name) => store(new Request(base+'projects/folders',{
    method:'PATCH',headers:member,body:JSON.stringify({original,name})
  }));
  await post('projects/folders',staff,JSON.stringify({name:'Other'}));
  assert.equal((await rename('Arm','other')).status,409);
  assert.equal((await rename('Arm','Links')).status,200);
  assert.equal((await rename('Arm','Stale')).status,409);
  assert.equal((await (await device(secret)).json()).folder,'Links');
  const poll = ack => post('cnc/device',{Authorization:'Bearer '+secret,'X-Folder-Moves':'1','X-Delivered':ack});
  const move = await (await poll('')).json();
  assert.equal(move.original,'Arm');
  assert.equal(move.folder,'Links');
  assert.equal((await (await poll('')).json()).id,move.id);
  assert.equal((await (await poll(move.id)).json()).name,'Plate.nc');
  await post('cnc/revoke');
  assert.equal((await device(secret)).status, 403);
});
