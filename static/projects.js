// Shared team projects. Geometry and operations belong to the same revision.
window.teamProjects = async function ({snapshot, restore}) {
  const $ = id => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  let id = params.get('project');
  const url = key => '/?project=' + encodeURIComponent(key);
  const endpoint = key => '/api/projects' + (key ? '?id=' + encodeURIComponent(key) : '');
  const report = message => { $('library-status').textContent = message; };
  const date = ms => new Date(ms).toLocaleString([], {dateStyle:'medium', timeStyle:'short'});
  async function api(path, options) {
    const response = await fetch(path, options);
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) throw Object.assign(new Error(data?.error || 'Could not reach team storage.'), {status:response.status});
    return data;
  }
  function button(parent, label, action) {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'btn small';
    el.textContent = label;
    el.onclick = async () => {
      if (el.dataset.busy) return;
      el.dataset.busy = '1';
      try { await action(el); } catch (error) { report(error.message); }
      finally { delete el.dataset.busy; }
    };
    parent.append(el);
    return el;
  }
  function options(select, folders, value) {
    select.replaceChildren(new Option('Unfiled',''), ...folders.map(f => new Option(f,f)));
    select.value = value || '';
  }
  async function publish(key, revision, data, files = []) {
    const form = new FormData();
    form.set('revision',revision);
    form.set('data',JSON.stringify(data));
    for (const [hash,file] of files) form.set(hash,new Blob([await file.arrayBuffer()]),'part.dxf');
    return api(endpoint(key), {method:'POST', body:form});
  }
  const library = $('library');
  const wizard = $('wizard');
  if (wizard) wizard.hidden = true;
  library.hidden = false;
  report(id ? 'Opening project…' : 'Loading projects…');
  let catalog;
  try {
    catalog = await api(endpoint());
    report('');
    if (id) await openEditor();
    else browse();
  } catch (error) {
    report(error.message);
    button($('projects'), 'Reload library', () => location.assign('/'));
    if (!id && ['localhost','127.0.0.1'].includes(location.hostname)) {
      button($('projects'), 'Open local editor without saving', () => {
        location.assign('/?local=1');
      });
    }
  }

  function browse() {
    let folder = null;
    const search = $('project-search');
    const entry = $('new-entry');
    const picker = $('entry-folder');
    const menu = $('folder-menu');
    let destination = '';
    function chooseFolder(value) {
      destination = value;
      picker.replaceChildren('Folder');
      for (const f of ['',...catalog.folders]) {
        const choice = button(picker, f || 'Unfiled', () => {
          destination = f;
          for (const item of picker.children) item.setAttribute('aria-pressed',item === choice);
        });
        choice.setAttribute('aria-pressed',f === value);
        if (f) markFolder(choice,f);
      }
    }
    function closeMenu() { menu.hidden = true; }
    function markFolder(el,name) {
      el.dataset.folder = name;
      el.setAttribute('aria-haspopup','menu');
    }
    // Some browsers dispatch contextmenu on press, others on release.
    // Cancel the native event even if the new menu is under the pointer.
    document.addEventListener('pointerdown',event => {
      const target = event.target.closest('[data-folder]');
      if (event.button === 2 && target) {
        event.preventDefault();
        folderMenu(event,target);
      } else if (!menu.contains(event.target)) closeMenu();
    },true);
    document.addEventListener('contextmenu',event => {
      const target = event.target.closest('[data-folder]');
      if (!target && !menu.contains(event.target)) return;
      event.preventDefault();
      if (target && (menu.hidden || menu.dataset.folderName !== target.dataset.folder))
        folderMenu(event,target);
    },true);
    document.addEventListener('keydown',e => { if (e.key === 'Escape') closeMenu(); });
    window.addEventListener('scroll',closeMenu);
    menu.addEventListener('focusout',closeMenu);
    function folderMenu(event, target) {
      const name = target.dataset.folder;
      menu.dataset.folderName = name;
      menu.replaceChildren();
      const remove = button(menu,'Delete', async () => {
        closeMenu();
        await api('/api/projects/folders?name='+encodeURIComponent(name),{method:'DELETE'});
        catalog = await api(endpoint());
        if (folder === name) folder = '';
        chooseFolder(destination === name ? '' : destination);
        render();
      });
      remove.setAttribute('role','menuitem');
      menu.hidden = false;
      const rect = target.getBoundingClientRect();
      menu.style.left = Math.min(event.clientX || rect.left, innerWidth-menu.offsetWidth-8)+'px';
      menu.style.top = Math.min(event.clientY || rect.bottom, innerHeight-menu.offsetHeight-8)+'px';
      remove.focus({preventScroll:true});
    }
    function create(kind) {
      entry.hidden = false;
      entry.dataset.kind = kind;
      $('entry-folder').hidden = kind === 'Folder';
      chooseFolder(folder || '');
      $('entry-name').value = '';
      $('entry-name').placeholder = kind + ' name';
      $('entry-name').focus();
    }
    $('add-project').onclick = () => create('Project');
    $('add-folder').onclick = () => create('Folder');
    $('cancel-entry').onclick = () => { entry.hidden = true; };
    entry.onsubmit = async event => {
      event.preventDefault();
      const name = $('entry-name').value.trim();
      if (!name) return report('Enter a name.');
      const submit = entry.querySelector('.primary');
      submit.disabled = true;
      try {
        if (entry.dataset.kind === 'Folder') {
          await api('/api/projects/folders',{method:'POST',body:JSON.stringify({name})});
          catalog = await api(endpoint());
          folder = catalog.folders.find(f => f.toLowerCase() === name.toLowerCase());
          search.value = '';
          entry.hidden = true;
          render();
        } else {
          const project = await publish(null,0,{...snapshot(),name,folder:destination});
          location.assign(url(project.id));
        }
      } catch (error) { report(error.message); }
      finally { submit.disabled = false; }
    };
    function render() {
      const list = $('projects'), folders = $('folders');
      list.replaceChildren();
      folders.replaceChildren();
      const term = search.value.toLowerCase().trim();
      for (const f of [null,'',...catalog.folders]) {
        const el = button(folders, f === null ? 'All projects' : f || 'Unfiled', () => {
          folder = f;
          render();
        });
        el.setAttribute('aria-pressed',f === folder);
        if (f) markFolder(el,f);
      }
      for (const p of catalog.projects) {
        if (folder !== null && p.folder !== folder) continue;
        if (!(p.name + ' ' + p.folder).toLowerCase().includes(term)) continue;
        const row = document.createElement('article');
        const header = document.createElement('div');
        header.className = 'project-line';
        const link = document.createElement('a');
        link.href = url(p.id);
        link.textContent = p.name;
        const info = document.createElement('small');
        info.textContent = [p.folder || 'Unfiled', 'v' + p.revision, date(p.updated)].join(' · ');
        const detail = document.createElement('div');
        header.append(link,info);
        button(header,'History',async el => {
          if (detail.childElementCount) { detail.replaceChildren(); return; }
          const versions = await api(endpoint(p.id)+'&history');
          for (const v of versions) {
            const line = document.createElement('div');
            line.className = 'version project-line';
            line.textContent = 'v' + v.revision + ' · ' + date(v.updated) + ' · Member ' + v.author;
            if (v.revision === p.revision) line.append(' · Current');
            else button(line,'Restore',async btn => {
              if (btn.textContent === 'Restore') { btn.textContent = 'Confirm restore'; return; }
              const old = await api(endpoint(p.id)+'&version='+v.revision);
              await publish(p.id,p.revision,old.data);
              location.assign(url(p.id));
            });
            detail.append(line);
          }
        });
        if (p.canDelete) button(header,'Delete',async el => {
          if (el.textContent === 'Delete') { el.textContent = 'Confirm delete'; el.onblur = () => { el.textContent = 'Delete'; }; return; }
          await api(endpoint(p.id)+'&revision='+p.revision,{method:'DELETE'});
          catalog = await api(endpoint());
          render();
        });
        row.append(header,detail);
        list.append(row);
      }
      report(list.childElementCount ? '' : term ? 'No matching projects.' : 'No projects here yet.');
    }
    search.oninput = () => { folder = null; render(); };
    render();
  }

  async function openEditor() {
    const {project,data} = await api(endpoint(id));
    const files = new Map(), hashes = new WeakMap();
    for (const part of data.parts) {
      if (!files.has(part.hash)) {
        const response = await fetch(endpoint(id)+'&file='+part.hash);
        if (!response.ok) throw new Error('Could not load a project DXF.');
        files.set(part.hash,await response.blob());
      }
      part.file = new File([files.get(part.hash)],part.name+'.dxf');
      hashes.set(part.file,part.hash);
    }
    restore(data);
    const name = $('project-name'), folder = $('project-folder'), status = $('save-state');
    name.value = data.name;
    options(folder,catalog.folders,data.folder);
    let revision = project.revision, conflict = false, saving, timer;
    const mark = text => { status.textContent = text; };
    const capture = () => {
      const data = snapshot();
      const parts = data.parts.map(({file,...part}) => part);
      return JSON.stringify({...data,parts,name:name.value.trim(),folder:folder.value});
    };
    let saved = capture();
    mark('Saved · v'+revision);
    library.hidden = true;
    wizard.hidden = false;
    $('project-tools').hidden = false;
    async function write(copy) {
      const current = capture();
      if (!copy && current === saved) {
        mark('Saved · v'+revision);
        return true;
      }
      const data = JSON.parse(current);
      if (!data.name) { mark('Enter a project name'); return false; }
      mark('Saving…');
      const uploads = new Map();
      const parts = snapshot().parts;
      for (const part of data.parts) {
        const file = parts.find(p => p.id === part.id).file;
        if (!hashes.has(file)) {
          const digest = await crypto.subtle.digest('SHA-256',await file.arrayBuffer());
          hashes.set(file,Array.from(new Uint8Array(digest), b=>b.toString(16).padStart(2,'0')).join(''));
        }
        part.hash = hashes.get(file);
        if (!files.has(part.hash)) uploads.set(part.hash,file);
      }
      if (copy) data.name = data.name.slice(0,93)+' (copy)';
      const result = await publish(copy ? null : id, revision, data, uploads);
      if (copy) { location.assign(url(result.id)); return true; }
      for (const [hash,file] of uploads) files.set(hash,file);
      if (result.folder !== data.folder && folder.value === data.folder) {
        folder.value = result.folder;
        saved = JSON.stringify({...JSON.parse(current),folder:result.folder});
      } else saved = current;
      revision = result.revision;
      mark('Saved · v'+revision);
      return true;
    }
    async function flush(copy=false) {
      clearTimeout(timer);
      if (saving) await saving;
      if (conflict && !copy) return false;
      if (!saving) saving = write(copy).catch(error => {
        conflict = error.status === 409;
        mark(conflict ? 'Newer version available' : 'Unsaved · '+error.message);
        $('save-copy').hidden = $('open-latest').hidden = !conflict;
        return false;
      }).finally(() => { saving = null; });
      return saving;
    }
    function changed(event) {
      if (event.target.closest?.('#all-projects,#open-latest,#save-copy')) return;
      if (conflict || !wizard.isConnected) return;
      clearTimeout(timer);
      timer = setTimeout(() => flush(),650);
    }
    for (const type of ['input','change','click','pointerup','keyup','projectchange'])
      document.addEventListener(type,changed,true);
    document.addEventListener('visibilitychange',() => { if (document.hidden) flush(); });
    $('all-projects').onclick = async () => {
      if (await flush() && capture() === saved) location.assign('/');
    };
    $('save-copy').onclick = () => flush(true);
    $('open-latest').onclick = () => location.reload();
  }
};

if (document.body.dataset.source === 'library') {
  window.teamProjects({snapshot: () => ({parts:[]})});
}
