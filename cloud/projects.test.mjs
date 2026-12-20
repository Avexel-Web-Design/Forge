import test from 'node:test';
import assert from 'node:assert/strict';
import {testStore} from '../tests/project-store.mjs';

test('shared revisions, file reuse, conflict detection, restore and delete permissions',async () => {
  const store = testStore();
  const send = (suffix,actor='1',method='GET',body,staff='0') => store(new Request('https://forge.frc7790.com/api/projects'+suffix,{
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

test('deleting a folder can also delete its projects, within delete permissions',async () => {
  const store = testStore();
  const send = (suffix,actor='1',method='GET',body,staff='0') => store(new Request('https://forge.frc7790.com/api/projects'+suffix,{
    method,body,headers:{'X-Cam-Account':actor,'X-Cam-Staff':staff}
  }));
  const form = data => {
    const fd = new FormData();
    fd.set('data',JSON.stringify(data));
    fd.set('revision',0);
    return fd;
  };
  const make = async (name,folder,actor) => (await (await send('',actor,'POST',form({name,folder,parts:[]}))).json()).id;
  const list = async () => (await (await send('')).json()).projects;

  // Default folder deletion only unfiles its projects.
  await send('/folders','1','POST',JSON.stringify({name:'Keep'}));
  const kept = await make('Kept','Keep','1');
  assert.deepEqual(await (await send('/folders?name=Keep','1','DELETE')).json(),{ok:true,deletedProjects:0,keptProjects:1});
  assert.equal((await list()).find(p => p.id === kept).folder,'');

  // With deleteProjects, the creator's project is deleted; another member's is only unfiled.
  await send('/folders','1','POST',JSON.stringify({name:'2026'}));
  const mine = await make('Mine','2026','1');
  const theirs = await make('Theirs','2026','2');
  assert.deepEqual(
    await (await send('/folders?name=2026&deleteProjects=1','1','DELETE')).json(),
    {ok:true,deletedProjects:1,keptProjects:1});
  assert.equal((await send('?id='+mine)).status,404);
  assert.equal((await list()).find(p => p.id === theirs).folder,'');

  // Leadership can delete other members' projects with the folder.
  await send('/folders','1','POST',JSON.stringify({name:'2027'}));
  const other = await make('Other','2027','2');
  assert.deepEqual(
    await (await send('/folders?name=2027&deleteProjects=1','1','DELETE',undefined,'1')).json(),
    {ok:true,deletedProjects:1,keptProjects:0});
  assert.equal((await send('?id='+other)).status,404);
});
