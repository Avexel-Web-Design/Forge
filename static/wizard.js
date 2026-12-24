/* PenguinCAM multi-part wizard.
 * One codebase for the standalone (/, source=upload) and embedded
 * (/onshape-panel, source=onshape) contexts; the part source is the only
 * difference and is selected via window.PenguinCAM.source.
 */
(function () {
  'use strict';

  var CFG = window.PenguinCAM || { source: 'upload', bed: { width: 24, height: 24 }, defaultTool: 0.157, defaultToolText: '4mm', machines: {} };
  var DEBUG = /(?:^|[?&])debug=1(?:&|$)/.test(location.search);

  var ALL_STEPS = ['setup', 'layout', 'toolpaths', 'preview'];
  // Every mode uses the Layout step. In 2D it nests parts on a sheet; in tubing it's
  // used only to orient the face(s) to the tube-jig axis (see the tube handling in the
  // rotate + validate paths below). 2.5D is a single part positioned at the origin.
  function steps() {
    return ALL_STEPS;
  }

  var state = {
    source: CFG.source,
    step: 'setup',
    mode: '2d',
    machine_id: null,
    material: 'plywood',
    tool_diameter: parseFloat(CFG.defaultTool) || 0.157,
    tool_diameter_text: CFG.defaultToolText || '4mm',  // user's raw input, shown verbatim (e.g. "4mm")
    thickness: 0.25,
    thicknessUnit: 'in',
    tab_spacing: 6.0,
    // Tubing-only settings.
    tubeHeight: 1.0,
    tubeHeight_text: '1"',
    squareEnd: false,
    cutToLength: false,
    origin: {x: 0, y: 0},
    originAnchor: null,
    stock: {custom: false, width: null, height: null},
    machine: { width: CFG.bed.width || 24, height: CFG.bed.height || 24, name: CFG.machineName || 'Machine' },
    parts: [],            // {id,name,width,height,outline,holes,inner,file,cx,cy,rotation,flipped}
    selectedIds: [],
    saveAction: 'download',   // 'download' | 'drive' (final-step action)
    lastResponse: null,
  };
  var partSeq = 0;
  var debugEvents = [];
  var viewer = null;

  /* ----------------------------------------------------------------- utils */
  function $(sel, root) { return (root || document).querySelector(sel); }
  function $all(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
  function cssVar(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); }

  // Parse an Onshape-style length: a number with an optional unit; no unit means inches
  // (this app is inch-native). Returns the value in inches, or null if unparseable.
  // Inspired by frcdesign/FRCDesignApp's input-parser (github.com/frcdesign/FRCDesignApp).
  var LENGTH_TO_INCH = {
    '': 1, 'in': 1, 'inch': 1, 'inches': 1, '"': 1,
    'mm': 1 / 25.4, 'millimeter': 1 / 25.4, 'millimeters': 1 / 25.4,
    'cm': 1 / 2.54, 'centimeter': 1 / 2.54, 'centimeters': 1 / 2.54,
    'm': 1 / 0.0254, 'meter': 1 / 0.0254, 'meters': 1 / 0.0254,
    'ft': 12, 'foot': 12, 'feet': 12, "'": 12,
    'yd': 36, 'yard': 36, 'yards': 36,
  };
  function parseLength(text, defaultUnit, signed = false) {
    if (text == null) return null;
    var s = String(text).trim().toLowerCase();
    var value, rest;
    var frac = s.match(/^([+-]?\d+)\s*\/\s*(\d+)\s*(.*)$/);   // fractions (e.g. 1/8", common for SAE tools)
    if (frac) {
      var den = parseFloat(frac[2]);
      if (!den) return null;
      value = parseFloat(frac[1]) / den; rest = frac[3];
    } else {
      var dec = s.match(/^([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*(.*)$/);
      if (!dec) return null;
      value = parseFloat(dec[1]); rest = dec[2];
    }
    var factor = LENGTH_TO_INCH[rest.trim() || defaultUnit || ''];
    if (!isFinite(value) || factor == null) return null;
    var inches = value * factor;
    return Number.isFinite(inches) && (signed || inches > 0) ? inches : null;
  }

  // Wire a text input as an Onshape-style length field. Parses units live; on commit a
  // bare number/fraction gets the implied inch mark (never converts between unit systems,
  // so "4mm" stays "4mm"); invalid input is flagged and reverted on blur. onValid(inches,
  // text) is called with each accepted value; getText() returns the last valid text (for
  // revert). Used for tube height.
  function bindLengthField(input, getText, onValid) {
    if (!input) return;
    function commit(raw) {
      raw = raw.trim();
      if (/^[+-]?[0-9.\/\s]+$/.test(raw)) raw += '"';   // bare number/fraction -> implied inch mark
      onValid(parseLength(raw), raw);
      input.value = raw;
    }
    if (parseLength(input.value)) commit(input.value);   // adopt the rendered default/config value
    input.addEventListener('input', function () {
      var inches = parseLength(this.value);
      if (inches) { onValid(inches, this.value.trim()); this.classList.remove('invalid'); }
      else { this.classList.add('invalid'); }            // keep last valid value; flag bad text
    });
    input.addEventListener('change', function () {
      this.classList.remove('invalid');
      if (parseLength(this.value)) commit(this.value);
      else { this.value = getText(); }                   // revert unparseable input on blur
    });
  }

  // Apply light/dark theme (tied to Onshape's theme). The server sets it on <html> at
  // render; this handles live changes if Onshape posts a theme update while open.
  function applyTheme(theme) {
    if (theme !== 'light' && theme !== 'dark') return;
    document.documentElement.setAttribute('data-theme', theme);
    if (viewer && viewer.setTheme) viewer.setTheme(theme);
    if (state.step === 'layout') drawLayout();
    dbg('theme', theme);
  }

  function dbg(label, data) {
    debugEvents.unshift({ t: new Date().toISOString().slice(11, 19), label: label, data: data });
    debugEvents = debugEvents.slice(0, 12);
    renderDebug();
  }

  function renderDebug() {
    if (!DEBUG) return;
    var el = $('#debug-content');
    if (!el) return;
    var snapshot = {
      source: state.source, step: state.step, mode: state.mode,
      tool: state.tool_diameter, machine: state.machine,
      parts: state.parts.map(function (p) {
        return { name: p.name, w: p.width, h: p.height, cx: p.cx, cy: p.cy, rot: p.rotation };
      }),
    };
    el.textContent = JSON.stringify(snapshot, null, 1) + '\n--- events ---\n' +
      debugEvents.map(function (e) { return e.t + ' ' + e.label + ' ' + (e.data != null ? JSON.stringify(e.data) : ''); }).join('\n');
  }

  function timestamp() {
    var d = new Date();
    function p(n) { return String(n).padStart(2, '0'); }
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
      p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }

  /* -------------------------------------------------------------- geometry */
  function rotatePoint(x, y, deg) {
    // Match the server: transform_coordinates rotates clockwise (angle_rad = -radians).
    var a = -deg * Math.PI / 180;
    return [x * Math.cos(a) - y * Math.sin(a), x * Math.sin(a) + y * Math.cos(a)];
  }

  // Returns the part's placed footprint: outline points normalized so the rotated
  // bounding-box minimum is (0,0), plus that footprint's width/height. Mirrors the
  // server pinning the rotated bbox-min to placement_offset.
  function placedShape(part) {
    var fx = part.flipped ? -1 : 1;   // horizontal flip (mirror across X) before rotating
    var pts = part.outline.map(function (pt) { return rotatePoint(fx * pt[0], pt[1], part.rotation); });
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    pts.forEach(function (pt) {
      if (pt[0] < minX) minX = pt[0]; if (pt[0] > maxX) maxX = pt[0];
      if (pt[1] < minY) minY = pt[1]; if (pt[1] > maxY) maxY = pt[1];
    });
    var norm = pts.map(function (pt) { return [pt[0] - minX, pt[1] - minY]; });
    var holes = (part.holes || []).map(function (h) {
      var c = rotatePoint(fx * h.cx, h.cy, part.rotation);
      return { cx: c[0] - minX, cy: c[1] - minY, r: h.r };
    });
    // Internal feature rings (2.5D pockets/steps) ride the same flip+rotate+normalize.
    var inner = (part.inner || []).map(function (ring) {
      return ring.map(function (pt) {
        var c = rotatePoint(fx * pt[0], pt[1], part.rotation);
        return [c[0] - minX, c[1] - minY];
      });
    });
    return { pts: norm, holes: holes, inner: inner, w: maxX - minX, h: maxY - minY };
  }

  // Parts are stored by their center (cx, cy) so rotation happens in place. The
  // placement is the derived axis-aligned footprint whose bbox-min the server pins to
  // place_x/place_y.
  function placement(part) {
    var s = placedShape(part);
    return { x: part.cx - s.w / 2, y: part.cy - s.h / 2, w: s.w, h: s.h, shape: s };
  }

  function footprint(part) {
    var p = placement(part);
    return { minX: p.x, minY: p.y, maxX: p.x + p.w, maxY: p.y + p.h, shape: p.shape };
  }

  // The placed perimeter polygon in sheet coordinates (mirror of placed_polygon()).
  function placedPolygon(part) {
    var p = placement(part);
    return p.shape.pts.map(function (pt) { return [p.x + pt[0], p.y + pt[1]]; });
  }

  function segPointDist(px, py, ax, ay, bx, by) {
    var dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
    if (len2 === 0) return Math.hypot(px - ax, py - ay);
    var t = ((px - ax) * dx + (py - ay) * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
  }
  function segsIntersect(a, b, c, d) {
    function ccw(p, q, r) { return (r[1] - p[1]) * (q[0] - p[0]) > (q[1] - p[1]) * (r[0] - p[0]); }
    return ccw(a, c, d) !== ccw(b, c, d) && ccw(a, b, c) !== ccw(a, b, d);
  }
  function pointInPoly(pt, poly) {
    var x = pt[0], y = pt[1], inside = false;
    for (var i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      var xi = poly[i][0], yi = poly[i][1], xj = poly[j][0], yj = poly[j][1];
      if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi)) inside = !inside;
    }
    return inside;
  }
  // Minimum distance between two polygon outlines (0 if they intersect or one
  // contains the other). Used for the kerf-gap proximity test.
  function polyMinDist(A, B) {
    if (pointInPoly(A[0], B) || pointInPoly(B[0], A)) return 0;
    var min = Infinity;
    for (var i = 0; i < A.length; i++) {
      var a1 = A[i], a2 = A[(i + 1) % A.length];
      for (var j = 0; j < B.length; j++) {
        var b1 = B[j], b2 = B[(j + 1) % B.length];
        if (segsIntersect(a1, a2, b1, b2)) return 0;
        var d = Math.min(
          segPointDist(a1[0], a1[1], b1[0], b1[1], b2[0], b2[1]),
          segPointDist(a2[0], a2[1], b1[0], b1[1], b2[0], b2[1]),
          segPointDist(b1[0], b1[1], a1[0], a1[1], a2[0], a2[1]),
          segPointDist(b2[0], b2[1], a1[0], a1[1], a2[0], a2[1])
        );
        if (d < min) min = d;
      }
    }
    return min;
  }

  // Combined footprint of a set of parts (all parts by default).
  function combinedBBox(parts) {
    parts = parts || state.parts;
    if (!parts.length) return null;
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    parts.forEach(function (p) {
      var f = footprint(p);
      if (f.minX < minX) minX = f.minX; if (f.minY < minY) minY = f.minY;
      if (f.maxX > maxX) maxX = f.maxX; if (f.maxY > maxY) maxY = f.maxY;
    });
    return { minX: minX, minY: minY, maxX: maxX, maxY: maxY, w: maxX - minX, h: maxY - minY };
  }

  // Custom sheets keep a fixed lower-left origin when the parts move.
  function stockBounds() {
    if (!state.stock.custom) return combinedBBox();
    const {width, height} = state.stock;
    return {minX: 0, minY: 0, maxX: width, maxY: height, w: width, h: height};
  }

  function isSelected(id) { return state.selectedIds.indexOf(id) >= 0; }
  function selectedParts() { return state.parts.filter(function (p) { return isSelected(p.id); }); }

  // Validate the layout: the combined bounding box (the stock) must fit the machine,
  // and no two parts may overlap or sit closer than one kerf. Real-geometry overlap so
  // a part nesting into another's concave region isn't a false positive.
  function validateLayout() {
    // Tubing isn't nested on a sheet: the two faces are opposite walls of one tube, so
    // the machine-bounds and part-overlap checks don't apply. The Layout step exists
    // only to orient the tube to the jig axis.
    if (state.mode === 'tubing') return { bad: {}, msgs: [], tooBig: false, bbox: combinedBBox() };
    var msgs = [];
    var bad = {};
    var gap = state.tool_diameter;
    var bbox = combinedBBox();
    var tooBig = false;
    const invalid = $('#layout-tools .invalid');
    if (invalid) msgs.push('Enter a valid value for ' + invalid.id.replace('-', ' ') + '.');
    if (state.stock.custom && (state.stock.width > state.machine.width || state.stock.height > state.machine.height)) {
      tooBig = true;
      msgs.push('Maximum stock size is ' + displayLength(state.machine.width) + ' × ' +
        displayLength(state.machine.height) + ' ' + state.thicknessUnit + '.');
    }
    if (bbox && (bbox.w > state.machine.width + 1e-6 || bbox.h > state.machine.height + 1e-6)) {
      tooBig = true;
      msgs.push('Parts (' + bbox.w.toFixed(2) + '" x ' + bbox.h.toFixed(2) + '") exceed the machine (' +
                state.machine.width + '" x ' + state.machine.height + '").');
    }
    var items = state.parts.map(function (p) { return { id: p.id, name: p.name, box: footprint(p), poly: placedPolygon(p) }; });
    for (var i = 0; i < items.length; i++) {
      for (var j = i + 1; j < items.length; j++) {
        var a = items[i].box, c = items[j].box;
        var clearX = (a.maxX + gap <= c.minX + 1e-6) || (c.maxX + gap <= a.minX + 1e-6);
        var clearY = (a.maxY + gap <= c.minY + 1e-6) || (c.maxY + gap <= a.minY + 1e-6);
        if (clearX || clearY) continue;
        if (polyMinDist(items[i].poly, items[j].poly) < gap - 1e-6) {
          bad[items[i].id] = true; bad[items[j].id] = true;
        }
      }
    }
    // Bound the warning height even when many pairs overlap.
    var conflicts = Object.keys(bad).length;
    if (conflicts) {
      msgs.push(conflicts + ' highlighted parts overlap or are too close.');
    }
    if (state.stock.custom) {
      const outside = items.filter(({box}) => box.minX < -1e-6 || box.minY < -1e-6 ||
        box.maxX > state.stock.width + 1e-6 || box.maxY > state.stock.height + 1e-6);
      for (const item of outside) bad[item.id] = true;
      if (outside.length) msgs.push('Move the highlighted parts inside the stock or increase the stock size.');
    }
    return { bad: bad, msgs: msgs, tooBig: tooBig, bbox: stockBounds() };
  }

  /* ------------------------------------------------------------ step nav */
  var beforeSettings = "setup";
  function pageUrl(name) {
    return (name === 'setup' ? '/' : '/' + name) + location.search;
  }

  var previewRequest;
  function gotoStep(name, fromHistory) {
    if (viewer && name !== 'preview') viewer.pause();
    if (previewRequest) { previewRequest.abort(); previewRequest = null; }
    state.lastResponse = null;
    if (name === 'settings' && state.step !== 'settings') beforeSettings = state.step;
    state.step = name;
    $all('.step').forEach(function (section) {
      section.hidden = section.dataset.step !== name;
    });
    var heading = $('.step:not([hidden]) h2');
    if (state.source === 'upload') {
      if (!fromHistory) history.pushState({ step: name, fromJob: true }, '', pageUrl(name));
      document.title = heading.textContent + ' · Forge';
      $('#wizard').dataset.page = name;
    }
    heading.closest('.step').scrollTop = 0;
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
    var order = steps();
    var settingsOpen = name === 'settings';
    $('#machine-link').setAttribute('aria-current', settingsOpen ? 'page' : 'false');
    if (settingsOpen) {
      loadMachine();
      if (!$('#receiver-settings').hidden) refreshReceiver();
    }
    else $('#cnc-code').textContent = '';
    if (name === 'toolpaths') renderToolpaths();
    var idx = order.indexOf(name);
    $('#btn-back').disabled = idx === 0;
    var nextBtn = $('#btn-next');
    var isPreview = name === 'preview';
    nextBtn.hidden = isPreview || settingsOpen;
    if (!nextBtn.hidden) {
      var next = order[idx + 1];
      nextBtn.textContent = 'Next · ' + next[0].toUpperCase() + next.slice(1);
    }
    $('#final-action').hidden = !isPreview;
    if (name === 'layout') {
      // Tubing shares one orientation across both faces; select them together so the
      // rotation handle drives the whole tube at once, and keep them packed tidily.
      if (state.mode === 'tubing') {
        restackTubeParts();
        state.selectedIds = state.parts.map(function (p) { return p.id; });
      }
      const picker = $('#position-part');
      const summary = new Option('Select part', '');
      summary.disabled = true;
      picker.replaceChildren(summary, ...state.parts.map((p, i) => new Option((i + 1) + ' · ' + p.name, p.id)));
      resetHandleDir();
      refitView();
      originSelected = false;
      candidate = null;
    }
    if (isPreview) {
      state.saveAction = preferredAction();
      $('#btn-do').disabled = true;   // enabled once generation finishes
      setupFinalAction();
      resetPreview();
      generate();                     // auto-generate on entry
    }
    // Keep Onshape in continuous face-selection mode only while on the Setup step.
    if (state.source === 'onshape' && window.PenguinCAM.startFaceSelection) {
      if (name === 'setup') {
        var el = $('#select-status'); if (el) el.textContent = 'Select a face in Onshape…';
        window.PenguinCAM.startFaceSelection();
      } else {
        window.PenguinCAM.stopFaceSelection();
      }
    }
    dbg('step', name);
  }

  function showStepError(step, message) {
    var error = $('#' + step + '-errors');
    error.textContent = message;
    if (message && state.step === step) error.scrollIntoView({ block: 'nearest' });
  }

  function canLeave(name) {
    if (name === 'toolpaths') return validateCuts();
    if (name === 'setup' && state.parts.length === 0) {
      showStepError('setup', state.source === 'upload'
        ? 'Upload at least one DXF before continuing.'
        : 'Select a part face in Onshape before continuing.');
      return false;
    }
    if (name === 'layout') {
      const invalid = $('#layout-tools .invalid');
      if (invalid) {
        if (invalid.id.startsWith('origin')) originSelected = true;
        else if (invalid.id.startsWith('stock')) { originSelected = false; state.selectedIds = []; }
        drawLayout();
        document.getElementById(invalid.closest('fieldset').getAttribute('aria-labelledby')).click();
      const panel = invalid.closest('details');
      if (panel) panel.open = true;
      invalid.focus();
        return false;
      }
      var v = validateLayout();
      if (v.msgs.length) {
        showStepError('layout', v.msgs.join('\n'));
        return false;
      }
    }
    return true;
  }

  // Backward is always allowed. Forward must clear the
  // same gates as pressing Next through each intervening step.
  function navigateTo(name, fromHistory) {
    if (name === 'settings' || (state.step === 'settings' && steps().includes(name))) {
      gotoStep(name, fromHistory);
      return;
    }
    var order = steps();
    var target = order.indexOf(name), cur = order.indexOf(state.step);
    if (target < 0 || target === cur) return;
    if (target > cur) {
      for (var i = cur; i < target; i++) {
        if (!canLeave(order[i])) {
          if (i !== cur) gotoStep(order[i], fromHistory);
          return;
        }
      }
    }
    gotoStep(name, fromHistory);
  }

  /* --------------------------------------------------------------- setup */
  // Keep the job in inches. Only round the displayed value when switching units.
  function renderThickness() {
    var metric = state.thicknessUnit === 'mm';
    var input = $('#f-thickness');
    input.value = String(Number((state.thickness * (metric ? 25.4 : 1)).toFixed(8)));
    input.classList.remove('invalid');
    var button = $('#thickness-unit');
    button.textContent = state.thicknessUnit;
    button.setAttribute('aria-label', metric ? 'Millimeters, switch to inches' : 'Inches, switch to millimeters');
  }

  function bindSetup() {
    var machineSel = $('#f-machine');
    if (machineSel) {
      state.machine_id = machineSel.value;
      machineSel.addEventListener('change', function () { selectMachine(this.value); });
    }

    $all('input[name="mode"]').forEach(function (r) {
      r.addEventListener('change', function () {
        state.mode = this.value;
        applyModeUI();
        dbg('mode', state.mode);
      });
    });

    var thickness = $('#f-thickness');
    thickness.addEventListener('input', function () {
      var inches = parseLength(this.value, state.thicknessUnit);
      this.classList.toggle('invalid', !inches);
      if (inches) state.thickness = inches;
    });
    thickness.addEventListener('blur', renderThickness);
    function toggleUnits() {
      state.thicknessUnit = state.thicknessUnit === 'in' ? 'mm' : 'in';
      renderThickness();
      if (state.step === 'layout') drawLayout();
    }
    $('#thickness-unit').onclick = $('#stock-unit').onclick = toggleUnits;
    renderThickness();
    $('#f-material').addEventListener('change', function (event) {
      if (state.mode !== 'tubing') state.material = event.target.value;
    });
    bindLengthField($('#f-tube-height'),
      function () { return state.tubeHeight_text; },
      function (inches, text) { state.tubeHeight = inches; state.tubeHeight_text = text; });
    $('#f-square-end').addEventListener('change', function () { state.squareEnd = this.checked; });
    $('#f-cut-to-length').addEventListener('change', function () { state.cutToLength = this.checked; });
    applyModeUI();
  }

  // Switch the active machine: pull its bed size, name, tool default, and material list
  // from the per-machine data the server embedded (CFG.machines) so the Layout bounds,
  // tool default, and material choices reflect the SELECTED machine, not the default.
  // Also persists the choice to the session so a reload keeps it.
  function selectMachine(mid) {
    var oldInfo = (CFG.machines || {})[state.machine_id];
    state.machine_id = mid;
    var info = (CFG.machines || {})[mid];
    if (info) {
      state.machine = { width: info.x_max || state.machine.width, height: info.y_max || state.machine.height, name: info.name || mid };
      rebuildMaterialOptions(info.materials);
      if (info.tool_text && oldInfo && state.tool_diameter_text === oldInfo.tool_text) {
        state.tool_diameter_text = info.tool_text;
        state.tool_diameter = info.tool || parseLength(info.tool_text) || state.tool_diameter;
      }
      if (state.step === 'layout') { refitView(); drawLayout(); }
    }
    // Persist to the session (fire-and-forget) so a page/iframe reload keeps this machine.
    fetch('/set-machine', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ machine_id: mid }),
    }).catch(function () {});
    dbg('machine', mid);
  }

  // Rebuild the material choices for the selected machine, keeping the current material
  // if it still exists (else preferring plywood, then the first available).
  function rebuildMaterialOptions(materials) {
    var sel = $('#f-material');
    if (!sel || !materials || !materials.length) return;
    var ids = materials.map(function (m) { return m.id; });
    var pick = ids.includes(state.material) ? state.material : (ids.includes('plywood') ? 'plywood' : ids[0]);
    sel.replaceChildren();
    materials.forEach(function (m) {
      var label = document.createElement('label');
      var radio = document.createElement('input');
      radio.type = 'radio';
      radio.name = 'material';
      radio.value = m.id;
      radio.checked = m.id === pick;
      label.append(radio, m.id === 'aluminum_6061' ? 'Aluminum' : m.name);
      sel.appendChild(label);
    });
    if (state.mode !== 'tubing') state.material = pick;
  }

  // Reshape the Setup form for the selected mode. Tubing forces the aluminum-tube
  // material (hiding the selector), and reveals
  // the tube-only fields; 2.5D hides thickness (derived from CAD).
  function applyModeUI() {
    var is25 = state.mode === '2.5d';
    var isTube = state.mode === 'tubing';
    $('#thickness-field').style.display = is25 ? 'none' : '';
    $('#thickness-derived').style.display = is25 ? '' : 'none';
    var mf = $('#material-field'); if (mf) mf.style.display = isTube ? 'none' : '';
    if (isTube) {
      state.material = 'aluminum_tube';
    } else {
      var selected = $('#f-material input:checked') || $('#f-material input');
      if (selected) {
        selected.checked = true;
        state.material = selected.value;
      }
    }
    var tf = $('#tube-fields'); if (tf) tf.hidden = !isTube;
    updatePartsModeNote();
  }

  function updatePartsModeNote() {
    var note = $('#parts-mode-note');
    if (!note) return;
    note.hidden = state.mode === '2d';
    if (state.mode === '2.5d') {
      note.textContent = '2.5D mode: one part per job (thickness comes from the CAD layers).';
    } else if (state.mode === 'tubing') {
      note.textContent = 'Tubing: add 1 face (mirrored onto the opposite side) or 2 faces (a distinct pattern per side).';
    } else {
      note.textContent = '';
    }
  }

  /* --------------------------------------------------------------- parts */
  function thumbnailSVG(part) {
    var W = 44, H = 44, pad = 4;
    var scale = Math.min((W - 2 * pad) / (part.width || 1), (H - 2 * pad) / (part.height || 1));
    function map(x, y) { return [pad + x * scale, H - pad - y * scale]; }
    function ringPath(ring) { return ring.map(function (pt, i) { var m = map(pt[0], pt[1]); return (i ? 'L' : 'M') + m[0].toFixed(1) + ' ' + m[1].toFixed(1); }).join(' ') + ' Z'; }
    var d = ringPath(part.outline);
    var holes = (part.holes || []).map(function (h) { var m = map(h.cx, h.cy); return '<circle cx="' + m[0].toFixed(1) + '" cy="' + m[1].toFixed(1) + '" r="' + Math.max(1, h.r * scale).toFixed(1) + '" fill="none" stroke="#9aa7b4"/>'; }).join('');
    var inner = (part.inner || []).map(function (ring) { return '<path d="' + ringPath(ring) + '" fill="none" stroke="#9aa7b4" stroke-width="1"/>'; }).join('');
    return '<svg width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '"><path d="' + d + '" fill="none" stroke="var(--accent)" stroke-width="1.5"/>' + inner + holes + '</svg>';
  }

  function renderParts() {
    var ul = $('#parts-list');
    ul.innerHTML = '';
    state.parts.forEach(function (p) {
      var li = document.createElement('li');
      li.className = 'part-item';
      li.innerHTML = thumbnailSVG(p) +
        '<div class="meta"><div class="name"></div><div class="dims">' +
        p.width.toFixed(2) + '" x ' + p.height.toFixed(2) + '"</div></div>' +
        '<button class="remove" title="Remove" aria-label="Remove"><svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 6l12 12M18 6 6 18"/></svg></button>';
      li.querySelector('.name').textContent = p.name;
      li.querySelector('.remove').addEventListener('click', function () { removePart(p.id); });
      ul.appendChild(li);
    });
    renderDebug();
  }

  function addPartFromOutline(data, file) {
    if (state.mode === '2.5d' && state.parts.length >= 1) {
      showStepError('setup', '2.5D mode allows only one part. Remove the current part first, or switch to 2D mode.');
      return;
    }
    if (state.mode === 'tubing' && state.parts.length >= 2) {
      showStepError('setup', 'Tubing allows at most two faces (one per side). Remove a face first.');
      return;
    }
    // Adopt the CAD-discovered stock thickness when the server found one.
    //  - 2.5D: the field is hidden and thickness is authoritative (G-code re-derives it
    //    from the DXF regardless); always adopt.
    //  - 2D: seed the still-editable field from the first part's designed height so the
    //    user starts from the real value and can change it. Only the first part seeds it,
    //    so re-importing later parts won't clobber a value the user may have adjusted.
    if (data.thickness && (state.mode === '2.5d' || state.parts.length === 0)) {
      state.thickness = data.thickness;
      renderThickness();
    }
    var p = {
      id: ++partSeq,
      name: data.name || ('part ' + (partSeq)),
      width: data.width, height: data.height,
      outline: data.outline, holes: data.holes || [], inner: data.inner || [],
      features: (data.features || []).map(function (feature) {
        return Object.assign(feature, {operation: 'none', depth: feature.cadDepths ? 'cad' : null});
      }),
      file: file,
      cx: 0, cy: 0, rotation: 0, flipped: false,
    };
    // Initial placement: bottom edge on Y=0, stacked to the right of existing parts.
    var s = placedShape(p);
    var startX = 0;
    state.parts.forEach(function (q) { startX = Math.max(startX, footprint(q).maxX + state.tool_diameter); });
    p.cx = startX + s.w / 2;
    p.cy = s.h / 2;
    showStepError('setup', '');
    state.parts.push(p);
    $('#wizard').dispatchEvent(new Event('projectchange'));
    renderParts();
    dbg('part-added', { name: p.name, w: p.width, h: p.height });
  }

  function removePart(id) {
    // Keep the last work coordinates if the referenced geometry is removed.
    if (state.originAnchor?.partId === id) state.originAnchor = null;
    state.parts = state.parts.filter(function (p) { return p.id !== id; });
    state.selectedIds = state.selectedIds.filter(function (sid) { return sid !== id; });
    renderParts();
    if (state.step === 'layout') drawLayout();
  }

  function uploadDxf(file) {
    if (!file || !/\.dxf$/i.test(file.name)) { showStepError('setup', 'Please choose a .dxf file.'); return; }
    showStepError('setup', '');
    var fd = new FormData();
    fd.append('file', file);
    dbg('part-outline:req', file.name);
    fetch('/part-outline', { method: 'POST', body: fd })
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (res) {
        if (!res.ok || !res.j.success) { dbg('part-outline:err', res.j.error); showStepError('setup', 'Could not read DXF: ' + (res.j.error || 'unknown error')); return; }
        dbg('part-outline:ok', { name: res.j.name, w: res.j.width, h: res.j.height });
        addPartFromOutline(res.j, file);
      })
      .catch(function (e) { dbg('part-outline:fail', String(e)); showStepError('setup', 'Upload failed: ' + e); });
  }

  function bindParts() {
    if (state.source === 'onshape') {
      $('#upload-source').hidden = true;
      $('#onshape-source').hidden = false;
      // Face selection is continuous while on the Setup step (armed by gotoStep); the
      // #select-status label just reflects state — no button.
      function setSel(msg) { var el = $('#select-status'); if (el) el.textContent = msg; }
      window.PenguinCAM.onPart = function (data, fileOrBlob) {
        var file = fileOrBlob instanceof File ? fileOrBlob : new File([fileOrBlob], (data.name || 'part') + '.dxf');
        addPartFromOutline(data, file);
      };
      window.PenguinCAM.onSelectionBusy = function (busy) {
        setSel(busy ? 'Importing face, please wait…' : 'Select a face in Onshape…');
      };
      window.PenguinCAM.onAuthExpired = function (_, msg) {
        setSel((msg || 'Your Onshape session expired.') + ' ');
        var link = document.createElement('a');
        link.href = '/onshape/auth?popup=1';
        link.target = 'forge-onshape';
        link.onclick = window.forgeConnectOnshape;
        link.textContent = 'Reconnect Onshape';
        $('#select-status').appendChild(link);
      };
      window.PenguinCAM.onSelectionError = function (msg) {
        dbg('onshape:error', msg);
        // Strip any trailing sentence punctuation the server message already carries
        // so we don't render a double period before the appended instruction.
        var clean = String(msg == null ? '' : msg).replace(/[.!?\s]+$/, '');
        setSel('Import failed: ' + clean + '. Select a face to try again.');
      };
    } else {
      var dz = $('#dropzone'), input = $('#f-dxf');
      dz.addEventListener('click', function () { input.click(); });
      dz.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') input.click(); });
      input.addEventListener('change', function () { if (this.files[0]) uploadDxf(this.files[0]); this.value = ''; });
      ['dragover', 'dragenter'].forEach(function (ev) { dz.addEventListener(ev, function (e) { e.preventDefault(); dz.classList.add('drag'); }); });
      ['dragleave', 'drop'].forEach(function (ev) { dz.addEventListener(ev, function (e) { e.preventDefault(); dz.classList.remove('drag'); }); });
      dz.addEventListener('drop', function (e) { if (e.dataTransfer.files[0]) uploadDxf(e.dataTransfer.files[0]); });
    }
    updatePartsModeNote();
  }

  /* -------------------------------------------------------------- layout */
  var canvasState = { scale: 1, wcx: 0, wcy: 0, ccx: 0, ccy: 0, action: null, handleDir: [0, 1] };

  // Tube faces aren't positioned by the user (the backend ignores placement for tubes),
  // so keep them tidy: left-to-right, bottom-aligned at Y=0, one kerf apart, using each
  // face's current (rotated) footprint. Called after a tube rotation so the faces don't
  // drift apart when they change orientation. Same stacking as addPartFromOutline.
  function restackTubeParts() {
    var x = 0;
    state.parts.forEach(function (p) {
      var s = placedShape(p);
      p.cx = x + s.w / 2;
      p.cy = s.h / 2;
      x += s.w + state.tool_diameter;
    });
  }

  // Fit the parts' combined bounding box to ~80% of the canvas, centered.
  // Called only on explicit events (entering Layout, resizing) — NOT every frame, so the
  // view stays put while dragging/rotating and part motion is actually visible.
  function refitView() {
    var canvas = $('#layout-canvas');
    if (!canvas) return;
    if (canvas.clientWidth && canvas.clientHeight) {
      canvas.width = canvas.clientWidth;
      canvas.height = canvas.clientHeight;
    }
    var bb = combinedBBox();
    if (state.stock.custom && bb) {
      // Include misplaced parts so they can be dragged back onto the sheet.
      bb.minX = Math.min(bb.minX, 0);
      bb.minY = Math.min(bb.minY, 0);
      bb.maxX = Math.max(bb.maxX, state.stock.width);
      bb.maxY = Math.max(bb.maxY, state.stock.height);
      bb.w = bb.maxX - bb.minX;
      bb.h = bb.maxY - bb.minY;
    }
    var w = bb ? Math.max(bb.w, 0.001) : 10;
    var h = bb ? Math.max(bb.h, 0.001) : 10;
    canvasState.wcx = bb ? (bb.minX + bb.maxX) / 2 : 0;
    canvasState.wcy = bb ? (bb.minY + bb.maxY) / 2 : 0;
    canvasState.ccx = canvas.width / 2;
    canvasState.ccy = canvas.height / 2;
    canvasState.scale = Math.min(canvas.width / w, canvas.height / h) * 0.8;
  }
  function worldToCanvas(x, y) {
    return [canvasState.ccx + (x - canvasState.wcx) * canvasState.scale,
            canvasState.ccy - (y - canvasState.wcy) * canvasState.scale];
  }
  function canvasToWorld(cx, cy) {
    return [canvasState.wcx + (cx - canvasState.ccx) / canvasState.scale,
            canvasState.wcy - (cy - canvasState.ccy) / canvasState.scale];
  }

  // The rotation handle orbits the selection center along canvasState.handleDir (a
  // world-space unit vector that follows the pointer while rotating and persists after).
  // The bounding box stays axis-aligned; only the handle moves around it.
  function selectionHandle(selBox) {
    var cxw = (selBox.minX + selBox.maxX) / 2, cyw = (selBox.minY + selBox.maxY) / 2;
    var ctr = worldToCanvas(cxw, cyw);
    var dir = canvasState.handleDir || [0, 1];
    var dp = worldToCanvas(cxw + dir[0], cyw + dir[1]);
    var ux = dp[0] - ctr[0], uy = dp[1] - ctr[1], ul = Math.hypot(ux, uy) || 1; ux /= ul; uy /= ul;
    var a = worldToCanvas(selBox.minX, selBox.minY), b = worldToCanvas(selBox.maxX, selBox.maxY);
    var hw = Math.abs(b[0] - a[0]) / 2, hh = Math.abs(b[1] - a[1]) / 2;
    // Distance from center to the box edge along the handle direction (ray-rectangle
    // hit), so the stem meets the box exactly instead of a circumscribed circle.
    var tEdge = Math.min(
      Math.abs(ux) > 1e-6 ? hw / Math.abs(ux) : Infinity,
      Math.abs(uy) > 1e-6 ? hh / Math.abs(uy) : Infinity
    );
    if (!isFinite(tEdge)) tEdge = 0;
    return { ex: ctr[0] + ux * tEdge, ey: ctr[1] + uy * tEdge, hx: ctr[0] + ux * (tEdge + 26), hy: ctr[1] + uy * (tEdge + 26) };
  }

  // Point the handle sensibly when the selection changes: along a single part's "up",
  // or north for a group.
  function resetHandleDir() {
    var sel = selectedParts();
    canvasState.handleDir = (sel.length === 1) ? rotatePoint(0, 1, sel[0].rotation) : [0, 1];
  }

  function drawLayout() {
    var canvas = $('#layout-canvas');
    if (!canvas) return;
    var ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    var v = validateLayout();
    resolveOrigin(v.bbox);
    syncLayoutFields(v.bbox);
    $('#layout-errors').textContent = v.msgs.join('\n');
    // Theme-aware colors (read the CSS variables so the canvas matches light/dark).
    var col = {
      ink: cssVar('--ink') || '#e6edf3',
      muted: cssVar('--muted') || '#9aa7b4',
      danger: cssVar('--danger') || '#f85149',
      accent: cssVar('--accent') || '#ff6b00',
      ok: cssVar('--ok') || '#fff',
    };

    // Dotted stock outline in the sheet frame.
    var bb = v.bbox;
    if (bb) {
      var a = worldToCanvas(bb.minX, bb.minY), c = worldToCanvas(bb.maxX, bb.maxY);
      ctx.save();
      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = v.tooBig ? col.danger : col.muted; ctx.lineWidth = 1;
      ctx.strokeRect(Math.min(a[0], c[0]), Math.min(a[1], c[1]), Math.abs(c[0] - a[0]), Math.abs(c[1] - a[1]));
      ctx.setLineDash([]);
      ctx.restore();
    }

    // Parts.
    state.parts.forEach(function (p) {
      var pl = placement(p), s = pl.shape;
      var invalid = !!v.bad[p.id];
      var selected = isSelected(p.id);
      ctx.beginPath();
      s.pts.forEach(function (pt, i) {
        var pc = worldToCanvas(pl.x + pt[0], pl.y + pt[1]);
        if (i) ctx.lineTo(pc[0], pc[1]); else ctx.moveTo(pc[0], pc[1]);
      });
      ctx.closePath();
      ctx.fillStyle = invalid ? 'rgba(248,81,73,0.18)' : (selected ? 'rgba(255,107,0,0.22)' : 'rgba(154,167,180,0.12)');
      ctx.fill();
      ctx.strokeStyle = invalid ? col.danger : (selected ? col.accent : col.muted);
      ctx.lineWidth = selected ? 2 : 1;
      ctx.stroke();
      s.holes.forEach(function (h) {
        var hc = worldToCanvas(pl.x + h.cx, pl.y + h.cy);
        ctx.beginPath(); ctx.arc(hc[0], hc[1], Math.max(1, h.r * canvasState.scale), 0, 7); ctx.strokeStyle = col.muted; ctx.stroke();
      });
      (s.inner || []).forEach(function (ring) {
        ctx.beginPath();
        ring.forEach(function (pt, i) {
          var rc = worldToCanvas(pl.x + pt[0], pl.y + pt[1]);
          if (i) ctx.lineTo(rc[0], rc[1]); else ctx.moveTo(rc[0], rc[1]);
        });
        ctx.closePath(); ctx.strokeStyle = col.muted; ctx.lineWidth = 1; ctx.stroke();
      });
    });

    // Selection box + rotation handle.
    var selBox = combinedBBox(selectedParts());
    if (selBox && !originSelected) {
      var a2 = worldToCanvas(selBox.minX, selBox.minY), b2 = worldToCanvas(selBox.maxX, selBox.maxY);
      ctx.save();
      ctx.strokeStyle = col.accent; ctx.lineWidth = 1; ctx.setLineDash([4, 3]);
      ctx.strokeRect(Math.min(a2[0], b2[0]), Math.min(a2[1], b2[1]), Math.abs(b2[0] - a2[0]), Math.abs(b2[1] - a2[1]));
      ctx.setLineDash([]);
      var hg = selectionHandle(selBox);
      ctx.beginPath(); ctx.moveTo(hg.ex, hg.ey); ctx.lineTo(hg.hx, hg.hy);
      ctx.strokeStyle = col.accent; ctx.lineWidth = 1.5; ctx.stroke();
      ctx.beginPath(); ctx.arc(hg.hx, hg.hy, 6, 0, 7); ctx.fillStyle = col.accent; ctx.fill();
      ctx.restore();
    }

    const drag = canvasState.action;
    if (drag?.type === 'drag' && (drag.guideX != null || drag.guideY != null)) {
      const [left, bottom] = worldToCanvas(bb.minX, bb.minY);
      const [right, top] = worldToCanvas(bb.maxX, bb.maxY);
      const midX = drag.guideX != null ? worldToCanvas(bb.minX + drag.guideX, 0)[0] : 0;
      const midY = drag.guideY != null ? worldToCanvas(0, bb.minY + drag.guideY)[1] : 0;
      ctx.save();
      ctx.strokeStyle = col.accent;
      ctx.setLineDash([6, 4]);
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      if (drag.guideX != null) { ctx.moveTo(midX, top - 10); ctx.lineTo(midX, bottom + 10); }
      if (drag.guideY != null) { ctx.moveTo(left - 10, midY); ctx.lineTo(right + 10, midY); }
      ctx.stroke();
      ctx.restore();
    }

    // Work zero follows its anchor without changing stock-relative part positions.
    if (bb) {
      var o = worldToCanvas(bb.minX + state.origin.x, bb.minY + state.origin.y);
      ctx.save();
      ctx.fillStyle = col.ok;
      ctx.beginPath(); ctx.arc(o[0], o[1], 4, 0, 7); ctx.fill();
      if (originSelected) {
        ctx.strokeStyle = col.accent; ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.arc(o[0], o[1], 9, 0, 7); ctx.stroke();
      }
      var L = 42, head = 6;
      [['#ff0000', 1, 0, 'X'], [col.ok, 0, -1, 'Y']].forEach(function (ax) {
        var color = ax[0], dx = ax[1], dy = ax[2], label = ax[3];
        var ex = o[0] + dx * L, ey = o[1] + dy * L;
        ctx.strokeStyle = color; ctx.fillStyle = color; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.moveTo(o[0], o[1]); ctx.lineTo(ex, ey); ctx.stroke();
        var ang = Math.atan2(ey - o[1], ex - o[0]);
        ctx.beginPath(); ctx.moveTo(ex, ey);
        ctx.lineTo(ex - head * Math.cos(ang - 0.4), ey - head * Math.sin(ang - 0.4));
        ctx.lineTo(ex - head * Math.cos(ang + 0.4), ey - head * Math.sin(ang + 0.4));
        ctx.closePath(); ctx.fill();
        ctx.font = 'bold 12px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(label, o[0] + dx * (L + 11), o[1] + dy * (L + 11));
      });
      ctx.restore();
    }

    if (candidate && originSelected) {
      const [x, y] = worldToCanvas(bb.minX + candidate.x, bb.minY + candidate.y);
      ctx.save();
      ctx.strokeStyle = ctx.fillStyle = col.accent;
      const cornerPart = candidate.anchor?.kind === 'corner' &&
        state.parts.find(p => p.id === candidate.anchor.partId);
      if (cornerPart) {
        // The corner can sit in empty space, so show the outline it belongs to.
        const box = footprint(cornerPart);
        const [left, bottom] = worldToCanvas(box.minX, box.minY);
        const [right, top] = worldToCanvas(box.maxX, box.maxY);
        ctx.lineWidth = 1;
        ctx.setLineDash([4, 3]);
        ctx.strokeRect(left, top, right - left, bottom - top);
        ctx.setLineDash([]);
      }
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(x, y, 8, 0, Math.PI * 2); ctx.stroke();
      const text = (candidate.label ? candidate.label + ' · ' : '') +
        displayLength(candidate.x) + ', ' + displayLength(candidate.y);
      ctx.font = '12px sans-serif';
      ctx.fillText(text, Math.max(4, Math.min(x + 12, canvas.width - ctx.measureText(text).width - 6)),
        y < 28 ? y + 24 : y - 12);
      ctx.restore();
    }
    // Sheet dimensions in the current display units.
    ctx.save();
    ctx.textAlign = 'right'; ctx.font = '12px sans-serif';
    ctx.fillStyle = v.tooBig ? col.danger : col.muted;
    const factor = state.thicknessUnit === 'mm' ? 25.4 : 1;
    ctx.fillText(bb ? (bb.w * factor).toFixed(2) + ' × ' + (bb.h * factor).toFixed(2) + ' ' +
      state.thicknessUnit : 'no parts', canvas.width - 8, 16);
    ctx.restore();
  }

  function hitTest(wx, wy) {
    for (var i = state.parts.length - 1; i >= 0; i--) {
      var b = footprint(state.parts[i]);
      if (wx >= b.minX && wx <= b.maxX && wy >= b.minY && wy <= b.maxY) return state.parts[i];
    }
    return null;
  }

  function displayLength(value) {
    return Number((value * (state.thicknessUnit === 'mm' ? 25.4 : 1)).toFixed(6));
  }

  // Freeze the fitted sheet without changing any part's stock-relative position.
  function fixSheet() {
    if (state.stock.custom) return;
    const bb = combinedBBox();
    for (const part of state.parts) {
      part.cx -= bb.minX;
      part.cy -= bb.minY;
    }
    state.stock = {custom: true, width: bb.w, height: bb.h};
  }

  // No modes: the origin, when selected, takes the fields; otherwise a part
  // selection does; with nothing selected the fields size the stock.
  let originSelected = false;
  let snapEnabled = true;
  let candidate = null;
  function layoutMode() {
    return originSelected ? 'origin' : selectedParts().length ? 'position' : 'stock';
  }

  function syncLayoutFields(bb) {
    const mode = layoutMode();
    for (const name of ['stock', 'position', 'origin']) $('#' + name + '-fields').hidden = name !== mode;
    $('#position-part').hidden = mode === 'origin';
    const selected = selectedParts();
    const box = combinedBBox(selected);
    const picker = $('#position-part');
    const summary = selected.length ? selected.length + ' parts' : 'Select part';
    if (picker.options[0].text !== summary) picker.options[0].text = summary;
    picker.value = selected.length === 1 ? selected[0].id : '';
    const values = {
      'stock-width': bb.w, 'stock-height': bb.h,
      'position-x': box && box.minX - bb.minX, 'position-y': box && box.minY - bb.minY,
      'origin-x': state.origin.x, 'origin-y': state.origin.y
    };
    for (const [id, value] of Object.entries(values)) {
      const input = $('#' + id);
      input.disabled = value == null;
      if (document.activeElement !== input && !input.classList.contains('invalid')) {
        input.value = value == null ? '' : displayLength(value);
      }
    }
    $('#stock-fit').setAttribute('aria-pressed', String(!state.stock.custom));
    $('#stock-unit').textContent = state.thicknessUnit;
    $('#stock-unit').setAttribute('aria-label', $('#thickness-unit').getAttribute('aria-label'));
  }

  function bindLayoutFields() {
    $('#position-part').onchange = e => {
      for (const input of $all('#position-fields input')) input.classList.remove('invalid');
      state.selectedIds = [Number(e.target.value)];
      originSelected = false;
      resetHandleDir();
      drawLayout();
    };
    $('#stock-fit').onclick = () => {
      state.stock.custom = false;
      for (const input of $all('#stock-fields input')) input.classList.remove('invalid');
      refitView();
      drawLayout();
    };
    $('#origin-reset').onclick = () => {
      state.originAnchor = null;
      state.origin = {x: 0, y: 0};
      candidate = null;
      for (const input of $all('#origin-fields input')) input.classList.remove('invalid');
      refitView();
      drawLayout();
    };
    $('#origin-snap').onclick = e => {
      snapEnabled = !snapEnabled;
      e.currentTarget.setAttribute('aria-pressed', String(snapEnabled));
    };
    for (const input of $all('#layout-tools input')) {
      const [mode, axis] = input.id.split('-');
      input.onkeydown = e => {
        if (e.key === 'Enter') input.blur();
        if (e.key === 'Escape') {
          input.classList.remove('invalid');
          input.value = input.defaultValue;
          input.blur();
          drawLayout();
        }
      };
      input.onfocus = () => {
        if (!input.classList.contains('invalid')) input.defaultValue = input.value;
        input.select();
      };
      input.onchange = () => {
        const value = parseLength(input.value, state.thicknessUnit, mode !== 'stock');
        input.classList.toggle('invalid', value == null);
        if (value != null) {
          if (mode === 'stock') {
            fixSheet();
            state.stock[axis] = value;
          } else if (mode === 'origin') {
            state.originAnchor = null;
            state.origin[axis] = value;
          } else {
            const fitted = !state.stock.custom;
            fixSheet();
            const parts = selectedParts();
            const box = combinedBBox(parts);
            const x = axis === 'x';
            const delta = value - (x ? box.minX : box.minY);
            for (const part of parts) part[x ? 'cx' : 'cy'] += delta;
            if (fitted) {
              const bounds = combinedBBox();
              state.stock.width = Math.max(state.stock.width, bounds.maxX);
              state.stock.height = Math.max(state.stock.height, bounds.maxY);
            }
          }
          input.value = displayLength(value);
          refitView();
        }
        drawLayout();
      };
    }
  }

  // Corners of a part's upright bounding box, which is redrawn upright as the part rotates.
  function outlineCorners({w, h}) {
    return [[0, 0], [w, 0], [w, h], [0, h]];
  }

  // Resolve against the transformed geometry, including the bounding-box
  // normalization that changes when an asymmetric part is rotated.
  function resolveOrigin(bb) {
    const anchor = state.originAnchor;
    if (!anchor || !bb) return;
    const part = state.parts.find(p => p.id === anchor.partId);
    if (!part) return;
    const {x, y, shape} = placement(part);
    let point;
    if (anchor.kind === 'hole') {
      const h = shape.holes[anchor.index];
      point = [h.cx, h.cy];
    } else if (anchor.kind === 'center') {
      point = [shape.w / 2, shape.h / 2];
    } else if (anchor.kind === 'corner') {
      point = outlineCorners(shape)[anchor.index];
    } else {
      const ring = anchor.ring === 0 ? shape.pts : shape.inner[anchor.ring - 1];
      point = ring[anchor.index];
      if (anchor.kind === 'edge') {
        const next = ring[(anchor.index + 1) % ring.length];
        point = [(point[0] + next[0]) / 2, (point[1] + next[1]) / 2];
      }
    }
    state.origin = {x: x + point[0] - bb.minX, y: y + point[1] - bb.minY};
  }

  // Distances are measured in canvas pixels so snapping feels the same on every sheet.
  function originAt(c, free) {
    const bb = stockBounds();
    const world = canvasToWorld(...c);
    let closest = 10;
    let result = {x: world[0] - bb.minX, y: world[1] - bb.minY, label: ''};
    if (!snapEnabled || free) return result;
    function test(x, y, label, anchor = null) {
      const [px, py] = worldToCanvas(x, y);
      const distance = Math.hypot(px - c[0], py - c[1]);
      // Prefer the part when it shares a point with the fitted stock. The tolerance
      // stops rounding from picking between points that coincide.
      if (distance < closest - 1e-6 || (anchor && !result.anchor && distance < closest + 1e-6)) {
        closest = distance;
        result = {x: x - bb.minX, y: y - bb.minY, label, anchor};
      }
    }
    for (const x of [bb.minX, bb.maxX]) {
      for (const y of [bb.minY, bb.maxY]) test(x, y, 'Stock corner');
      test(x, bb.minY + bb.h / 2, 'Stock midpoint');
    }
    for (const y of [bb.minY, bb.maxY]) test(bb.minX + bb.w / 2, y, 'Stock midpoint');
    test(bb.minX + bb.w / 2, bb.minY + bb.h / 2, 'Stock center');
    for (const part of state.parts) {
      const {x, y, shape} = placement(part);
      const partId = part.id;
      shape.holes.forEach((h, index) => {
        test(x + h.cx, y + h.cy, 'Circle center', {partId, kind: 'hole', index});
      });
      test(part.cx, part.cy, 'Part center', {partId, kind: 'center'});
      [shape.pts, ...shape.inner].forEach((points, ring) => {
        for (let index = 0; index < points.length; index++) {
          const a = points[index], b = points[(index + 1) % points.length];
          test(x + a[0], y + a[1], 'Part corner', {partId, kind: 'vertex', ring, index});
          test(x + (a[0] + b[0]) / 2, y + (a[1] + b[1]) / 2, 'Edge midpoint',
            {partId, kind: 'edge', ring, index});
        }
      });
      // Tested after the vertices so a real corner wins and keeps following rotation.
      outlineCorners(shape).forEach((point, index) => {
        test(x + point[0], y + point[1], 'Outline corner', {partId, kind: 'corner', index});
      });
    }
    return result;
  }

  function bindLayout() {
    bindLayoutFields();
    var canvas = $('#layout-canvas');
    new ResizeObserver(function () {
      if (state.step !== 'layout') return;
      // A collision message can resize the canvas during a drag. Keep the
      // world origin and scale stable until the pointer is released.
      if (canvasState.action) {
        canvas.width = canvas.clientWidth;
        canvas.height = canvas.clientHeight;
      } else {
        refitView();
      }
      drawLayout();
    }).observe(canvas);
    function evtCanvas(e) {
      var rect = canvas.getBoundingClientRect();
      var t = e.touches ? e.touches[0] : e;
      return [(t.clientX - rect.left) * (canvas.width / rect.width),
              (t.clientY - rect.top) * (canvas.height / rect.height)];
    }
    function down(e) {
      var c = evtCanvas(e), w = canvasToWorld(c[0], c[1]);
      // Grab the work-zero marker to select it and drag it.
      const ob = stockBounds();
      if (ob) {
        const o = worldToCanvas(ob.minX + state.origin.x, ob.minY + state.origin.y);
        if (Math.hypot(c[0] - o[0], c[1] - o[1]) <= 12) {
          originSelected = true;
          state.selectedIds = [];
          canvasState.action = {type: 'origin', start: c};
          drawLayout();
          e.preventDefault();
          return;
        }
      }
      if (originSelected) { originSelected = false; candidate = null; }
      var shift = e.shiftKey;
      var selBox = combinedBBox(selectedParts());
      // Rotation handle rotates the whole selection about its center.
      if (selBox) {
        var hg = selectionHandle(selBox);
        if (Math.hypot(c[0] - hg.hx, c[1] - hg.hy) <= 12) {
          var pivot = [(selBox.minX + selBox.maxX) / 2, (selBox.minY + selBox.maxY) / 2];
          // Tubing rotates all faces together (they share one orientation on the jig),
          // so snapshot every part, not just the selection.
          var rotParts = state.mode === 'tubing' ? state.parts : selectedParts();
          canvasState.action = {
            type: 'rotate', pivot: pivot,
            refAngle: Math.atan2(w[1] - pivot[1], w[0] - pivot[0]),
            snap: rotParts.map(function (p) { return { p: p, cx: p.cx, cy: p.cy, rot: p.rotation }; })
          };
          e.preventDefault();
          return;
        }
      }
      var hit = hitTest(w[0], w[1]);
      if (hit) {
        if (shift) {
          if (isSelected(hit.id)) state.selectedIds = state.selectedIds.filter(function (id) { return id !== hit.id; });
          else state.selectedIds.push(hit.id);
          resetHandleDir();
        } else {
          if (!isSelected(hit.id)) { state.selectedIds = [hit.id]; resetHandleDir(); }
          canvasState.action = {
            type: 'drag', startWorld: w, bounds: combinedBBox(selectedParts()),
            snap: selectedParts().map(function (p) { return { p: p, cx: p.cx, cy: p.cy }; })
          };
        }
        drawLayout();
        e.preventDefault();
      } else if (!shift) {
        state.selectedIds = [];  // click empty space to deselect
        drawLayout();
      }
    }
    function placeOrigin(c, free) {
      candidate = originAt(c, free);
      state.originAnchor = candidate.anchor || null;
      state.origin = {x: candidate.x, y: candidate.y};
      for (const input of $all('#origin-fields input')) input.classList.remove('invalid');
      drawLayout();
    }
    canvas.addEventListener('mousemove', e => {
      if (canvasState.action) return;
      const c = evtCanvas(e), ob = stockBounds();
      const o = ob && worldToCanvas(ob.minX + state.origin.x, ob.minY + state.origin.y);
      canvas.classList.toggle('picking', !!o && Math.hypot(c[0] - o[0], c[1] - o[1]) <= 12);
    });
    canvas.addEventListener('mouseleave', () => {
      if (candidate) { candidate = null; drawLayout(); }
    });
    function move(e) {
      var act = canvasState.action;
      if (act && act.type === 'origin') {
        const c = evtCanvas(e);
        // Ignore jitter so a click selects without moving.
        if (!act.moved && Math.hypot(c[0] - act.start[0], c[1] - act.start[1]) < 3) return;
        act.moved = true;
        placeOrigin(c, e.altKey);
        e.preventDefault();
        return;
      }
      if (!act) return;
      var c = evtCanvas(e), w = canvasToWorld(c[0], c[1]);
      if (act.type === 'drag') {
        var dx = w[0] - act.startWorld[0], dy = w[1] - act.startWorld[1];
        // A fitted sheet moves with the parts. Only snap to a fixed sheet.
        const box = act.bounds;
        const stock = state.stock;
        const radius = 8 / canvasState.scale;
        const snap = stock.custom && snapEnabled && !e.altKey;
        // Snap the selection's edges to the sheet edges, or its middle to the sheet's middle.
        // Each candidate is [offset, stock-relative line to draw as a guide].
        function snapAxis(d, lo, hi, size) {
          if (!snap) return [d, null];
          let best = null, bestDist = radius;
          [[-lo, 0], [size - hi, size], [(size - lo - hi) / 2, size / 2]].forEach(function (c) {
            const dist = Math.abs(d - c[0]);
            if (dist <= bestDist) { best = c; bestDist = dist; }
          });
          return best || [d, null];
        }
        [dx, act.guideX] = snapAxis(dx, box.minX, box.maxX, stock.width);
        [dy, act.guideY] = snapAxis(dy, box.minY, box.maxY, stock.height);
        act.snap.forEach(function (s) { s.p.cx = s.cx + dx; s.p.cy = s.cy + dy; });
      } else if (act.type === 'rotate') {
        var cur = Math.atan2(w[1] - act.pivot[1], w[0] - act.pivot[0]);
        // Handle follows the pointer around the box (and persists after release).
        var hl = Math.hypot(w[0] - act.pivot[0], w[1] - act.pivot[1]) || 1;
        canvasState.handleDir = [(w[0] - act.pivot[0]) / hl, (w[1] - act.pivot[1]) / hl];
        var cwDeg = -(cur - act.refAngle) * 180 / Math.PI;  // clockwise-positive delta
        if (state.mode === 'tubing') {
          // A tube must stay square to its jig: hard-snap to 90 deg (no free angle) and
          // rotate every face in place about its own center so both walls keep the same
          // orientation. Position is irrelevant for a tube, so there's no orbit.
          cwDeg = Math.round(cwDeg / 90) * 90;
          act.snap.forEach(function (s) {
            s.p.rotation = (((s.rot + cwDeg) % 360) + 360) % 360;
          });
        } else {
          var snapped = Math.round(cwDeg / 45) * 45;
          if (Math.abs(snapped - cwDeg) <= 5) cwDeg = snapped;
          act.snap.forEach(function (s) {
            var vv = rotatePoint(s.cx - act.pivot[0], s.cy - act.pivot[1], cwDeg);
            s.p.cx = act.pivot[0] + vv[0];
            s.p.cy = act.pivot[1] + vv[1];
            s.p.rotation = (((s.rot + cwDeg) % 360) + 360) % 360;
          });
        }
      }
      drawLayout();
      e.preventDefault();
    }
    function up() {
      // After rotating a tube, re-pack the faces adjacently so a horizontal→vertical
      // flip doesn't leave them spread apart, then refit the view to the tidy bbox.
      if (canvasState.action && canvasState.action.type === 'rotate' && state.mode === 'tubing') {
        restackTubeParts();
        refitView();
        drawLayout();
      }
      if (canvasState.action && canvasState.action.type === 'origin') {
        candidate = null;
        drawLayout();
      } else if (canvasState.action && state.stock.custom) {
        canvasState.action = null;
        refitView();
        drawLayout();
      }
      canvasState.action = null;
    }
    canvas.addEventListener('mousedown', down);
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
    canvas.addEventListener('touchstart', down, { passive: false });
    canvas.addEventListener('touchmove', move, { passive: false });
    canvas.addEventListener('touchend', up);
    canvas.addEventListener('touchcancel', up);
  }

  /* ------------------------------------------------------------- preview */
  function resetPreview() {
    var notesEl = $('#preview-notes');
    if (notesEl) { notesEl.textContent = ''; notesEl.hidden = true; }
    $('#preview-result').hidden = true;
    $('#preview-errors').textContent = '';
    $('#gen-status').textContent = '';
  }

  // Establish the anonymous upload session that the compute endpoints require. A
  // blocking #verify-overlay (rendered visible in the template) covers the wizard
  // until this succeeds, so a failed/incomplete check is obvious rather than a
  // mysterious 401 later. With a Turnstile site key we wait for the widget's token
  // (the template's token bridge buffers it, so ordering with the async widget
  // doesn't matter); without a key (local dev / unkeyed host) there's no overlay
  // and we mint the session directly — the backend bypasses verification then.
  function establishUploadSession() {
    if (!CFG.turnstileSiteKey) {
      verifyUploadSession(null);
      return;
    }
    window.__ptOnToken = verifyUploadSession;                 // token bridge
    // Error/expiry fire only after the widget renders (well after this script
    // loads), so plain globals are safe — no buffering needed.
    window.onTurnstileError = function () {
      setVerifyStatus('The check could not load. Disable ad/tracking blockers for this site, then reload.');
    };
    window.onTurnstileExpired = function () {
      setVerifyStatus('The check expired — completing it again…');
      resetTurnstile();
    };
    if (window.__ptToken) verifyUploadSession(window.__ptToken);  // token already arrived
  }

  function setVerifyStatus(msg) { var s = $('#verify-status'); if (s) s.textContent = msg; }

  function resetTurnstile() { try { if (window.turnstile) window.turnstile.reset(); } catch (e) {} }

  function verifyUploadSession(token) {
    fetch('/session/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: token })
    }).then(function (r) { return r.json(); })
      .then(function (j) {
        state.verified = !!(j && j.ok);
        dbg('session', { verified: state.verified });
        if (state.verified) {
          var o = $('#verify-overlay'); if (o) o.hidden = true;   // unblock the wizard
        } else {
          setVerifyStatus('Verification failed — please try again.');
          resetTurnstile();
        }
      })
      .catch(function (e) {
        dbg('session:err', String(e));
        setVerifyStatus('Could not reach the server — please retry.');
        resetTurnstile();
      });
  }

  // ==========================================================================
  // Team-config source (upload flow). The team's YAML config lives at a URL the
  // BROWSER fetches (client-side, so there's no SSRF surface); we then POST the text
  // to /session/config for strict validation. The URL is remembered in localStorage
  // and reflected into the ?config= query param so a shared bookmark auto-loads it.
  // A successful load/clear reloads the page so the server re-renders the whole body
  // (bed size, tool default, machine + material lists) from the new config.
  // ==========================================================================
  var CONFIG_URL_KEY = 'penguincam_config_url';
  // Hosts that serve files but DON'T send permissive CORS headers, so a client-side
  // fetch always fails. We can't confirm CORS from JS (the browser only says "Failed
  // to fetch"), but for these known hosts we can give a confident, specific message.
  var NON_CORS_HOSTS = ['drive.google.com', 'docs.google.com', 'dropbox.com',
    'www.dropbox.com', 'onedrive.live.com', '1drv.ms'];
  var CONFIG_FETCH_TIMEOUT_MS = 15000;

  function getStoredConfigUrl() { try { return localStorage.getItem(CONFIG_URL_KEY); } catch (e) { return null; } }
  function setStoredConfigUrl(u) { try { localStorage.setItem(CONFIG_URL_KEY, u); } catch (e) {} }
  function clearStoredConfigUrl() { try { localStorage.removeItem(CONFIG_URL_KEY); } catch (e) {} }

  function getUrlParam(name) {
    try { return new URL(window.location.href).searchParams.get(name); } catch (e) { return null; }
  }
  function setConfigParam(url) {
    try {
      var u = new URL(window.location.href);
      if (url) u.searchParams.set('config', url); else u.searchParams.delete('config');
      history.replaceState(null, '', u.toString());
    } catch (e) {}
  }

  function setConfigStatus(msg, kind) {
    var el = $('#config-source-status');
    if (!el) return;
    el.textContent = msg || '';
    el.className = 'config-source-status' + (kind ? ' ' + kind : '');
  }

  function hostOf(url) { try { return new URL(url).hostname.toLowerCase(); } catch (e) { return ''; } }

  function showConfigError(url, err) {
    if (err && err.kind === 'http') {
      setConfigStatus('The file could not be loaded (HTTP ' + err.status + '). Make sure the URL is public and correct.', 'error');
      return;
    }
    // Opaque fetch rejection: almost always CORS or an unreachable/typo'd URL.
    var host = hostOf(url);
    if (NON_CORS_HOSTS.indexOf(host) !== -1) {
      setConfigStatus(host + ' blocks direct fetching (CORS), so its links can’t be used here. Host the file on GitHub (raw) or a gist instead.', 'error');
    } else {
      setConfigStatus('Could not fetch the file. This is usually a CORS restriction (the host must allow cross-origin fetch — GitHub raw and gists do) or a wrong/unreachable URL.', 'error');
    }
  }

  // Fetch the YAML client-side, POST it to /session/config, and (on success) reload so the
  // page re-renders from the applied config. opts.reload defaults to true.
  function loadConfigFromUrl(url, opts) {
    opts = opts || {};
    url = (url || '').trim();
    if (!url) return;
    if (!/^https?:\/\//i.test(url)) { setConfigStatus('Enter a full URL starting with https://', 'error'); return; }
    if (!state.verified) { setConfigStatus('Please complete the verification check first.', 'error'); return; }

    setConfigStatus('Loading configuration…');
    var controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    var timer = controller ? setTimeout(function () { controller.abort(); }, CONFIG_FETCH_TIMEOUT_MS) : null;

    fetch(url, { signal: controller ? controller.signal : undefined, redirect: 'follow' })
      .then(function (r) {
        if (!r.ok) throw { kind: 'http', status: r.status };
        return r.text();
      })
      .then(function (text) { return postConfig(text, url, opts); })
      .catch(function (err) {
        if (err && err.name === 'AbortError') { setConfigStatus('Timed out fetching the file. Check the URL and try again.', 'error'); return; }
        showConfigError(url, err);
      })
      .then(function () { if (timer) clearTimeout(timer); });
  }

  function postConfig(text, url, opts) {
    return fetch('/session/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ yaml: text, url: url })
    }).then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (res) {
        if (!res.ok || !res.j || !res.j.ok) {
          setConfigStatus((res.j && res.j.error) || 'The configuration was rejected.', 'error');
          return;
        }
        setStoredConfigUrl(url);
        setConfigParam(url);
        // Surface sanitization notes across the reload.
        if (res.j.warnings && res.j.warnings.length) {
          try { sessionStorage.setItem('penguincam_config_warnings', JSON.stringify(res.j.warnings)); } catch (e) {}
        }
        if (opts.reload === false) { setConfigStatus('Configuration loaded.', 'ok'); return; }
        window.location.reload();
      });
  }

  function resetConfig() {
    setConfigStatus('Resetting to defaults…');
    fetch('/session/config', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ yaml: '' })
    }).then(function (r) { return r.json(); })
      .then(function () { clearStoredConfigUrl(); setConfigParam(null); window.location.reload(); })
      .catch(function () { setConfigStatus('Could not reach the server — please retry.', 'error'); });
  }

  // Auto-load once verified: ?config= param wins over a saved URL. If the server has
  // ALREADY applied this URL (not using defaults and the URL matches), do nothing -- this
  // is what stops the reload from re-fetching in an endless loop.
  function autoLoadConfig() {
    var param = getUrlParam('config');
    var url = param || getStoredConfigUrl();
    if (!url) return;
    var alreadyApplied = !CFG.usingDefault && CFG.configUrl && CFG.configUrl === url;
    if (alreadyApplied) {
      // Keep localStorage and the address bar in sync (e.g. arrived via a shared link).
      setStoredConfigUrl(url);
      if (!param) setConfigParam(url);
      return;
    }
    loadConfigFromUrl(url, { reload: true });
  }

  function bindConfigSource() {
    var input = $('#f-config-url');
    if (!input) return;  // not the upload flow
    // Prefill with whatever is applied/saved so the field reflects reality.
    input.value = CFG.configUrl || getUrlParam('config') || getStoredConfigUrl() || '';
    var resetBtn = $('#config-reset-btn');
    if (resetBtn && !CFG.usingDefault) resetBtn.hidden = false;

    var loadBtn = $('#config-load-btn');
    if (loadBtn) loadBtn.addEventListener('click', function () { loadConfigFromUrl(input.value, { reload: true }); });
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); loadConfigFromUrl(input.value, { reload: true }); }
    });
    if (resetBtn) resetBtn.addEventListener('click', resetConfig);

    renderLoadedConfig();
    // Surface any sanitization warnings stashed before the last reload.
    try {
      var w = sessionStorage.getItem('penguincam_config_warnings');
      if (w) {
        sessionStorage.removeItem('penguincam_config_warnings');
        var list = JSON.parse(w);
        if (list && list.length) setConfigStatus(list.join(' '), 'warn');
      }
    } catch (e) {}
  }

  // Confidence signal (mirrors the Onshape header banner): once a config is applied, show
  // the team it parsed to, right by the field, without cluttering the box.
  function renderLoadedConfig() {
    var el = $('#config-source-loaded');
    if (!el) return;
    if (CFG.usingDefault || !CFG.configTeamNumber) { el.hidden = true; el.textContent = ''; return; }
    el.hidden = false;
    el.textContent = '';
    el.appendChild(document.createTextNode('Loaded config for team '));
    var strong = document.createElement('strong');
    strong.textContent = String(CFG.configTeamNumber);   // textContent: server-sanitized, but stay safe
    el.appendChild(strong);
    el.appendChild(document.createTextNode(' — ' + (CFG.configTeamName || 'Unknown')));
  }

  function generate() {
    $('#preview-errors').textContent = '';
    $('#gen-status').textContent = 'Generating…';

    if (state.mode === 'tubing') { generateTube(); }
    else { generateJob(); }
  }

  // Shared POST /process handler for the single-file tubing path.
  function submitToProcess(fd, label) {
    dbg(label + ':req');
    return fetch('/process', { method: 'POST', body: fd })
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (res) {
        if (!res.ok || res.j.error) { $('#preview-errors').textContent = res.j.details || res.j.error || 'Generation failed'; $('#gen-status').textContent = ''; return; }
        dbg(label + ':ok', { time: res.j.cycle_time });
        state.lastResponse = res.j;
        showResult(res.j);
      })
      .catch(function (e) { $('#preview-errors').textContent = 'Request failed: ' + e; $('#gen-status').textContent = ''; });
  }

  function generateTube() {
    var p = state.parts[0];
    if (!p) { $('#preview-errors').textContent = 'Add a tube face first.'; $('#gen-status').textContent = ''; return Promise.resolve(); }
    var fd = new FormData();
    fd.append('file', p.file, p.name + '.dxf');
    // A second face (optional) machines a distinct pattern on the opposite side; with
    // only one face, the server mirrors it onto the other side.
    if (state.parts[1]) fd.append('file_face2', state.parts[1].file, state.parts[1].name + '.dxf');
    fd.append('material', 'aluminum_tube');
    if (state.machine_id) fd.append('machine_id', state.machine_id);
    fd.append('tool_diameter', state.tool_diameter);
    fd.append('thickness', state.thickness);       // tube wall thickness
    // Both faces share one orientation on the jig; the backend applies this single
    // rotation to every face. Tube rotation is hard-snapped to 90 deg in the Layout step.
    fd.append('rotation', ((Math.round((p.rotation || 0) / 90) * 90) % 360 + 360) % 360);
    fd.append('tube_height', state.tubeHeight);
    fd.append('square_end', state.squareEnd ? '1' : '0');
    fd.append('cut_to_length', state.cutToLength ? '1' : '0');
    fd.append('timestamp', timestamp());
    fd.append('suggested_filename', p.name);
    return submitToProcess(fd, 'tube');
  }

  // Filename base for a multi-part job: the distinct part names joined with "_", capped
  // in length so a big nest doesn't produce an absurd filename (extra names collapse to
  // "+N"). One part -> just its name; no parts -> "job". The timestamp is appended server
  // side, matching the single-part (2.5D/tube) paths that send suggested_filename=p.name.
  function jobFilename() {
    var names = [];
    state.parts.forEach(function (p) { if (names.indexOf(p.name) < 0) names.push(p.name); });
    if (!names.length) return 'job';
    var CAP = 64, kept = [], used = 0;
    for (var i = 0; i < names.length; i++) {
      var addLen = (kept.length ? 1 : 0) + names[i].length;
      if (kept.length && used + addLen > CAP) break;
      kept.push(names[i]); used += addLen;
    }
    var remaining = names.length - kept.length;
    return kept.join('_') + (remaining > 0 ? '+' + remaining : '');
  }

  function generateJob() {
    var fd = new FormData();
    var bb = stockBounds();
    resolveOrigin(bb);
    var job = {
      material: state.material, tool_diameter: state.tool_diameter, machine_id: state.machine_id,
      thickness: state.thickness, tab_spacing: state.tab_spacing,
      tool_order: toolOrder,
      origin: state.origin,
      stock: { custom: state.stock.custom, width: bb.w, height: bb.h },
      name: jobFilename(), parts: [],
    };
    state.parts.forEach(function (p, i) {
      var pl = placement(p);
      job.parts.push({
        file_index: i, name: p.name,
        place_x: pl.x - bb.minX, place_y: pl.y - bb.minY,
        rotation: p.rotation, mirror: !!p.flipped,
        operations: Object.fromEntries(p.features.map(f => [f.id, {operation: f.operation, tool: f.tool, depth: f.depth, side: f.side || null, tabs: f.tabs || 'auto'}])),
      });
      fd.append('file_' + i, p.file, p.name + '.dxf');
    });
    fd.append('job', JSON.stringify(job));
    fd.append('timestamp', timestamp());
    dbg('process-job:req', { parts: job.parts.length });
    previewRequest = new AbortController();
    var signal = previewRequest.signal;
    return fetch('/process-job', { method: 'POST', body: fd, signal: signal })
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (res) {
        if (signal.aborted) return;
        if (!res.ok || !res.j.success) { showGenErrors(res.j); return; }
        dbg('process-job:ok', { parts: (res.j.parts || []).length, time: res.j.cycle_time });
        state.lastResponse = res.j;
        showResult(res.j);
      })
      .catch(function (e) { if (signal.aborted) return; dbg('process-job:fail', String(e)); $('#preview-errors').textContent = 'Request failed: ' + e; $('#gen-status').textContent = ''; });
  }

  function showGenErrors(j) {
    $('#gen-status').textContent = '';
    if (j && j.part_errors) {
      $('#preview-errors').textContent = j.part_errors.map(function (e) { return '• ' + e.error; }).join('\n');
    } else {
      $('#preview-errors').textContent = (j && (j.error || j.details)) || 'Generation failed';
    }
  }

  function showNotes(resp) {
    // Settings that were adapted to suit this part. Shown every run, because the operator
    // usually can't change the team config and needs to know what they're actually cutting.
    var el = $('#preview-notes');
    if (!el) return;
    var notes = (resp && resp.warnings) || [];
    el.textContent = notes.join('\n');
    el.hidden = !notes.length;
  }

  function showResult(resp) {
    $('#gen-status').textContent = '';
    $('#preview-result').hidden = false;
    showNotes(resp);
    var t = resp.cycle_time ? ('Estimated cycle time: ' + resp.cycle_time) : '';
    var n;
    if (state.mode === 'tubing') { n = state.parts.length + ' face' + (state.parts.length === 1 ? '' : 's'); }
    else { n = resp.parts ? (resp.parts.length + ' part(s)') : '1 part'; }
    $('#preview-stats').textContent = [n, t].filter(Boolean).join(' · ');
    $('#btn-do').disabled = !(resp.filename || resp.draft_token);
    if (resp.draft_token) $('#btn-do').textContent = 'Download Draft';
    const summary = $('#cut-checks'), check = resp.preflight;
    summary.replaceChildren();
    if (check) {
      const [left,right,bottom,top] = check.margins;
      const mode = check.manual_tool ? 'Single tool · Load ' : 'Tool changes · ';
      summary.textContent = mode + check.tools.join(', ') +
        ' · Z range ' + check.z_min + ' to ' + check.z_max + ' in (0 = spoilboard)';
      if (check.margins.some(Boolean)) summary.append(
        '\nAllow extra XY space beyond stock (in) · Left ' + left + ' · Right ' + right +
        ' · Bottom ' + bottom + ' · Top ' + top);
      const note = document.createElement('div');
      note.className = 'hold';
      note.textContent = resp.draft_token ? 'Simulation only · Verify machine setup in Settings before cutting.' :
        check.blocked.length ? 'Preview only · ' + (check.violations || check.blocked).join('\n') :
        'Verify G54, wasteboard zero, tool length, travel and clamp clearance before running.';
      summary.append(note);

    }
    if (resp.tools) CFG.tools = resp.tools;
    show3DPreview(resp);
  }

  function show3DPreview(resp) {
    if (typeof THREE === 'undefined' || typeof GcodeViewer === 'undefined') {
      $('#viewer-empty').textContent = '3D preview unavailable (three.js failed to load).';
      return;
    }
    if (!viewer) {
      viewer = new GcodeViewer({
        canvas: $('#gcode-canvas'), container: $('#viewer-container'),
        scrubber: $('#toolpath-scrubber'), scrubberContainer: $('#scrubber-container'),
        scrubberLabel: $('#scrubber-label'), scrubberOp: $('#scrubber-op'),
        previous: $('#previous-move'), next: $('#next-move'), end: $('#end-button'), playButton: $('#play-button'),
        restartButton: $('#restart-button'), speedSelect: $('#playback-speed'),
        resetButton: $('#reset-view'), emptyState: $('#viewer-empty'),
      });
    }
    var W, D, stockH;
    if (state.mode === 'tubing') {
      // A tube face, not a sheet: use the first face's placed (rotated) extents so the
      // stock box matches the rotated G-code, plus the tube height for depth.
      var p0 = state.parts[0];
      var s0 = p0 ? placedShape(p0) : null;
      W = s0 ? s0.w : state.machine.width;
      D = s0 ? s0.h : state.machine.height;
      stockH = state.tubeHeight;
    } else {
      var bb = combinedBBox();
      W = (resp.stock && resp.stock.width) || (bb ? bb.w : state.machine.width);
      D = (resp.stock && resp.stock.height) || (bb ? bb.h : state.machine.height);
      stockH = state.thickness;
    }
    const origin = resp.origin || {x: 0, y: 0};
    viewer.load(resp.gcode, {
      origin: origin,
      stockWidth: W, stockDepth: D,
      stockHeight: stockH, material: state.material, toolDiameter: resp.tools?.[resp.preflight?.manual_tool] || state.tool_diameter,
    });
    dbg('preview', { w: W, d: D });
  }

  /* ------------------------------------------------- final action (save) */
  var SAVE_PREF_KEY = 'penguincam_save_action';
  function readSavePref() { try { return localStorage.getItem(SAVE_PREF_KEY); } catch (e) { return null; } }
  function writeSavePref(a) { try { localStorage.setItem(SAVE_PREF_KEY, a); } catch (e) {} }
  function actionLabel(a) { return a === 'drive' ? 'Send to Google Drive' : 'Download Program'; }

  // Choose the default action: remembered preference, but only 'drive' if Drive is
  // configured now (falls back to download if a saved 'drive' pref is no longer valid).
  function preferredAction() {
    var pref = readSavePref();
    return (pref === 'drive' && CFG.driveEnabled) ? 'drive' : 'download';
  }

  // Configure the split button: caret + Drive option only when Drive is configured.
  function setupFinalAction() {
    var driveOk = !!CFG.driveEnabled;
    if (state.saveAction === 'drive' && !driveOk) state.saveAction = 'download';
    $('#btn-do-caret').hidden = !driveOk;
    $('#final-action').classList.toggle('has-caret', driveOk);
    var driveItem = document.querySelector('#do-menu li[data-action="drive"]');
    if (driveItem) driveItem.hidden = !driveOk;
    $('#btn-do').textContent = actionLabel(state.saveAction);
  }

  function chooseAction(a) {
    state.saveAction = a;
    writeSavePref(a);
    $('#btn-do').textContent = actionLabel(a);
    $('#do-menu').hidden = true;
    performAction(a);
  }

  function performAction(a) {
    var resp = state.lastResponse;
    if (resp?.draft_token) return downloadChecked(resp.draft_token);
    if (!resp || !resp.filename) return;  // not generated yet
    if (a === 'drive') driveSave(resp.filename);
    else if (resp.preflight) downloadChecked(resp.filename);
    else doDownload(resp.filename);
  }

  async function downloadChecked(token) {
    const response = state.lastResponse;
    try {
      const file = await fetch('/download/' + encodeURIComponent(token), {cache: 'no-store'});
      if (!file.ok) throw new Error(file.status === 409 ?
        'Team settings changed. Regenerate the preview.' : 'Download unavailable. Regenerate the preview.');
      const blob = await file.blob();
      if (response !== state.lastResponse) return;
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = file.headers.get('Content-Disposition')?.match(/filename="?([^";]+)/i)?.[1] || 'Baywatch.nc';
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 30000);
    } catch (error) {
      if (response === state.lastResponse) $('#preview-errors').textContent = error.message;
    }
  }

  function doDownload(token) {
    if (window.FORGE_TOKEN) {
      // In the Onshape panel a plain link carries no credentials, so fetch the file.
      return fetch('/download/' + encodeURIComponent(token)).then(function (r) {
        if (!r.ok) throw new Error('Download unavailable. Regenerate the preview.');
        var name = (r.headers.get('Content-Disposition') || '').match(/filename="?([^";]+)/i);
        return r.blob().then(function (blob) {
          var a = document.createElement('a');
          a.href = URL.createObjectURL(blob);
          a.download = name ? name[1] : 'Forge.nc';
          a.click();
          setTimeout(function () { URL.revokeObjectURL(a.href); }, 30000);
        });
      }).catch(function (e) { $('#preview-errors').textContent = e.message; });
    }
    var link = document.createElement('a');
    link.href = '/download/' + encodeURIComponent(token);
    link.download = '';
    document.body.appendChild(link);
    link.click();
    link.remove();
    $('#gen-status').textContent = 'Download started.';
  }

  function driveSave(token) {
    var status = $('#gen-status'), errs = $('#preview-errors');
    errs.textContent = '';
    status.textContent = 'Checking Google Drive…';
    fetch('/drive/status', { credentials: 'same-origin' })
      .then(function (r) { return r.json(); })
      .then(function (st) {
        if (!st.enabled) { errs.textContent = 'Google Drive is not configured for your team.'; status.textContent = ''; return; }
        if (!st.authenticated) {
          status.textContent = '';
          errs.textContent = 'Google Drive is disconnected. Download the program instead.';
          return;
        }
        driveUpload(token);
      })
      .catch(function (e) { errs.textContent = 'Drive check failed: ' + e; status.textContent = ''; });
  }

  function driveUpload(token) {
    var status = $('#gen-status'), errs = $('#preview-errors'), btn = $('#btn-do');
    status.textContent = 'Uploading to Google Drive…';
    btn.disabled = true;
    // POST as JSON so require_auth returns 401 (not an HTML redirect) if still unauthed.
    fetch('/drive/upload/' + token, {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' }, body: '{}'
    })
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (res) {
        btn.disabled = false;
        if (res.ok && res.j.success) { status.textContent = res.j.message || 'Saved to Google Drive.'; }
        else { errs.textContent = (res.j && res.j.message) || 'Drive upload failed.'; status.textContent = ''; }
      })
      .catch(function (e) { btn.disabled = false; errs.textContent = 'Drive upload failed: ' + e; status.textContent = ''; });
  }

  function bindFinalAction() {
    $('#btn-do').addEventListener('click', function () { if (!this.disabled) performAction(state.saveAction); });
    $('#btn-do-caret').addEventListener('click', function (e) {
      e.stopPropagation();
      var m = $('#do-menu'); m.hidden = !m.hidden;
    });
    $('#do-menu').addEventListener('click', function (e) {
      var li = e.target.closest('li[data-action]');
      if (li) chooseAction(li.getAttribute('data-action'));
    });
    document.addEventListener('click', function (e) {
      if (!e.target.closest('#final-action')) $('#do-menu').hidden = true;
    });
  }

  /* ----------------------------------------------------------------- init */
  // Each feature belongs to the original DXF, independent of its sheet placement.
  var activePart;
  let lastMill = 'main';
  try {
    if (localStorage.getItem('baywatch.endmill') === 'detail') lastMill = 'detail';
  } catch {} // Embedded panels may restrict storage.
  function chooseOperation(feature, op) {
    if (feature.operation === op) return;
    feature.operation = op;
    const holeTool = feature.holeTool || 'drill';
    feature.tool = op === 'hole' ? holeTool : op === 'none' ? null : lastMill;
  }

  const toolOrder = ['drill', 'main', 'detail'];
  const toolLabels = {main: '.25″', detail: '.125″', drill: '.201″ drill'};

  function renderToolOrder() {
    const row = $('#tool-order');
    const used = new Set(state.parts.flatMap(p => p.features.filter(f => f.operation !== 'none').map(f => f.tool)));
    const visible = toolOrder.filter(t => used.has(t));
    if (row.dataset.order === visible.join()) return;
    row.dataset.order = visible.join();
    row.replaceChildren();
    row.parentElement.style.visibility = visible.length ? '' : 'hidden';
    for (const tool of visible) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.dataset.tool = tool;
      chip.textContent = toolLabels[tool];
      chip.setAttribute('aria-label', toolLabels[tool] + ', ' + (visible.indexOf(tool) + 1) + ' of ' + visible.length + '. Use left or right to reorder.');
      row.append(chip);
      if (visible.length === 1) { chip.disabled = true; continue; }
      function move(index) {
        if (index < 0 || index >= visible.length) return;
        const target = toolOrder.indexOf(visible[index]);
        toolOrder.splice(toolOrder.indexOf(tool), 1);
        toolOrder.splice(target, 0, tool);
        renderToolOrder();
      }
      chip.onkeydown = e => {
        if (!['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
        e.preventDefault();
        move(visible.indexOf(tool) + (e.key === 'ArrowLeft' ? -1 : 1));
        row.querySelector('[data-tool="' + tool + '"]').focus();
      };
      chip.onpointerdown = e => {
        if (e.button !== 0 || !e.isPrimary) return;
        chip.setPointerCapture(e.pointerId);
        chip.classList.add('dragging');
        const chips = Array.from(row.children);
        const start = chip.getBoundingClientRect();
        const centers = chips.map(el => {
          const rect = el.getBoundingClientRect();
          return rect.left + rect.width / 2;
        });
        const slot = document.createElement('div');
        slot.className = 'drop-slot';
        slot.style.width = start.width + 'px';
        row.append(slot);
        const gap = parseFloat(getComputedStyle(row).columnGap);
        const from = chips.indexOf(chip);
        const widths = chips.map(el => el.getBoundingClientRect().width);
        function preview(event) {
          const distances = centers.map(x => Math.abs(event.clientX - x));
          const target = distances.indexOf(Math.min(...distances));
          let left = start.left - row.getBoundingClientRect().left;
          chips.forEach((el, index) => {
            if (el === chip) return;
            const direction = from < index && index <= target ? -1 :
              target <= index && index < from ? 1 : 0;
            left -= direction * (widths[index] + gap);
            el.style.transform = 'translateX(' + (direction * (start.width + gap)) + 'px)';
          });
          slot.style.left = left + 'px';
          chip.style.transform = 'translate(' + (event.clientX - e.clientX) + 'px, -9px)';
          return target;
        }
        preview(e);
        chip.onpointermove = preview;
        chip.onpointerup = event => move(preview(event));
        chip.onlostpointercapture = () => {
          slot.remove();
          for (const el of chips) el.style.transform = '';
          chip.classList.remove('dragging');
          chip.onpointermove = chip.onpointerup = null;
        };
      };
    }
  }

  function renderToolpaths(part = activePart, selected = new Set()) {
    activePart = state.parts.includes(part) ? part : state.parts[0];
    part = activePart;
    const picker = $('#part-picker'), drawing = $('#feature-drawing'), list = $('#feature-list');
    list.scrollTop = 0;
    picker.replaceChildren();
    drawing.replaceChildren();
    list.replaceChildren();
    showStepError('toolpaths', '');
    function button(parent, text, action, pressed) {
      const el = document.createElement('button');
      el.type = 'button';
      el.textContent = text;
      el.setAttribute('aria-pressed', String(pressed));
      el.onclick = action;
      parent.append(el);
      return el;
    }
    state.parts.forEach((p, i) => button(picker, (i + 1) + ' · ' + p.name, () => renderToolpaths(p), p === part));
    const unit = state.thicknessUnit, factor = unit === 'mm' ? 25.4 : 1;
    const format = inches => Number((inches * factor).toFixed(6));
    const pad = Math.max(part.width, part.height) * .08;
    drawing.setAttribute('viewBox', [-pad, -pad, part.width + 2 * pad, part.height + 2 * pad].join(' '));
    const selector = $('#select-cuts');
    selector.innerHTML = '<span>Select all</span>';
    const groups = new Map();
    const indicesOf = op => part.features.flatMap((f, i) => f.operation === op ? [i] : []);
    // The selection counts as "all holes/contours/pockets" when it is exactly that set.
    const group = selected.size ? ['hole', 'contour', 'pocket'].find(op => {
      const all = indicesOf(op);
      return all.length === selected.size && all.every(i => selected.has(i));
    }) || null : null;
    for (const [op, title] of [['hole', 'Holes'], ['contour', 'Contours'], ['pocket', 'Pockets']]) {
      const el = button(selector, title,
        () => renderToolpaths(part, group === op ? new Set() : new Set(indicesOf(op))), group === op);
      el.className = 'btn small';
      el.setAttribute('aria-label', 'Select all ' + title.toLowerCase());
      el.disabled = !part.features.some(f => f.operation === op);
      groups.set(op, title);
    }
    const n = part.features.filter(f => f.operation !== 'none').length;
    $('#cut-count').textContent = selected.size > 1 ? selected.size + ' selected' :
      n + ' of ' + part.features.length + ' assigned';
    renderToolOrder();
    function bulk(enable) {
      part.features.forEach(f => {
        f.operation = enable ? f.suggested : 'none';
        f.tool = enable ? f.suggestedTool : null;
        f.depth = f.cadDepths ? 'cad' : null;
      });
      renderToolpaths(part);
    }
    $('#auto-cuts').onclick = () => bulk(true);
    $('#clear-cuts').onclick = () => bulk(false);
    const markers = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    markers.classList.add('bore-markers');
    const tabMarkers = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    tabMarkers.classList.add('tab-markers');
    let holeIndex = 0, pocketIndex = 0;
    const modified = event => event.ctrlKey || event.shiftKey || event.metaKey;
    const views = part.features.map((feature, index) => {
      const outer = feature.id === 'outer';
      const hole = feature.id.startsWith('h') ? part.holes[holeIndex++] : null;
      const shape = document.createElementNS('http://www.w3.org/2000/svg', hole ? 'circle' : 'path');
      let ring;
      if (hole) {
        ring = Array.from({length: 64}, (_, i) => [hole.cx + hole.r * Math.cos(i * Math.PI / 32),
                                                   hole.cy + hole.r * Math.sin(i * Math.PI / 32)]);
        shape.setAttribute('cx', hole.cx);
        shape.setAttribute('cy', part.height - hole.cy);
        shape.setAttribute('r', hole.r);
      } else {
        ring = outer ? part.outline : part.inner[pocketIndex++];
        shape.setAttribute('d', 'M' + ring.map(([x,y]) => x + ',' + (part.height-y)).join('L') + 'Z');
      }
      shape.setAttribute('vector-effect', 'non-scaling-stroke');
      if (outer) drawing.prepend(shape);
      else drawing.append(shape);
      const bore = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      bore.setAttribute('cx', feature.center[0]);
      bore.setAttribute('cy', part.height - feature.center[1]);
      bore.setAttribute('vector-effect', 'non-scaling-stroke');
      const label = 'Region ' + (index + 1) + (hole ? ' · Ø ' + format(hole.r * 2) + ' ' + unit : '');
      function paint() {
        shape.classList.toggle('enabled', feature.operation !== 'none');
        if (feature.operation === 'hole') {
          bore.setAttribute('r', {drill: .201, main: .25, detail: .125}[feature.tool] / 2);
          if (!bore.parentNode) markers.append(bore);
        } else bore.remove();
      }
      // Manual tabs: while this is the only selected contour, a click drops a tab on the
      // nearest point of its line and clicking a tab removes it. Points are in part
      // drawing coordinates; the server moves them with the part's placement.
      const placing = () => selected.size === 1 && selected.has(index) && feature.operation === 'contour' &&
        Array.isArray(feature.tabs);
      shape.onclick = event => {
        if (!placing() || modified(event)) return selectRegion(index, event);
        const point = drawing.createSVGPoint();
        point.x = event.clientX;
        point.y = event.clientY;
        const local = point.matrixTransform(drawing.getScreenCTM().inverse());
        feature.tabs = feature.tabs.concat([nearestOnRing(ring, [local.x, part.height - local.y])]);
        renderToolpaths(part, selected);
      };
      if (feature.operation === 'contour' && Array.isArray(feature.tabs)) {
        feature.tabs.forEach((t, k) => {
          const tab = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
          tab.setAttribute('cx', t[0]);
          tab.setAttribute('cy', part.height - t[1]);
          tab.setAttribute('r', Math.max(part.width, part.height) * .012);
          tab.setAttribute('vector-effect', 'non-scaling-stroke');
          tab.classList.toggle('selected', selected.has(index));
          tab.onclick = event => {
            event.stopPropagation();
            if (!placing()) return selectRegion(index, event);
            feature.tabs = feature.tabs.filter((_, j) => j !== k);
            renderToolpaths(part, selected);
          };
          tabMarkers.append(tab);
        });
      }
      paint();
      shape.classList.toggle('selected', selected.has(index));
      bore.classList.toggle('selected', selected.has(index));
      return {feature, index, label, paint};
    });
    drawing.append(markers, tabMarkers);

    function selectRegion(index, event) {
      const next = modified(event) ? new Set(selected) : new Set();
      if (selected.has(index) && (modified(event) || selected.size === 1)) next.delete(index);
      else next.add(index);
      renderToolpaths(part, next);
    }
    function clearSelection() {
      if (selected.size) renderToolpaths(part);
    }
    drawing.onclick = event => {
      if (event.target === drawing) clearSelection();
    };
    list.onclick = event => {
      if (event.target === list) clearSelection();
    };
    list.onkeydown = event => {
      if (event.key === 'Escape') clearSelection();
    };
    function editor(targets) {
      const first = targets[0].feature;
      const multi = targets.length > 1;
      const noun = group ? (multi ? groups.get(group).toLowerCase() : group) : 'regions';
      const label = multi || group ? 'Editing ' + targets.length + ' ' + noun : targets[0].label;
      const row = document.createElement('div');
      row.className = 'feature-row selected';
      row.innerHTML = '<div class="group-heading"><strong></strong></div><div class="operation"></div><div class="side"></div><div class="tabs"></div><div class="tool-choice"></div><div class="depth"></div>';
      row.querySelector('strong').textContent = label;
      list.append(row);
      const done = document.createElement('button');
      done.textContent = 'Done';
      done.onclick = () => renderToolpaths(part);
      row.firstChild.append(done);
      function shared(key) {
        return targets.every(v => v.feature[key] === first[key]) ? first[key] : undefined;
      }
      const valid = () => targets.every(v => validDepth(v.feature));
      function setDepth(value) {
        for (const v of targets) {
          if (v.feature.operation !== 'none') v.feature.depth = value;
        }
      }
      const ops = row.querySelector('.operation'), depth = row.querySelector('.depth');
      const tools = row.querySelector('.tool-choice');
      // Contour side: the outline defaults to Outside, every other region to Inside.
      const sides = row.querySelector('.side');
      sides.setAttribute('role', 'group');
      sides.setAttribute('aria-label', label + ' contour side');
      const sideOf = f => f.side || (f.id === 'outer' ? 'outside' : 'inside');
      const tabs = row.querySelector('.tabs');
      tabs.setAttribute('role', 'group');
      tabs.setAttribute('aria-label', label + ' tabs');
      const tabMode = f => Array.isArray(f.tabs) ? 'manual' : f.tabs || 'auto';
      const tabHint = document.createElement('span');
      tabHint.className = 'hint';
      for (const [key, name] of [['auto', 'Auto tabs'], ['none', 'No tabs'], ['manual', 'Place tabs']]) {
        button(tabs, name, () => {
          for (const v of targets) {
            if (key !== 'manual') v.feature.tabs = key;
            else if (!Array.isArray(v.feature.tabs)) v.feature.tabs = [];
          }
          renderToolpaths(part, selected);
        }, false).value = key;
      }
      tabs.append(tabHint);
      for (const [key, name] of [['inside', 'Inside'], ['outside', 'Outside']]) {
        button(sides, name, () => {
          for (const v of targets) v.feature.side = key;
          sync();
        }, false).value = key;
      }
      tools.setAttribute('role', 'group');
      tools.setAttribute('aria-label', label + ' tool');
      for (const [key, name] of [['detail', '.125″ endmill'], ['main', '.25″ endmill'], ['drill', '.201″ drill']]) {
        const toolButton = button(tools, name, () => {
          for (const v of targets) {
            if (v.feature.operation !== 'none') v.feature.tool = key;
          }
          if (key !== 'drill') {
            lastMill = key;
            try { localStorage.setItem('baywatch.endmill', key); } catch {}
          }
          renderToolOrder();
          sync();
        }, false);
        toolButton.value = key;
      }
      const mixed = document.createElement('span');
      mixed.className = 'hint';
      mixed.textContent = 'Mixed tools';
      tools.after(mixed);
      const field = document.createElement('input');
      field.type = 'text';
      field.inputMode = 'decimal';
      field.placeholder = unit;
      field.setAttribute('aria-label', label + ' depth in ' + unit);
      const initial = shared('depth');
      field.value = typeof initial === 'number' ? format(initial) : '';
      if (initial === undefined) field.placeholder = 'Mixed';
      field.oninput = () => {
        setDepth(parseLength(field.value, unit) || 0);
        sync();
        field.classList.toggle('invalid', !valid());
        if (valid()) showStepError('toolpaths', '');
      };
      const through = button(depth, 'Through', () => {
        setDepth(null);
        field.placeholder = unit;
        field.value = '';
        field.classList.remove('invalid');
        sync();
      }, false);
      // 2.5D parts: step each region down to the floor heights recognized in Onshape.
      const fromCad = targets.every(v => v.feature.cadDepths);
      const cad = button(depth, 'From CAD', () => {
        setDepth('cad');
        field.classList.remove('invalid');
        sync();
      }, false);
      cad.hidden = !fromCad;
      depth.prepend(cad);
      const custom = button(depth, 'Depth', () => {
        if (typeof shared('depth') !== 'number') setDepth(0);
        sync();
        field.focus();
      }, false);
      const suffix = document.createElement('span');
      suffix.textContent = unit;
      const levels = document.createElement('span');
      levels.className = 'hint';
      depth.append(field, suffix, levels);
      function sync() {
        for (const v of targets) v.paint();
        const op = shared('operation');
        tools.hidden = depth.hidden = targets.every(v => v.feature.operation === 'none');
        sides.hidden = tabs.hidden = op !== 'contour';
        const mode = targets.every(v => tabMode(v.feature) === tabMode(first)) ? tabMode(first) : undefined;
        for (const el of tabs.querySelectorAll('button')) el.setAttribute('aria-pressed', String(mode === el.value));
        tabHint.hidden = mode !== 'manual';
        tabHint.textContent = mode !== 'manual' ? ''
          : targets.length > 1 ? 'Select one region to place its tabs.'
          : first.tabs.length ? first.tabs.length + ' placed. Click the region to add a tab, or a tab to remove it.'
          : 'Click the region to add a tab. With none placed, it cuts free.';
        const side = targets.every(v => sideOf(v.feature) === sideOf(first)) ? sideOf(first) : undefined;
        for (const el of sides.children) el.setAttribute('aria-pressed', String(side === el.value));
        const tool = shared('tool'), value = shared('depth');
        if (document.activeElement !== field) {
          field.value = typeof value === 'number' ? format(value) : '';
          field.classList.toggle('invalid', !valid());
        }
        mixed.hidden = tool !== undefined;
        for (const el of tools.children) {
          el.hidden = el.value === 'drill' && op !== 'hole';
          el.setAttribute('aria-pressed', String(tool === el.value));
        }
        suffix.hidden = field.hidden = typeof value !== 'number';
        through.setAttribute('aria-pressed', String(value === null));
        cad.setAttribute('aria-pressed', String(value === 'cad'));
        custom.setAttribute('aria-pressed', String(typeof value === 'number'));
        levels.hidden = value !== 'cad' || targets.length !== 1;
        if (!levels.hidden) {
          const steps = first.cadDepths.map(d => d === null ? 'Through' : (d * factor).toFixed(4) + ' ' + unit);
          levels.textContent = steps.length ? steps.join(' → ') : 'Nothing below the top face';
        }
        for (const el of ops.children) el.setAttribute('aria-pressed', String(op === el.value));
      }
      // Only offer operations every selected region supports.
      first.options.filter(op => targets.every(v => v.feature.options.includes(op))).forEach(op => {
        const el = button(ops, op[0].toUpperCase() + op.slice(1), () => {
          if (targets.every(v => v.feature.operation === op)) return;
          for (const v of targets) chooseOperation(v.feature, op);
          // Keep the same regions selected after changing their type.
          renderToolpaths(part, selected);
        }, false);
        el.value = op;
      });
      sync();
    }
    if (selected.size) {
      editor([...selected].sort((a, b) => a - b).map(i => views[i]));
    } else {
      const hint = document.createElement('p');
      hint.className = 'hint feature-hint';
      hint.textContent = 'Select regions in the drawing to edit their cuts. Shift- or Ctrl-click to select several.';
      list.append(hint);
    }
  }

  function nearestOnRing(ring, [px, py]) {
    let best = ring[0], bestDist = Infinity;
    ring.forEach((a, i) => {
      const b = ring[(i + 1) % ring.length];
      const dx = b[0] - a[0], dy = b[1] - a[1], len = dx * dx + dy * dy;
      const t = len ? Math.max(0, Math.min(1, ((px - a[0]) * dx + (py - a[1]) * dy) / len)) : 0;
      const q = [a[0] + t * dx, a[1] + t * dy];
      const d = (q[0] - px) ** 2 + (q[1] - py) ** 2;
      if (d < bestDist) { best = q; bestDist = d; }
    });
    return [Number(best[0].toFixed(5)), Number(best[1].toFixed(5))];
  }

  function validDepth(f) {
    return f.depth == null || (f.depth === 'cad' && !!f.cadDepths) || (f.depth >= .0001 && f.depth <= state.thickness - .0001);
  }

  function validateCuts() {
    for (const part of state.parts) {
      const enabled = part.features.filter(f => f.operation !== 'none');
      const invalid = enabled.find(f => !validDepth(f));
      if (!enabled.length || invalid) {
        renderToolpaths(part, invalid ? new Set([part.features.indexOf(invalid)]) : new Set());
        showStepError('toolpaths', part.name + (invalid
          ? ' — Enter a positive depth less than the stock thickness or choose Through.'
          : ' — Select at least one cut.'));
        if (invalid) {
          $('#feature-list input').classList.add('invalid');
        }
        return false;
      }
    }
    return true;
  }

  var machineRevision, machineRequest = 0;
  function setupSettingsTabs() {
    const list = $('#settings-tabs'), form = $('#machine-form');
    const panels = [...form.querySelectorAll('fieldset'), $('#receiver-settings'), $('#onshape-settings')];
    function select(index) {
      panels.forEach((panel,i) => {
        panel.hidden = i !== index;
        list.children[i].setAttribute('aria-selected', String(i === index));
        list.children[i].tabIndex = i === index ? 0 : -1;
      });
      form.hidden = !form.contains(panels[index]);
      if (!$('#receiver-settings').hidden) refreshReceiver();
      else $('#cnc-code').textContent = '';
    }
    panels.forEach((panel,i) => {
      panel.id ||= 'settings-panel-'+i;
      panel.setAttribute('role','tabpanel');
      const tab = document.createElement('button');
      tab.id = 'settings-tab-'+i;
      tab.type = 'button';
      tab.textContent = panel.querySelector('legend,h3').textContent;
      tab.setAttribute('role','tab');
      tab.setAttribute('aria-controls',panel.id);
      panel.setAttribute('aria-labelledby',tab.id);
      tab.onclick = () => select(i);
      tab.onkeydown = event => {
        const n = panels.length;
        const next = {ArrowUp:(i+n-1)%n,ArrowDown:(i+1)%n,Home:0,End:n-1}[event.key];
        if (next === undefined) return;
        event.preventDefault();
        select(next);
        list.children[next].focus();
      };
      list.append(tab);
    });
    select(0);
    setInterval(() => {
      if (state.step === 'settings' && !document.hidden && !$('#receiver-settings').hidden) refreshReceiver();
    }, 5000);
  }

  async function refreshReceiver() {
    const status = $('#receiver-status');
    try {
      const res = await fetch('/api/cnc/status', {cache:'no-store'});
      if (!res.ok) throw new Error();
      const data = await res.json();
      const history = $('#cnc-history');
      history.replaceChildren(...data.jobs.map(job => {
        const item = document.createElement('li');
        const name = (job.folder ? job.folder+' / ' : '')+job.name.slice(0,-3)+'-'+job.id.slice(0,8)+'.nc';
        const time = new Date(job.delivered || job.created).toLocaleString([], {dateStyle:'medium',timeStyle:'short'});
        item.textContent = (job.delivered ? 'Delivered' : 'Queued')+' · '+name+' · '+time;
        return item;
      }));
      if (!data.jobs.length) history.textContent = 'No deliveries yet.';
      status.textContent = !data.paired ? 'Not paired' : data.online ? 'Online' : 'Paired · Offline';
      $('#cnc-admin').hidden = !data.staff;
      $('#cnc-revoke').disabled = !data.paired;
      for (const action of ['pair','revoke']) $('#cnc-'+action).onclick = async () => {
        if (data.paired && !confirm(action === 'pair' ?
          'Pairing a new receiver will replace the current one and transfer pending jobs.' :
          'Disconnect the receiver? Pending jobs will remain queued.')) return;
        const output = $('#cnc-code');
        try {
          const response = await fetch('/api/cnc/'+action,{method:'POST'});
          if (!response.ok) throw new Error();
          const result = await response.json();
          output.textContent = result.code || 'Receiver disconnected.';
          await refreshReceiver();
        } catch { output.textContent = 'Could not update receiver access. Try again.'; }
      };
    } catch {
      status.textContent = 'Receiver status unavailable.';
      $('#cnc-admin').hidden = true;
    }
  }

  async function loadMachine(update) {
    const token = ++machineRequest;
    const form = $('#machine-form'), status = $('#machine-status');
    const submit = form.querySelector('button');
    form.querySelectorAll('fieldset').forEach(el => el.disabled = true);
    submit.disabled = true;
    status.textContent = update ? 'Saving…' : 'Loading…';
    try {
      const response = await fetch('/api/machine', update ? {
        method: 'PUT', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(update)
      } : {cache: 'no-store'});
      const data = await response.json();
      if (token !== machineRequest) return;
      if (!response.ok) throw new Error(data.error || 'Settings unavailable.');
      machineRevision = data.revision;
      for (const [key, value] of Object.entries(data.values)) {
        const input = form.elements[key];
        if (input.type === 'checkbox') input.checked = Boolean(value);
        else input.value = value;
      }
      submit.hidden = !data.editable;
      status.textContent = !data.editable ? 'Captains, mentors and coaches can edit these settings.'
        : update ? 'Saved for the team.' : '';
      if (!data.editable) return;
    } catch (error) {
      if (token !== machineRequest) return;
      status.textContent = error.message;
      if (!update) return;
    }
    form.querySelectorAll('fieldset').forEach(el => el.disabled = false);
    submit.disabled = false;
  }

  function saveMachine(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const invalid = form.querySelector('input:invalid');
    if (invalid) {
      $('#machine-status').textContent = 'Enter a value from ' + invalid.min + ' to ' + invalid.max + ' in increments of ' + invalid.step + '.';
      document.getElementById(invalid.closest('fieldset').getAttribute('aria-labelledby')).click();
      const panel = invalid.closest('details');
      if (panel) panel.open = true;
      invalid.focus();
      return;
    }
    const values = Object.fromEntries(Array.from(new FormData(form), ([key, val]) => [key, Number(val)]));
    for (const box of form.querySelectorAll('input[type=checkbox]')) values[box.name] = Number(box.checked);
    loadMachine({revision: machineRevision, values});
  }

  function bindNav() {
    $('#btn-next').addEventListener('click', function () {
      var order = steps();
      var idx = order.indexOf(state.step);
      if (idx < order.length - 1 && canLeave(state.step)) {
        gotoStep(order[idx + 1]);
      }
    });
    $('#machine-link').onclick = event => {
      event.preventDefault();
      if (state.step !== 'settings') gotoStep('settings');
    };
    setupSettingsTabs();
    $('#machine-form').onsubmit = saveMachine;
    $('#machine-form').oninput = event => {
      const input = event.target;
      const tool = input.closest('.cut-tool');
      if (tool && input.type === 'number') tool.querySelector('[type=checkbox]').checked = false;
    };
    $('#btn-back').addEventListener('click', function () {
      if (state.step === 'settings') {
        if (state.source === 'upload' && history.state.fromJob) history.back();
        else if (state.source === 'upload' && !new URLSearchParams(location.search).has('project')) location.assign('/');
        else gotoStep(beforeSettings);
        return;
      }
      var order = steps();
      var idx = order.indexOf(state.step);
      if (idx > 0) gotoStep(order[idx - 1]);
    });

  }


  /* --------------------------------------------------------- undo / redo */
  const PROJECT_FIELDS = ['material','thickness','thicknessUnit','tab_spacing','origin','originAnchor','stock','parts'];
  function projectSnapshot() {
    return { ...Object.fromEntries(PROJECT_FIELDS.map(key => [key,state[key]])), toolOrder: [...toolOrder] };
  }
  function restoreProject(data) {
    for (const key of PROJECT_FIELDS) if (Object.hasOwn(data,key)) state[key] = data[key];
    if (data.toolOrder) toolOrder.splice(0,toolOrder.length,...data.toolOrder);
    partSeq = Math.max(0,...state.parts.map(p => p.id));
    for (const input of $all('#f-material input')) input.checked = input.value === state.material;
    renderThickness();
    renderParts();
  }

  // Snapshot history of the project state, recorded after each user interaction.
  // Parts carry File objects, so entries are structured clones; the JSON key
  // (files become {}) only detects changes.
  const UNDO_LIMIT = 100;
  let undoStack = [], redoStack = [], undoKey = null, undoTimer = null;
  function undoEntry() {
    const data = projectSnapshot();
    data.selectedIds = state.selectedIds;
    return { key: JSON.stringify(data), data: structuredClone(data) };
  }
  function resetUndo() {
    const entry = undoEntry();
    undoStack = [entry]; redoStack = []; undoKey = entry.key;
  }
  function checkpoint() {
    clearTimeout(undoTimer); undoTimer = null;
    const entry = undoEntry();
    if (entry.key === undoKey) return;
    undoStack.push(entry);
    if (undoStack.length > UNDO_LIMIT) undoStack.shift();
    redoStack = []; undoKey = entry.key;
  }
  function scheduleCheckpoint() {
    clearTimeout(undoTimer);
    undoTimer = setTimeout(checkpoint, 0);
  }
  function applyEntry(entry) {
    const data = structuredClone(entry.data);
    restoreProject(data);
    state.selectedIds = data.selectedIds.filter(id => state.parts.some(p => p.id === id));
    undoKey = entry.key;
    if (state.step === 'layout') drawLayout();
    if (state.step === 'toolpaths') renderToolpaths();
    if (state.step === 'preview') gotoStep('preview', true);
  }
  function undo() {
    checkpoint();   // keep any edit not yet recorded
    if (undoStack.length < 2) return;
    redoStack.push(undoStack.pop());
    applyEntry(undoStack[undoStack.length - 1]);
  }
  function redo() {
    checkpoint();
    if (!redoStack.length) return;
    const entry = redoStack.pop();
    undoStack.push(entry);
    applyEntry(entry);
  }
  function bindUndo() {
    resetUndo();
    for (const type of ['pointerup','change','keyup','drop']) document.addEventListener(type, scheduleCheckpoint, true);
    // Catch async changes (e.g. DXF parsing) that finish after the interaction.
    // Skip mid-drag and mid-typing so those record once, when they end.
    let pressed = false;
    document.addEventListener('pointerdown', () => { pressed = true; }, true);
    document.addEventListener('pointerup', () => { pressed = false; }, true);
    document.addEventListener('pointercancel', () => { pressed = false; }, true);
    setInterval(() => {
      const a = document.activeElement;
      if (pressed || undoTimer || (a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA'))) return;
      checkpoint();
    }, 1000);
    document.addEventListener('keydown', e => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const key = e.key.toLowerCase();
      const isUndo = key === 'z' && !e.shiftKey;
      const isRedo = key === 'y' || (key === 'z' && e.shiftKey);
      if (!isUndo && !isRedo) return;
      // Text fields keep the browser's own undo.
      const t = e.target;
      if (t && (t.isContentEditable || t.tagName === 'TEXTAREA' ||
        (t.tagName === 'INPUT' && !/^(checkbox|radio|button|submit|range|color|file)$/.test(t.type)))) return;
      if (state.step === 'settings') return;
      e.preventDefault();
      if (isUndo) undo(); else redo();
    });
  }


  function init() {
    if (state.source === 'onshape' && !CFG.authenticated) return;
    if (DEBUG) { $('#debug-overlay').hidden = false; }
    window.PenguinCAM.debug = dbg; // let the Onshape adapter log into the debug overlay
    // Expose the live mode so the Onshape panel adapter can request a 2.5D
    // (multi-layer) export instead of a flat one when the user picked 2.5D.
    window.PenguinCAM.getMode = function () { return state.mode; };
    bindSetup();
    bindParts();
    bindLayout();
    bindNav();
    bindFinalAction();
    // Best-effort live theme sync: apply if Onshape posts a theme update while open.
    // (The load-time theme is already set server-side from the ?theme= URL param.)
    window.addEventListener('message', function (e) {
      var d = e.data;
      if (d && typeof d === 'object' && (d.theme === 'light' || d.theme === 'dark')) applyTheme(d.theme);
    });
    var firstPage = 'setup';
    var requestedPage = location.pathname.replace(/^\//, '');
    if (state.source === 'upload') {
      // Reopen saved jobs on Setup before entering the other editing steps.
      firstPage = location.pathname === '/settings' ? 'settings' : 'setup';
      history.replaceState({ step: firstPage }, '', pageUrl(firstPage));
      window.addEventListener('popstate', function (event) {
        var target = event.state && event.state.step;
        navigateTo(target, true);
        // A deleted part or invalid placement can make an old Forward entry invalid.
        if (state.step !== target) history.replaceState({ step: state.step }, '', pageUrl(state.step));
      });
      establishUploadSession();
    }
    gotoStep(firstPage, true);
    bindUndo();
    if (state.source === 'upload' && firstPage !== 'settings' && $('#library')) {
      window.teamProjects({
        preview: () => state.lastResponse,
        snapshot: projectSnapshot,
        restore: data => {
          restoreProject(data);
          resetUndo();
          // A refresh keeps its page once the project is loaded, if the job can reach it.
          // Wait until the project editor is shown so the preview can size its viewport.
          if (steps().includes(requestedPage) && requestedPage !== state.step) setTimeout(() => {
            navigateTo(requestedPage, true);
            history.replaceState({ step: state.step }, '', pageUrl(state.step));
          });
        }
      });
    }
    dbg('init', { source: state.source, authed: CFG.authenticated, theme: CFG.theme });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
