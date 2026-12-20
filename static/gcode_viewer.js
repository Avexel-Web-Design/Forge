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
    this.needsFrame = true;
    this.controls.addEventListener("change", () => { this.needsFrame = true; });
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
      if (!self.needsFrame || !container.clientHeight) return;
      self.needsFrame = false;
      if (self.axes) {
        const distance = self.camera.position.length();
        self.axes.scale.setScalar(distance * 38 / Math.max(1, container.clientHeight));
      }
      self.renderer.render(self.scene, self.camera);
    })();

    window.addEventListener('resize', function () { self._resize(); });
  };

  GcodeViewer.prototype._resize = function () {
    this.needsFrame = true;
    var w = this.container.clientWidth || 600;
    var h = this.container.clientHeight || 400;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
  };

  // Keep the white completed path legible in both interface themes.
  GcodeViewer.prototype._themeColors = function () {
    return { bg: 0x000000 };
  };

  GcodeViewer.prototype.setTheme = function () {
    if (this.scene) this.scene.background = new THREE.Color(this._themeColors().bg);
  };

  GcodeViewer.prototype._bindControls = function () {
    var self = this, e = this.els;
    for (const id of ['show-material', 'show-path']) {
      const button = document.getElementById(id);
      button.onclick = () => {
        button.setAttribute('aria-pressed', button.getAttribute('aria-pressed') !== 'true');
        self._layers();
      };
    }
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

  // Remaining material is a heightmap texture; the box is raymarched against
  // it in the fragment shader. Bilinear filtering plus partial coverage at
  // the cutter rim gives smooth walls instead of a per-vertex staircase.
  // Approximate real-world stock colors for the material preview.
  const MATERIAL_COLORS = {
    plywood: 0xc9a06a,
    aluminum: 0xb4b9be, aluminum_6061: 0xb4b9be, aluminum_tube: 0xb4b9be,
    polycarbonate: 0xbfd6e0, polycarb: 0xbfd6e0,
    srpp: 0xe8e8e8,
  };
  function materialColor(id) {
    id = String(id || '').toLowerCase();
    if (MATERIAL_COLORS[id]) return MATERIAL_COLORS[id];
    if (id.includes('alum')) return MATERIAL_COLORS.aluminum;
    if (id.includes('ply') || id.includes('wood')) return MATERIAL_COLORS.plywood;
    if (id.includes('poly')) return MATERIAL_COLORS.polycarbonate;
    return 0xa1a6ad;
  }

  function cutStock(width, depth, height, opts, moves) {
    const resolution = Math.min(400, Math.sqrt(6e6 / (width * depth)), 4096 / Math.max(width, depth));
    const nx = Math.max(2, Math.ceil(width * resolution));
    const ny = Math.max(2, Math.ceil(depth * resolution));
    const dx = width / nx, dy = depth / ny;
    const ox = opts.origin?.x || 0, oy = opts.origin?.y || 0;
    const data = new Uint8Array(nx * ny).fill(255);
    const texture = new THREE.DataTexture(data, nx, ny, THREE.LuminanceFormat || THREE.RedFormat, THREE.UnsignedByteType);
    texture.unpackAlignment = 1;
    texture.magFilter = texture.minFilter = THREE.LinearFilter;
    texture.generateMipmaps = false;
    texture.needsUpdate = true;
    const geo = new THREE.BoxGeometry(width, height, depth);
    geo.translate(width / 2 - ox, height / 2, oy - depth / 2);
    const material = new THREE.ShaderMaterial({
      extensions: { derivatives: true, fragDepth: true },
      side: THREE.BackSide,
      uniforms: {
        heights: { value: texture },
        thickness: { value: height },
        bmin: { value: new THREE.Vector3(-ox, 0, oy - depth) },
        bmax: { value: new THREE.Vector3(width - ox, height, oy) },
        texel: { value: new THREE.Vector2(1 / nx, 1 / ny) },
        cell: { value: Math.min(dx, dy) },
        viewProjection: { value: new THREE.Matrix4() },
        tint: { value: new THREE.Color(materialColor(opts.material)) },
      },
      vertexShader: `
        varying vec3 wp;
        void main() {
          wp = (modelMatrix * vec4(position, 1.)).xyz;
          gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.);
        }`,
      fragmentShader: `
        varying vec3 wp;
        uniform sampler2D heights;
        uniform float thickness, cell;
        uniform vec3 bmin, bmax;
        uniform vec2 texel;
        uniform mat4 viewProjection;
        uniform vec3 tint;
        vec2 uvAt(vec3 p) {
          return vec2((p.x - bmin.x) / (bmax.x - bmin.x), (bmax.z - p.z) / (bmax.z - bmin.z));
        }
        float hAt(vec2 uv) { return texture2D(heights, uv).r * thickness; }
        void main() {
          vec3 ro = cameraPosition, rd = normalize(wp - ro);
          vec3 inv = 1. / rd;
          vec3 ta = (bmin - ro) * inv, tb = (bmax - ro) * inv;
          vec3 tn = min(ta, tb), tf = max(ta, tb);
          float t0 = max(max(tn.x, tn.y), tn.z), t1 = min(min(tf.x, tf.y), tf.z);
          if (t1 <= max(t0, 0.)) discard;
          bool entered = t0 > 0.;
          t0 = max(t0, 0.);
          float horiz = max(length(rd.xz), 1e-4);
          float n = clamp(ceil((t1 - t0) * horiz / (.5 * cell)), 2., 700.);
          float dt = (t1 - t0) / n, eps = thickness * .004;
          float lo = t0, hi = -1.;
          for (int k = 0; k <= 700; k++) {
            if (float(k) > n) break;
            float t = t0 + float(k) * dt;
            vec3 p = ro + rd * t;
            float h = hAt(uvAt(p));
            if (h > eps && p.y <= h + eps * .25) { hi = t; break; }
            lo = t;
          }
          if (hi < 0.) discard;
          vec3 normal;
          vec3 p = ro + rd * hi;
          if (hi == t0 && entered && p.y < thickness - eps) {
            normal = tn.x >= tn.y && tn.x >= tn.z ? vec3(-sign(rd.x), 0., 0.) : vec3(0., 0., -sign(rd.z));
          } else {
            if (hi > t0) {
              for (int k = 0; k < 10; k++) {
                float t = .5 * (lo + hi);
                vec3 q = ro + rd * t;
                float h = hAt(uvAt(q));
                if (h > eps && q.y <= h) hi = t; else lo = t;
              }
              p = ro + rd * hi;
            }
            vec2 uv = uvAt(p);
            float sx = (hAt(uv + vec2(texel.x, 0.)) - hAt(uv - vec2(texel.x, 0.))) / (2. * texel.x * (bmax.x - bmin.x));
            float sy = (hAt(uv + vec2(0., texel.y)) - hAt(uv - vec2(0., texel.y))) / (2. * texel.y * (bmax.z - bmin.z));
            normal = normalize(vec3(-sx, 1., sy));
          }
          float light = .55 + .45 * abs(dot(normal, normalize(vec3(.45, 1., .6))));
          vec3 color = tint * mix(.4, 1., clamp(p.y / thickness, 0., 1.));
          gl_FragColor = vec4(color * light, 1.);
          vec4 clip = viewProjection * vec4(p, 1.);
          gl_FragDepthEXT = clamp(.5 * clip.z / clip.w + .5, 0., 1.);
        }`
    });
    const mesh = new THREE.Mesh(geo, material);
    mesh.frustumCulled = false;
    mesh.onBeforeRender = (renderer, scene, camera) => {
      material.uniforms.viewProjection.value.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    };
    let cursor = 0;
    function advance(index) {
      let dirty = false;
      if (index < cursor) {
        data.fill(255);
        cursor = 0;
        dirty = true;
      }
      const soft = Math.max(dx, dy);
      for (; cursor < index; cursor++) {
        const {type, from: a, to: b, tool} = moves[cursor];
        if (type === 'G0' || Math.min(a.z, b.z) >= height) continue;
        const r = (opts.tools[tool] || opts.toolDiameter || .157) / 2;
        const reachR = r + soft;
        const vx = b.x - a.x, vy = b.y - a.y, vz = b.z - a.z;
        const length2 = vx * vx + vy * vy;
        const bottom = Math.max(0, Math.ceil((Math.min(a.y, b.y) + oy - reachR) / dy - .5));
        const top = Math.min(ny - 1, Math.floor((Math.max(a.y, b.y) + oy + reachR) / dy - .5));
        for (let j = bottom; j <= top; j++) {
          const y = (j + .5) * dy - oy - a.y;
          // Limit diagonal sweeps to the small section crossing this row.
          const t = vy ? y / vy : 0, span = vy ? reachR / Math.abs(vy) : 1;
          const x0 = a.x + ox + vx * Math.max(0, t - span);
          const x1 = a.x + ox + vx * Math.min(1, t + span);
          const left = Math.max(0, Math.ceil((Math.min(x0, x1) - reachR) / dx - .5));
          const right = Math.min(nx - 1, Math.floor((Math.max(x0, x1) + reachR) / dx - .5));
          for (let i = left; i <= right; i++) {
            const x = (i + .5) * dx - ox - a.x;
            const projection = length2 ? (x * vx + y * vy) / length2 : 0;
            const nearest = Math.min(1, Math.max(0, projection));
            const d2 = (x - nearest * vx) ** 2 + (y - nearest * vy) ** 2;
            if (d2 > reachR * reachR) continue;
            const coverage = Math.min(1, Math.max(0, (r - Math.sqrt(d2)) / soft + .5));
            if (!coverage) continue;
            let z = Math.min(a.z, b.z);
            if (length2 && vz) {
              const rr = Math.min(d2, r * r);
              const reach = Math.sqrt(Math.max(0, (r*r - rr) / length2 + (projection - nearest)**2));
              z = a.z + vz * Math.min(1, Math.max(0, projection - Math.sign(vz) * reach));
            }
            z = Math.max(0, Math.min(height, z));
            const k = j * nx + i;
            const value = Math.round(255 * (z + (1 - coverage) * (height - z)) / height);
            if (value < data[k]) {
              data[k] = value;
              dirty = true;
            }
          }
        }
      }
      if (dirty) texture.needsUpdate = true;
    }
    return {mesh, advance};
  }


  GcodeViewer.prototype._layers = function () {
    this.needsFrame = true;
    this.stock.mesh.visible = document.getElementById('show-material').getAttribute('aria-pressed') === 'true';
    this.completedLine.visible = this.upcomingLine.visible =
      document.getElementById('show-path').getAttribute('aria-pressed') === 'true';
    if (this.stock.mesh.visible) this.stock.advance(this.index);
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
          if (obj.material.uniforms && obj.material.uniforms.heights) obj.material.uniforms.heights.value.dispose();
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
    this._addAxes();
    this.stockHeight = stockH;
    opts.tools = window.PenguinCAM.tools || {};
    this.stock = cutStock(stockW, stockD, stockH, opts, this.moves);
    this.scene.add(this.stock.mesh);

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
      return new THREE.Line(geometry, new THREE.LineBasicMaterial({color, transparent: true, depthTest: false, depthWrite: false}));
    }
    this.upcomingLine = path(0xff6b00);
    this.completedLine = path(0xffffff);
    this.scene.add(this.upcomingLine, this.completedLine);
    this.els.scrubber.max = this.moves.length;
    this.els.scrubberContainer.style.display = 'block';
    if (this.els.emptyState) this.els.emptyState.style.display = 'none';

    this._update(0);
    this._layers();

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
    this.needsFrame = true;
    if (this.stock.mesh.visible) this.stock.advance(idx);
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
    ctx.fillStyle = '#101114';
    ctx.beginPath();
    ctx.arc(32, 32, 30, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = hex;
    ctx.font = 'bold 38px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, 32, 34);
    var tex = new THREE.CanvasTexture(canvas);
    tex.needsUpdate = true;
    return new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false, depthWrite: false }));
  };

  // Keep G54 anchored in world space and readable at different zoom levels.
  GcodeViewer.prototype._addAxes = function () {
    const axes = this.axes = new THREE.Group();
    this.scene.add(axes);
    const overlay = color => new THREE.MeshBasicMaterial({
      color, transparent: true, depthTest: false, depthWrite: false
    });
    const center = new THREE.Mesh(new THREE.SphereGeometry(.105, 20, 12), overlay(0xff7800));
    center.renderOrder = 5;
    axes.add(center);
    for (const [label, direction, color] of [
      ['X', [1,0,0], '#ff8076'], ['Y', [0,0,-1], '#ffffff'], ['Z', [0,1,0], '#70b7ff']
    ]) {
      const dir = new THREE.Vector3(...direction);
      const arrow = new THREE.Mesh(new THREE.CylinderGeometry(.022, .022, .86, 8), overlay(color));
      arrow.quaternion.setFromUnitVectors(new THREE.Vector3(0,1,0), dir);
      arrow.position.copy(dir).multiplyScalar(.43);
      const tip = new THREE.Mesh(new THREE.ConeGeometry(.075, .19, 12), overlay(color));
      tip.quaternion.copy(arrow.quaternion);
      tip.position.copy(dir).multiplyScalar(.91);
      const tag = this._axisSprite(label, color);
      tag.position.copy(dir).multiplyScalar(1.29);
      tag.scale.setScalar(.46);
      arrow.renderOrder = tip.renderOrder = 4;
      tag.renderOrder = 6;
      axes.add(arrow, tip, tag);
    }
  };

  window.GcodeViewer = GcodeViewer;
})();
