import test from 'node:test';
import assert from 'node:assert/strict';
import {testStore} from '../tests/project-store.mjs';

test('shared revisions, file reuse, conflict detection, restore and delete permissions',async () => {
  const store = testStore();
  const send = (suffix,actor='1',method='GET',body,staff='0') => store(new Request('https://cam.frc7790.com/api/projects'+suffix,{
    method,body,headers:{'X-Cam-Account':actor,'X-Cam-Staff':staff}
  }));
  const bytes = new Uint8Array(600001).fill(122);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)).toHex();
  const first = {name:'Arm',folder:'2026',parts:[{hash}]};
  const form = (data,revision) => {
    const fd = new FormData();
    fd.set('data',JSON.stringify(data));
    fd.set('revision',revision);
    return fd;
  };
  await send('/folders','1','POST',JSON.stringify({name:'2026'}));
  const create = form(first,0);
  create.set(hash,new Blob([bytes]));
  const {id} = await (await send('','1','POST',create)).json();
  const key = '?id='+id;
  assert.equal((await (await send('','2')).json()).projects[0].canDelete,false);
  assert.equal((await send(key,'2','POST',form({...first,name:'Drive'},1))).status,200);
  assert.equal((await send(key,'1','POST',form(first,1))).status,409);
  assert.equal((await send(key+'&revision=2','2','DELETE')).status,403);
  const old = await (await send(key+'&version=1')).json();
  assert.deepEqual(old.data,first);
  assert.equal((await send(key,'2','POST',form(old.data,2))).status,200);
  assert.equal((await (await send(key+'&history')).json()).length,3);
  assert.deepEqual(new Uint8Array(await (await send(key+'&file='+hash)).arrayBuffer()),bytes);
  assert.equal((await send(key+'&revision=3','2','DELETE',undefined,'1')).status,200);
  assert.equal((await send(key)).status,404);
  const copy = await (await send('','1','POST',form(first,0))).json();
  assert.equal((await send('?id='+copy.id+'&revision=1','1','DELETE')).status,200);
});
