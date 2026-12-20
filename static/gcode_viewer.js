/* Self-contained 3D G-code toolpath viewer with playback.
 *
 * Arc tessellation, coordinate mapping gcode (x,y,z) -> THREE (x, z, -y) with
 * gcode-Z as the up axis, stock box, tool, white-completed / orange-upcoming
 * toolpath, scrubber + playback, packaged as a reusable module with no coupling
 * to a specific page. The wizard uses it.
 *
 * Usage:
 *   var v = new GcodeViewer({ canvas, container, scrubber, scrubberLabel,
 *                             scrubberOp, playButton, restartButton, previous, next, end, speedSelect,
 *                             resetButton, emptyState });
 *   v.load(gcodeText, { stockWidth, stockHeight, stockDepth, toolDiameter });
 * Requires THREE and THREE.OrbitControls to be loaded first.
 */
(function () {
  'use strict';

  function GcodeViewer(els) {
    this.els = els;
    this.moves = [];
    this.completedLine = null;
    this.upcomingLine = null;
    this.toolMesh = null;
    this.stockHeight = 0;
    this.isPlaying = false;
    this.index = 0;
    this.speed = 40;
    this._initScene();
    this._bindControls();
  }

  GcodeViewer.prototype._initScene = function () {
    var canvas = this.els.canvas;
    var container = this.els.container || canvas.parentElement;
    this.container = container;

    var w = container.clientWidth || 600;
    var h = container.clientHeight || 400;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(this._themeColors().bg);

    this.camera = new THREE.PerspectiveCamera(45, w / h, 0.1, 1000);
    this.camera.position.set(10, 10, 10);
    this.camera.lookAt(0, 0, 0);

    this.renderer = new THREE.WebGLRenderer({ canvas: canvas, antialias: true });
    this.renderer.setSize(w, h);
    this.renderer.setPixelRatio(window.devicePixelRatio);

    this.scene.add(new THREE.AmbientLight(0xffffff, 0.6));
    var dir = new THREE.DirectionalLight(0xffffff, 0.8);
    dir.position.set(5, 10, 7.5);
    this.scene.add(dir);

    this.controls = new THREE.OrbitControls(this.camera, this.renderer.domElement);
    this.controls.target.set(0, 0, 0);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.1;
    this.controls.screenSpacePanning = false;
    this.controls.minDistance = 1;
    this.controls.maxDistance = 500;
    this.controls.maxPolarAngle = Math.PI;
    this.controls.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.ROTATE };
    this.controls.update();

    this.optimalCam = { x: 10, y: 10, z: 10 };
    this.optimalLook = { x: 0, y: 0, z: 0 };

    var self = this;
    (function animate(now) {
      requestAnimationFrame(animate);
      if (self.isPlaying) {
        self.fraction += Math.min(100, now - self.lastFrame) * self.speed / 1000;
        self.lastFrame = now;
        var count = Math.floor(self.fraction);
        if (count > 0) {
          self.fraction -= count;
          self._update(Math.min(self.index + count, self.moves.length));
        }
      }
      if (self.controls) self.controls.update();
      self.renderer.render(self.scene, self.camera);
    })();

    window.addEventListener('resize', function () { self._resize(); });
  };

  GcodeViewer.prototype._resize = function () {
    var w = this.container.clientWidth || 600;
    var h = this.container.clientHeight || 400;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
  };

  // Keep the white completed path legible in both interface themes.
  GcodeViewer.prototype._themeColors = function () {
    return { bg: 0x000000, grid1: 0x242424, grid2: 0x171717 };
  };

  GcodeViewer.prototype.setTheme = function () {
    if (this.scene) this.scene.background = new THREE.Color(this._themeColors().bg);
  };

  GcodeViewer.prototype._bindControls = function () {
    var self = this, e = this.els;
    function seek(index) {
      self.pause();
      self._update(index);
    }
    e.scrubber.oninput = function () { seek(e.scrubber.valueAsNumber); };
    e.restartButton.onclick = function () { seek(0); };
    e.previous.onclick = function () { seek(self.index - 1); };
    e.next.onclick = function () { seek(self.index + 1); };
    e.end.onclick = function () { seek(self.moves.length); };
    e.playButton.onclick = function () {
      if (self.isPlaying) return self.pause();
      if (self.index === self.moves.length) seek(0);
      self.lastFrame = performance.now();
      self.fraction = 0;
      self._setPlaying(true);
    };
    e.speedSelect.onchange = function () { self.speed = Number(e.speedSelect.value); };
    if (e.resetButton) e.resetButton.addEventListener('click', function () { self.resetView(); });
  };

  /* ----------------------------------------------------------- parsing */
  GcodeViewer.prototype._parse = function (gcode) {
    var lines = gcode.split('\n');
    var moves = [], activeTool = null;
    var cx = 0, cy = 0, cz = 0;
    var b = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity, minZ: Infinity, maxZ: -Infinity };
    function track(x, y, z) {
      if (x < b.minX) b.minX = x; if (x > b.maxX) b.maxX = x;
      if (y < b.minY) b.minY = y; if (y > b.maxY) b.maxY = y;
      if (z < b.minZ) b.minZ = z; if (z > b.maxZ) b.maxZ = z;
    }
    for (var li = 0; li < lines.length; li++) {
      var t = lines[li].trim();
      if (!t || t.charAt(0) === '(' || t.charAt(0) === ';') continue;
      var change = t.match(/^M6\s+T(\d+)/);
      if (change) { activeTool = change[1]; continue; }
      var gm = t.match(/^(G[0-3])\b/);
      if (!gm) continue;
      var type = gm[1];
      var xm = t.match(/X(-?[\d.]+)/), ym = t.match(/Y(-?[\d.]+)/), zm = t.match(/Z(-?[\d.]+)/);
      var nx = xm ? parseFloat(xm[1]) : cx, ny = ym ? parseFloat(ym[1]) : cy, nz = zm ? parseFloat(zm[1]) : cz;

      if (type === 'G2' || type === 'G3') {
        var im = t.match(/I(-?[\d.]+)/), jm = t.match(/J(-?[\d.]+)/);
        if (im && jm) {
          var ai = parseFloat(im[1]), aj = parseFloat(jm[1]);
          var ccx = cx + ai, ccy = cy + aj;
          var sa = Math.atan2(cy - ccy, cx - ccx), ea = Math.atan2(ny - ccy, nx - ccx);
          var r = Math.sqrt(ai * ai + aj * aj);
          var sweep = ea - sa, cw = type === 'G2';
          if (cw) { if (sweep > 0) sweep -= 2 * Math.PI; if (Math.abs(sweep) < 0.001) sweep = -2 * Math.PI; }
          else { if (sweep < 0) sweep += 2 * Math.PI; if (Math.abs(sweep) < 0.001) sweep = 2 * Math.PI; }
          if (isNaN(r) || r <= 0 || isNaN(sweep)) continue;
          var sx = cx, sy = cy, sz = cz;
          var segs = Math.max(8, Math.ceil(Math.abs(sweep) * r * 10));
          var zStep = (nz - sz) / segs;
          for (var s = 0; s < segs; s++) {
            var tt = (s + 1) / segs;
            var ang = sa + sweep * tt;
            var px = ccx + r * Math.cos(ang), py = ccy + r * Math.sin(ang), pz = sz + zStep * (s + 1);
            if (isNaN(px) || isNaN(py) || isNaN(pz)) continue;
            moves.push({ tool: activeTool, type: type, from: { x: cx, y: cy, z: cz }, to: { x: px, y: py, z: pz }, line: t });
            cx = px; cy = py; cz = pz; track(cx, cy, cz);
          }
          continue;
        }
      }
      if (nx !== cx || ny !== cy || nz !== cz) {
        moves.push({ tool: activeTool, type: type, from: { x: cx, y: cy, z: cz }, to: { x: nx, y: ny, z: nz }, line: t });
        cx = nx; cy = ny; cz = nz; track(cx, cy, cz);
      }
    }
    return { moves: moves, bounds: b };
  };

  /* -------------------------------------------------------------- load */
  GcodeViewer.prototype.load = function (gcode, opts) {
    opts = opts || {};
    var parsed = this._parse(gcode);
    this.pause();
    this.scene.children.slice().forEach(function (child) {
      if (child.isLight) return;
      child.traverse(function (obj) {
        if (obj.geometry) obj.geometry.dispose();
        if (obj.material) {
          if (obj.material.map) obj.material.map.dispose();
          obj.material.dispose();
        }
      });
      this.scene.remove(child);
    }, this);
    this.moves = parsed.moves;
    if (!this.moves.length) {
      this.els.scrubberContainer.style.display = 'none';
      this.els.emptyState.style.display = 'flex';
      this.els.emptyState.textContent = 'No moves to preview';
      return;
    }
    var b = parsed.bounds;
    var maxX = b.maxX, maxY = b.maxY, maxZ = b.maxZ, minX = b.minX, minY = b.minY;
    this.completedLine = this.upcomingLine = this.toolMesh = null;

    var tc = this._themeColors();
    this.scene.background = new THREE.Color(tc.bg);
    // Stock box. Prefer explicit stock dims (multi-part sheet); fall back to toolpath extents.
    var stockW = opts.stockWidth || (maxX - minX);
    var stockD = opts.stockDepth || (maxY - minY);
    var stockH = opts.stockHeight || 0.25;
    var centerX = stockW / 2 - (opts.origin?.x || 0);
    var centerZ = (opts.origin?.y || 0) - stockD / 2;
    var maxDim = Math.max(stockW, stockD, maxZ);
    var gridSize = Math.max(maxDim * 1.3, 15);
    var grid = new THREE.GridHelper(gridSize, Math.ceil(gridSize), tc.grid1, tc.grid2);
    grid.position.set(centerX, 0, centerZ);
    this.scene.add(grid);
    this._addAxes(Math.max(maxDim, 5) * 0.6);
    var ms = Math.max(0.15, maxDim * 0.02);
    this.scene.add(new THREE.Mesh(new THREE.SphereGeometry(ms, 16, 16), new THREE.MeshBasicMaterial({ color: 0xffffff })));

    this.stockHeight = stockH;
    var stockGeo = new THREE.BoxGeometry(stockW, stockH, stockD);
    var stockMat = new THREE.MeshStandardMaterial({
      color: 0xe8f0ff, transparent: true, opacity: 0.15,
      metalness: 0.3, roughness: 0.7, side: THREE.DoubleSide, depthWrite: false
    });
    var stockMesh = new THREE.Mesh(stockGeo, stockMat);
    stockMesh.position.set(centerX, stockH / 2, centerZ);
    stockMesh.renderOrder = -1;
    this.scene.add(stockMesh);

    var toolDia = opts.toolDiameter || 0.157;
    var toolLen = Math.max(maxZ * 1.5, 1.0);
    this.toolMesh = new THREE.Mesh(
      new THREE.CylinderGeometry(toolDia / 2, toolDia / 2, toolLen, 16),
      new THREE.MeshStandardMaterial({ color: 0xc0c0c0, metalness: 0.8, roughness: 0.2, emissive: 0x404040 })
    );
    this.toolMesh.userData.diameter = toolDia;
    this.toolMesh.userData.toolLength = toolLen;
    this.scene.add(this.toolMesh);

    // Scrubber + controls.
    // Both lines share the same vertices. Seeking only changes draw ranges.
    var positions = new THREE.BufferAttribute(new Float32Array(3 * (this.moves.length + 1)), 3);
    var start = this.moves[0].from;
    positions.setXYZ(0, start.x, start.z || stockH + 0.5, -start.y);
    this.moves.forEach(function (move, i) {
      positions.setXYZ(i + 1, move.to.x, move.to.z, -move.to.y);
    });
    function path(color) {
      var geometry = new THREE.BufferGeometry().setAttribute('position', positions);
      return new THREE.Line(geometry, new THREE.LineBasicMaterial({color: color}));
    }
    this.upcomingLine = path(0xff6b00);
    this.completedLine = path(0xffffff);
    this.scene.add(this.upcomingLine, this.completedLine);
    this.els.scrubber.max = this.moves.length;
    this.els.scrubberContainer.style.display = 'block';
    if (this.els.emptyState) this.els.emptyState.style.display = 'none';

    this._update(0);

    // Frame the whole sheet even when the moves occupy only one corner.
    this._resize();
    var halfFov = Math.atan(Math.tan(this.camera.fov * Math.PI / 360) * Math.min(1, this.camera.aspect));
    var radius = Math.hypot(stockW, stockD, stockH) / 2;
    var offset = radius * 1.1 / (Math.sqrt(3) * Math.sin(halfFov));
    this.optimalLook = { x: centerX, y: stockH / 2, z: centerZ };
    this.camera.position.set(centerX + offset, stockH / 2 + offset, centerZ + offset);
    this.optimalCam = { x: this.camera.position.x, y: this.camera.position.y, z: this.camera.position.z };
    this.controls.target.set(this.optimalLook.x, this.optimalLook.y, this.optimalLook.z);
    this.controls.update();
  };

  /* ---------------------------------------------------------- playback */
  GcodeViewer.prototype._update = function (idx) {
    if (!this.moves.length) return;
    var e = this.els;
    this.index = idx;
    var move = this.moves[Math.max(0, idx - 1)];
    e.scrubber.value = idx;
    e.scrubber.style.setProperty('--progress', idx / this.moves.length * 100 + '%');
    e.scrubberLabel.textContent = 'Move ' + idx + ' of ' + this.moves.length;
    e.scrubber.setAttribute('aria-valuetext', e.scrubberLabel.textContent);
    e.scrubberOp.textContent = idx ? (move.type === 'G0' ? 'Rapid' : 'Cut') + ' · ' + move.line : 'Ready';
    e.previous.disabled = e.restartButton.disabled = idx === 0;
    e.next.disabled = e.end.disabled = idx === this.moves.length;
    if (idx === this.moves.length) this.pause();
    this.completedLine.geometry.setDrawRange(0, idx + 1);
    this.upcomingLine.geometry.setDrawRange(idx, this.moves.length - idx + 1);

    if (this.toolMesh) {
      var x, y, z;
      if (idx === 0) {
        x = move.from.x; y = move.from.y;
        z = (!move.from.z || move.from.z === 0) ? this.stockHeight + 0.5 : move.from.z;
      } else {
        x = move.to.x; y = move.to.y; z = move.to.z;
      }
      var diameter = (window.PenguinCAM.tools || {})[move.tool];
      var scale = diameter ? diameter / this.toolMesh.userData.diameter : 1;
      this.toolMesh.scale.set(scale, 1, scale);
      if (move.tool && e.scrubberOp) e.scrubberOp.textContent = 'T' + move.tool + ' · ' + e.scrubberOp.textContent;
      var tl = this.toolMesh.userData.toolLength;
      this.toolMesh.position.set(x, z + tl / 2, -y);
    }

  };

  GcodeViewer.prototype._setPlaying = function (playing) {
    this.isPlaying = playing;
    var button = this.els.playButton;
    button.classList.toggle('playing', playing);
    button.title = playing ? 'Pause' : 'Play';
    button.setAttribute('aria-label', button.title);
  };

  GcodeViewer.prototype.pause = function () {
    this._setPlaying(false);
  };

  GcodeViewer.prototype.resetView = function () {
    if (!this.controls) return;
    this.camera.position.set(this.optimalCam.x, this.optimalCam.y, this.optimalCam.z);
    this.controls.target.set(this.optimalLook.x, this.optimalLook.y, this.optimalLook.z);
    this.controls.update();
  };

  /* ------------------------------------------------------------- axes */
  // A billboard text label (canvas sprite) for an axis tip.
  GcodeViewer.prototype._axisSprite = function (text, hex) {
    var canvas = document.createElement('canvas');
    canvas.width = canvas.height = 64;
    var ctx = canvas.getContext('2d');
    ctx.fillStyle = hex;
    ctx.font = 'bold 48px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, 32, 34);
    var tex = new THREE.CanvasTexture(canvas);
    tex.needsUpdate = true;
    return new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false, depthWrite: false }));
  };

  // Draw labeled machine axes at the origin. The gcode->THREE remap is (x, z, -y), so
  // machine +X -> THREE (1,0,0), +Y -> THREE (0,0,-1), +Z -> THREE (0,1,0). Colors match
  // the 2D layout view: X red, Y white, Z blue. Y therefore points toward the part (into
  // the scene), not toward the camera as the old generic AxesHelper's blue Z did.
  GcodeViewer.prototype._addAxes = function (len) {
    var self = this;
    var lblScale = Math.max(len * 0.18, 0.5);
    [
      { dir: [1, 0, 0], color: 0xff0000, hex: '#ff0000', label: 'X' },
      { dir: [0, 0, -1], color: 0xffffff, hex: '#ffffff', label: 'Y' },
      { dir: [0, 1, 0], color: 0x2f81f7, hex: '#2f81f7', label: 'Z' },
    ].forEach(function (ax) {
      var end = new THREE.Vector3(ax.dir[0] * len, ax.dir[1] * len, ax.dir[2] * len);
      self.scene.add(new THREE.Line(
        new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, 0), end]),
        new THREE.LineBasicMaterial({ color: ax.color })));
      var spr = self._axisSprite(ax.label, ax.hex);
      spr.scale.set(lblScale, lblScale, lblScale);
      spr.position.copy(end.clone().multiplyScalar(1.12));
      self.scene.add(spr);
    });
  };

  window.GcodeViewer = GcodeViewer;
})();
