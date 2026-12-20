// Shared team projects. Geometry and operations belong to the same revision.
window.teamProjects = async function ({snapshot, restore, preview}) {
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
    select.replaceChildren(new Option('No folder',''), ...folders.map(f => new Option(f,f)));
    select.value = value || '';
  }
  async function publish(key, revision, data, files = [], previousFolder) {
    const form = new FormData();
    form.set('revision',revision);
    if (previousFolder !== undefined) form.set('previousFolder',previousFolder);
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
    let folder = '';
    const search = $('project-search');
    const entry = $('new-entry');
    const picker = $('entry-folder');
    const confirm = $('folder-confirm');
    let destination = '';
    function chooseFolder(value) {
      destination = value;
      picker.replaceChildren('Folder');
      for (const f of catalog.folders) {
        const choice = button(picker, f, () => {
          destination = destination === f ? '' : f;
          for (const item of picker.children) item.setAttribute('aria-pressed',item.textContent === destination);
        });
        choice.setAttribute('aria-pressed',f === value);
      }
    }
    const deleteProjectsOption = $('folder-delete-projects'), deleteProjectsBox = $('delete-folder-projects');
    function syncFolderDelete(inFolder, deletable) {
      const message = $('folder-delete-message');
      const projects = count => count + (count === 1 ? ' project' : ' projects');
      if (deleteProjectsBox.checked)
        message.textContent = 'Delete “'+folder+'”? ' +
          (deletable === inFolder
            ? 'Its ' + projects(deletable) + ' will also be deleted.'
            : projects(deletable) + ' in it will also be deleted; the rest will no longer be in a folder.');
      else
        message.textContent = 'Delete “'+folder+'”? Its projects will no longer be in a folder.';
      $('confirm-folder-delete').textContent = deleteProjectsBox.checked ? 'Delete folder and projects' : 'Delete folder';
    }
    $('delete-folder').onclick = () => {
      if (!folder) return;
      entry.hidden = true;
      const inFolder = catalog.projects.filter(p => p.folder === folder).length;
      const deletable = catalog.projects.filter(p => p.folder === folder && p.canDelete).length;
      deleteProjectsBox.checked = false;
      deleteProjectsBox.disabled = !deletable;
      deleteProjectsOption.hidden = !inFolder;
      $('folder-delete-projects-label').textContent = !deletable
        ? 'These projects can only be deleted by their creators or team leadership.'
        : deletable === inFolder
          ? 'Also delete ' + deletable + (deletable === 1 ? ' project' : ' projects') + ' in this folder'
          : 'Also delete ' + deletable + ' of ' + inFolder + ' projects in this folder (the rest will no longer be in a folder)';
      deleteProjectsBox.onchange = () => syncFolderDelete(inFolder, deletable);
      syncFolderDelete(inFolder, deletable);
      confirm.hidden = false;
      $('cancel-folder-delete').focus();
    };
    $('cancel-folder-delete').onclick = () => {
      confirm.hidden = true;
      $('delete-folder').focus();
    };
    $('confirm-folder-delete').onclick = async () => {
      if (!folder || confirm.hidden) return;
      const name = folder;
      const withProjects = deleteProjectsBox.checked && !deleteProjectsBox.disabled;
      confirm.hidden = true;
      try {
        await api('/api/projects/folders?name='+encodeURIComponent(name)+(withProjects ? '&deleteProjects=1' : ''),{method:'DELETE'});
        catalog = await api(endpoint());
        if (folder === name) folder = '';
        chooseFolder(destination === name ? '' : destination);
        render();
      } catch (error) { report(error.message); }
    };
    function create(kind) {
      confirm.hidden = true;
      entry.hidden = false;
      entry.querySelector('.primary').textContent = kind === 'Rename' ? 'Rename' : 'Create';
      entry.dataset.original = folder;
      entry.dataset.kind = kind;
      $('entry-folder').hidden = kind !== 'Project' || !catalog.folders.length;
      chooseFolder(folder || '');
      $('entry-name').value = kind === 'Rename' ? folder : '';
      $('entry-name').placeholder = kind + ' name';
      $('entry-name').select();
    }
    $('add-project').onclick = () => create('Project');
    $('rename-folder').onclick = () => create('Rename');
    $('add-folder').onclick = () => create('Folder');
    $('cancel-entry').onclick = () => { entry.hidden = true; };
    entry.onsubmit = async event => {
      event.preventDefault();
      const name = $('entry-name').value.trim();
      if (!name) return report('Enter a name.');
      const submit = entry.querySelector('.primary');
      submit.disabled = true;
      try {
        if (entry.dataset.kind !== 'Project') {
          const rename = entry.dataset.kind === 'Rename';
          await api('/api/projects/folders',{method:rename ? 'PATCH' : 'POST',
            body:JSON.stringify({name,original:entry.dataset.original})});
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
      confirm.hidden = true;
      if (entry.dataset.kind === 'Rename') entry.hidden = true;
      $('rename-folder').hidden = !folder;
      $('delete-folder').hidden = !folder;
      $('folders').closest('.folder-row').hidden = !catalog.folders.length;
      const list = $('projects'), folders = $('folders');
      list.replaceChildren();
      folders.replaceChildren();
      const term = search.value.toLowerCase().trim();
      for (const f of catalog.folders) {
        const el = button(folders, f, () => {
          folder = folder === f ? '' : f;
          render();
        });
        el.setAttribute('aria-pressed',f === folder);
      }
      for (const p of catalog.projects) {
        if (folder && p.folder !== folder) continue;
        if (!(p.name + ' ' + p.folder).toLowerCase().includes(term)) continue;
        const row = document.createElement('article');
        const header = document.createElement('div');
        header.className = 'project-line';
        const link = document.createElement('a');
        link.href = url(p.id);
        link.textContent = p.name;
        const info = document.createElement('small');
        info.textContent = [p.folder, 'v' + p.revision, date(p.updated)].filter(Boolean).join(' · ');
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
    search.oninput = () => { folder = ''; render(); };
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
      const result = await publish(copy ? null : id, revision, data, uploads, JSON.parse(saved).folder);
      if (copy) { location.assign(url(result.id)); return true; }
      for (const [hash,file] of uploads) files.set(hash,file);
      if (result.folder !== data.folder && folder.value === data.folder) {
        if (result.folder && !Array.from(folder.options).some(o => o.value === result.folder))
          folder.add(new Option(result.folder,result.folder));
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
    if (preview) setupReceiver();
    function setupReceiver() {
      const send = $('cnc-send'), panel = $('cnc'), message = $('cnc-message');
      let busy = false, paired = false, tracking, polling = false;
      const post = (action, body) => api('/api/cnc/'+action, {
        method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)
      });
      function sync() {
        send.hidden = $('final-action').hidden;
        send.disabled = busy || !paired || $('btn-do').disabled || !preview()?.filename;
        if (!send.hidden && !document.hidden) refresh();
      }
      async function refresh() {
        if (polling) return;
        polling = true;
        try {
          const status = await api('/api/cnc/status');
          paired = status.paired;
          panel.hidden = false;
          $('cnc-state').textContent = !paired ? 'Not paired' : status.online ? 'Online' : 'Offline · sends will queue';
          $('cnc-admin').hidden = !status.staff;
          $('cnc-history').replaceChildren(...status.jobs.map(job => {
            const item = document.createElement('li');
            const label = (job.folder ? job.folder+' / ' : '')+job.name.slice(0,-3)+'-'+job.id.slice(0,8)+'.nc';
            const state = job.delivered ? 'Delivered' : 'Queued';
            item.textContent = state+' · '+label+' · '+date(job.delivered || job.created);
            if (job.id === tracking) message.textContent = state+' · AltMill · '+label;
            return item;
          }));
          if (!status.jobs.length) $('cnc-history').textContent = 'No deliveries yet.';
        } catch {
          paired = false;
          panel.hidden = false;
          $('cnc-state').textContent = 'Connection unavailable';
        } finally {
          send.disabled = busy || !paired || $('btn-do').disabled || !preview()?.filename;
          polling = false;
        }
      }
      for (const action of ['pair','revoke']) $('cnc-'+action).onclick = async () => {
        if (paired && !confirm(action==='pair' ? 'Pairing a new receiver will replace the current one and transfer pending jobs.' : 'Disconnect the receiver? Pending jobs will remain queued.')) return;
        try {
          const result = await post(action);
          $('cnc-code').textContent = result.code ? result.code : 'Receiver disconnected.';
          await refresh();
        } catch (error) { $('cnc-code').textContent = error.message; }
      };
      send.onclick = async () => {
        const response = preview();
        if (send.disabled || !response?.filename) return;
        busy = send.disabled = true;
        tracking = null;
        message.textContent = 'Sending to AltMill…';
        try {
          if (!await flush() || capture() !== saved || preview() !== response)
            throw new Error('Save the project and regenerate the preview first.');
          tracking = (await post('send',{id,revision,token:response.filename})).id;
          message.textContent = 'Queued for AltMill';
        } catch (error) { message.textContent = error.message; }
        finally { busy = false; sync(); }
      };
      const observer = new MutationObserver(sync);
      for (const target of ['final-action','btn-do'])
        observer.observe($(target),{attributes:true,attributeFilter:['hidden','disabled']});
      setInterval(sync,5000);
      sync();
    }
    $('save-copy').onclick = () => flush(true);
    $('open-latest').onclick = () => location.reload();
  }
};

if (document.body.dataset.source === 'library') {
  window.teamProjects({snapshot: () => ({parts:[]})});
}
