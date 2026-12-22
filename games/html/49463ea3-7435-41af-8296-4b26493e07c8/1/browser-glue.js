// FarSky Portable — Browser glue for TeaVM + LWJGL2 shims
// Free runtime: TeaVM (JVM-in-browser, open source). No CheerpJ.

(function () {
  'use strict';

  var canvas = null;
  var gl = null;
  var defaultTex = null;
  var width = 1920;
  var height = 1080;
  var title = 'FarSky';

  // Render backend: original shaders only (no fallback switch)
  var RENDER_MODE = 'original';
  var FALLBACK_ACTIVE = false;
  var _brokenShaders = {};   // shader handle -> compile failed
  var _fallbackInfo = null;  // lazily-created fixed-function fallback program
  if (typeof window.FARSKY_DEBUG === 'undefined') window.FARSKY_DEBUG = false;

  // ---------- Audio (Web Audio API) ----------
  var AudioContext = window.AudioContext || window.webkitAudioContext;
  var audioCtx = null;
  var buffers = {};   // source id -> AudioBuffer
  var sources = {};   // source id -> AudioBufferSourceNode

  // Resume/create the AudioContext on the first user gesture so browsers
  // don't block it (the game creates sources while loading, before gesture).
  var _farskyGestureBound = false;
  function bindGestureResume() {
    if (_farskyGestureBound) return;
    _farskyGestureBound = true;
    var resume = function () {
      ensureAudio();
      if (audioCtx && audioCtx.state === 'suspended') {
        audioCtx.resume().catch(function () { /* keep suspended until next gesture */ });
      }
    };
    window.addEventListener('pointerdown', resume, true);
    window.addEventListener('keydown', resume, true);
  }
  bindGestureResume();

  function ensureAudio() {
    if (!audioCtx && AudioContext) {
      audioCtx = new AudioContext();
    }
  }

  // ---------- Sync resource fetch (TeaVM code is synchronous) ----------
  var resCache = {};

  // Parallel preload: fetch every asset in manifest.json with a worker pool
  // and fill resCache, so the game's sync reads never hit the network.
  window.farskyPreload = function (onProgress) {
    return fetch('manifest.json', { cache: 'no-cache' }).then(function (r) {
      if (!r.ok) throw new Error('no manifest');
      return r.json();
    }).then(function (m) {
      var files = m.files, total = 0, done = 0, next = 0, POOL = 24;
      files.forEach(function (f) { total += f.size; });
      function get(url) {
        return fetch(url).then(function (r) {
          if (!r.ok) throw new Error(url + ' ' + r.status);
          return r.arrayBuffer();
        });
      }
      function one(f) {
        var p = f.parts
          ? Promise.all(f.parts.map(get)).then(function (bufs) {
              var n = 0; bufs.forEach(function (b) { n += b.byteLength; });
              var out = new Uint8Array(n), o = 0;
              bufs.forEach(function (b) { out.set(new Uint8Array(b), o); o += b.byteLength; });
              return out;
            })
          : get(f.path).then(function (b) { return new Uint8Array(b); });
        return p.then(function (u8) { resCache[f.path] = u8; }, function () { /* sync fallback later */ })
          .then(function () { done += f.size; if (onProgress) onProgress(done, total); });
      }
      function worker() {
        if (next >= files.length) return Promise.resolve();
        return one(files[next++]).then(worker);
      }
      var ws = [];
      for (var i = 0; i < POOL; i++) ws.push(worker());
      return Promise.all(ws);
    });
  };
  // Returns a raw Uint8Array (or null). ResFetch.java wraps it into a
  // TeaVM byte[] via $rt_createByteArrayFromData in @JSBody scope.
  window.farskyFetchRes = function (path) {
    if (path == null) return null;
    var key = String(path);
    if (key.indexOf('.obj') >= 0 && window.FARSKY_DEBUG) console.log('[farsky] obj fetch:', key);
    // Cache with and without a leading slash / ./.
    var cacheKey = key.replace(/^\.\//, '');
    if (cacheKey in resCache) return resCache[cacheKey];
    if (key in resCache) return resCache[key];
    try {
      // NOTE: responseType cannot be set on sync XHR from a document
      // (InvalidAccessError). Use binary string via x-user-defined.
      var xhr = new XMLHttpRequest();
      xhr.open('GET', key, false);
      xhr.overrideMimeType('text/plain; charset=x-user-defined');
      xhr.send(null);
      if (xhr.status < 200 || xhr.status >= 300 || xhr.responseText == null) {
        if (window.FARSKY_DEBUG) console.warn('[farsky] fetch failed: ' + key + ' status=' + xhr.status);
        resCache[cacheKey] = null;
        return null;
      }
      var s = xhr.responseText;
      var u8 = new Uint8Array(s.length);
      for (var i = 0; i < s.length; i++) u8[i] = s.charCodeAt(i) & 0xff;
      resCache[cacheKey] = u8;
      return u8;
    } catch (e) {
      if (window.FARSKY_DEBUG) console.warn('[farsky] fetch error: ' + key, e);
      return null;
    }
  };

  // ---------- Display ----------
  // Logical size matches the game's requested mode (1920x1080 default);
  // the backing store is scaled by devicePixelRatio (capped at 2) so
  // text/glyphs stay crisp when the CSS layout upscales the canvas.
  function applyBackingStore() {
    if (!canvas) return;
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    if (gl) gl.viewport(0, 0, canvas.width, canvas.height);
  }

  window.addEventListener('resize', function () { applyBackingStore(); });

  window.farskyDisplayCreate = function (w, h, t) {
    canvas = document.getElementById('farsky-canvas');
    if (!canvas) {
      canvas = document.createElement('canvas');
      canvas.id = 'farsky-canvas';
      document.body.appendChild(canvas);
    }
    width = w || 1920;
    height = h || 1080;
    title = t || 'FarSky';
    applyBackingStore();

    gl = canvas.getContext('webgl2') || canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
    if (!gl) {
      console.error('WebGL not available');
      var err = document.createElement('div');
      err.style.cssText = 'position:fixed;left:8px;top:8px;z-index:2147483647;color:#ff6b6b;background:rgba(0,0,0,.85);padding:8px 10px;border:1px solid #ff6b6b;border-radius:6px;font:12px system-ui,sans-serif;max-width:360px';
      err.textContent = 'WebGL is unavailable. Enable GPU/WebGL in your browser settings, or use Chrome/Edge/Firefox with hardware acceleration.';
      document.body.appendChild(err);
      return;
    }
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clearColor(0, 0, 0, 1);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.enable(gl.DEPTH_TEST);
    if (CULL_MODE === 2) gl.frontFace(gl.CW);
    try { gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1); gl.pixelStorei(gl.PACK_ALIGNMENT, 1); } catch (e) {}
    // Default 1x1 white texture for unit 0: real textures are not uploaded yet
    // (glTexImage2D is a no-op shim), and sampling an unbound unit in WebGL
    // returns opaque black (0,0,0,1), making all colored quads invisible.
    // Binding white makes `texture2D * vCol === vCol` (correct solid-color panels).
    if (!defaultTex) {
      defaultTex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, defaultTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE,
                    new Uint8Array([255, 255, 255, 255]));
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    } else {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, defaultTex);
    }
    document.title = title;
    ensureAudio();
    replayPendingTex3D();
  };

  window.farskyDisplaySetTitle = function (t) {
    title = t;
    document.title = title;
  };

  window.farskyDisplaySetIcon = function () {
    // no-op: favicon not settable from canvas JS without a real image element
  };

  // Look deltas. The game turns them into rotation as dx * 8 * dt * sens,
  // where dt = min(frame time, 1/25 s), and it may run several sub-steps per
  // rendered frame, each re-reading the same delta. Raw pixels therefore made
  // turning speed depend on frame rate (snaps / teleports on slow frames).
  // Hand out each frame's motion once, pre-divided by dt, so the resulting
  // rotation is proportional to real mouse travel at any frame rate.
  var frameDt = 1 / 60, lastUpdate = performance.now(), frameId = 0;
  var takenX = -1, takenY = -1, outX = 0, outY = 0;
  var LOOK_REF = 1 / 60, MAX_STEP = 0.04;
  function takeLook(axis) {
    var f = LOOK_REF / Math.min(frameDt, MAX_STEP);
    var v = axis === 0 ? mouseDX : mouseDY;
    var out = Math.round(v * f);          // game truncates to int; carry the rest
    if (axis === 0) mouseDX -= out / f; else mouseDY -= out / f;
    return out;
  }

  window.farskyDisplayUpdate = function () {
    // Present is implicit in WebGL; no swap needed.
    // Clear per-frame mouse deltas after the game has read them this frame
    // (game never calls Mouse.poll, so deltas must not accumulate).
    var now = performance.now();
    frameDt = Math.min(0.25, Math.max(0.002, (now - lastUpdate) / 1000));
    lastUpdate = now;
    frameId++;
    // Nothing consumes look deltas outside grabbed play: don't bank a jump.
    if (!_wantGrab) { mouseDX = 0; mouseDY = 0; }
    else {
      mouseDX = Math.max(-800, Math.min(800, mouseDX));
      mouseDY = Math.max(-800, Math.min(800, mouseDY));
    }
    mouseWheel = 0;
  };

  window.farskyDisplayResize = function (w, h) {
    width = w;
    height = h;
    applyBackingStore();
  };

  // Display.java calls this with (w, h) ints. The old mode-object form
  // is kept working for completeness.
  window.farskyDisplaySetDisplayMode = function (a, b) {
    if (a != null && typeof a === 'object' && typeof a.getWidth === 'function') {
      width = a.getWidth();
      height = a.getHeight();
    } else {
      width = a || 1920;
      height = b || 1080;
    }
    applyBackingStore();
  };

  window.farskyDisplaySetFullscreen = function (fs) {
    fullscreen = fs;
    // Browser fullscreen API could be used here, but windowed canvas is fine
  };

  window.farskyDisplayGetAvailableDisplayModes = function () {
    return [
      { getWidth: function(){return 1920;}, getHeight: function(){return 1080;} },
      { getWidth: function(){return 1024;}, getHeight: function(){return 768;} },
      { getWidth: function(){return 1280;}, getHeight: function(){return 720;} },
      { getWidth: function(){return 1920;}, getHeight: function(){return 1080;} }
    ];
  };

  window.farskyDisplayGetDesktopDisplayMode = function () {
    return { getWidth: function(){return 1920;}, getHeight: function(){return 1080;} };
  };

  var fullscreen = false;

  window.farskyDisplayDestroy = function () {
    if (audioCtx && audioCtx.state !== 'closed') {
      audioCtx.close();
    }
    audioCtx = null;
  };

  window.farskyDisplayGetWidth = function () { return width; };
  window.farskyDisplayGetHeight = function () { return height; };
  window.farskyDisplayIsActive = function () { return !!canvas && !!gl; };
  window.farskyDisplayIsFullscreen = function () { return false; };
  window.farskyDisplaySetVSyncEnabled = function (enabled) { /* no-op */ };

  window.farskyDisplayIsCloseRequested = function () {
    return false; // browser tab close is external
  };

  // ---------- GL shims ----------
  function glEnum(name) {
    return gl[name] || 0;
  }

  // Vertex arrays / buffers
  var vaos = {};
  var vbos = {};
  var nextVboId = 1;

  window.farskyGL11_glGenTextures = function (n, arr, offset) {
    // ids minted in Java; retained for signature compat
  };

  window.farskyGL11_glDeleteTextures = function (n, arr, offset) {
    var a = (arr && arr.data) ? arr.data : arr;
    for (var i = 0; i < n; i++) {
      var id = a[offset + i];
      var tex = vaos[id];
      if (tex) gl.deleteTexture(tex);
      delete vaos[id];
    }
  };

  window.farskyGL11_glDeleteTexture = function (texture) {
    var tex = vaos[texture];
    if (tex) gl.deleteTexture(tex);
    delete vaos[texture];
  };

  // Texture ids are minted in Java (GL11.nextTextureId); JS creates the
  // WebGLTexture lazily on first bind/upload and tracks it in `vaos`.
  var texInfo = {}; // id -> {obj, target}

  function getOrCreateTex(id, target) {
    target = target || gl.TEXTURE_2D;
    var info = texInfo[id];
    if (!info && gl) {
      var obj = gl.createTexture();
      info = { obj: obj, target: target };
      texInfo[id] = info;
      vaos[id] = obj;
    }
    if (info && info.target !== target) info.target = target;
    return info ? info.obj : null;
  }
  function getTexObj(id) { return texInfo[id] ? texInfo[id].obj : vaos[id]; }

  // TeaVM byte[] arrives as a {data: Int8Array} wrapper; plain typed
  // arrays are accepted too (defensive).
  function toUint8Array(data) {
    var raw = (data && data.data) ? data.data : data;
    if (!raw) return null;
    if (raw instanceof Uint8Array) return raw;
    if (raw instanceof Int8Array) {
      return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    }
    if (Array.isArray(raw)) return new Uint8Array(raw);
    if (raw.buffer instanceof ArrayBuffer) {
      return new Uint8Array(raw.buffer, raw.byteOffset || 0, raw.byteLength || raw.length);
    }
    return null;
  }

  function texFormatAndPixels(format, type, width, height, data) {
    // Grayscale (deprecated in WebGL): expand to RGBA.
    if (format === 0x1909) { // GL_LUMINANCE
      var out = new Uint8Array(width * height * 4);
      for (var i = 0; i < width * height; i++) {
        var v = data[i] & 255;
        out[i * 4] = v; out[i * 4 + 1] = v; out[i * 4 + 2] = v; out[i * 4 + 3] = 255;
      }
      return { format: gl.RGBA, internal: gl.RGBA, pixels: out };
    }
    var fmt = format;
    if (fmt === 0x1907 || fmt === gl.RGB) fmt = gl.RGB;
    else if (fmt === 0x1908 || fmt === gl.RGBA) fmt = gl.RGBA;
    else if (fmt === 0x1906 || fmt === gl.BGR) fmt = gl.RGB; // BGR -> RGB pass-through approximation
    else if (fmt === 0x80E0 || fmt === gl.BGRA) fmt = gl.RGBA;
    else fmt = gl.RGBA;
    return { format: fmt, internal: fmt, pixels: data };
  }

  var activeTextureUnit = 0; // GL_TEXTURE0 + unit index

  function glTextureUnit() {
    return gl.TEXTURE0 + activeTextureUnit;
  }

  var boundTex2D = 0;
  var boundTex3D = 0;
  var boundTex2DByUnit = {};
  var boundTex3DByUnit = {};
  function glTarget(target) {
    if (target === 0x806F) return (gl && gl.TEXTURE_3D) ? gl.TEXTURE_3D : 0x806F; // GL_TEXTURE_3D
    return (gl && gl.TEXTURE_2D) ? gl.TEXTURE_2D : 0x0DE1;
  }

  window.farskyGL13_glActiveTexture = function (texture) {
    if (texture >= 0x84C0 && texture <= 0x84C0 + 31) {
      activeTextureUnit = texture - 0x84C0;
      if (gl) gl.activeTexture(gl.TEXTURE0 + activeTextureUnit);
    }
  };

  window.farskyGL11_glBindTexture = function (target, texture) {
    var is3d = (target === 0x806F);
    if (is3d) { boundTex3D = texture; boundTex3DByUnit[activeTextureUnit] = texture; }
    else { boundTex2D = texture; boundTex2DByUnit[activeTextureUnit] = texture; }
    if (!gl) return;
    var tgt = is3d ? gl.TEXTURE_3D : gl.TEXTURE_2D;
    gl.activeTexture(gl.TEXTURE0 + activeTextureUnit);
    if (texture === 0) {
      gl.bindTexture(tgt, null);
      return;
    }
    var tex = getOrCreateTex(texture, tgt);
    gl.bindTexture(tgt, tex);
  };

  window.farskyGL11_glTexParameteri = function (target, pname, param) {
    if (!gl) return;
    var tgt = glTarget(target);
    try {
      // Map some legacy/deprecated params if needed
      if (pname === 0x2801 || pname === 0x2800 || pname === 0x2802 || pname === 0x2803 || pname === 0x8072) {
        gl.texParameteri(tgt, pname, param);
      } else {
        gl.texParameteri(tgt, pname, param);
      }
    } catch (e) { /* unsupported pname */ }
  };

  window.farskyGL11_glTexImage2D = function (target, level, internalformat, width, height, border, format, type, data) {
    if (!gl || width <= 0 || height <= 0) return;
    var tgt = glTarget(target);
    // Allocate on the currently bound texture (Java binds right before this call).
    var u8 = toUint8Array(data);
    if (!u8) {
      var oneWhite = new Uint8Array([255, 255, 255, 255]);
      if (tgt === gl.TEXTURE_2D) gl.texImage2D(tgt, level, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, oneWhite);
      return;
    }
    var fp = texFormatAndPixels(format, type, width, height, u8);
    if (window.FARSKY_DEBUG) {
      console.log('[farsky] texImage2D', width + 'x' + height, 'fmt=0x' + format.toString(16),
        'bytes=' + u8.length);
    }
    var bound = gl.getParameter(gl.TEXTURE_BINDING_2D);
    if (!bound && tgt === gl.TEXTURE_2D) { var t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t); }
    try {
      gl.texImage2D(tgt, level, fp.internal, width, height, border || 0,
        fp.format, gl.UNSIGNED_BYTE, fp.pixels);
    } catch (e) {
      console.error('[farsky] texImage2D failed', e, width, height, format);
    }
  };

  var _tex3dCount = 0;
  var _pendingTex3D = [];

  function doTexImage3D(target, level, internalformat, width, height, depth, border, format, type, data, unit, texId) {
    if (!gl) return false;
    var prevUnit = activeTextureUnit;
    try {
      if (unit != null) { activeTextureUnit = unit; gl.activeTexture(gl.TEXTURE0 + activeTextureUnit); }
      var u8 = toUint8Array(data);
      if (!u8) { console.warn('[farsky] texImage3D no data', width, height, depth, typeof data); return false; }
      var fmt = format;
      if (fmt === 0x1907 || fmt === gl.RGB) fmt = gl.RGB;
      else if (fmt === 0x1908 || fmt === gl.RGBA) fmt = gl.RGBA;
      else if (fmt === 0x1909) {
        var out = new Uint8Array(width * height * depth * 4);
        for (var i = 0; i < width * height * depth; i++) { var v = u8[i]&255; out[i*4]=v; out[i*4+1]=v; out[i*4+2]=v; out[i*4+3]=255; }
        u8 = out; fmt = gl.RGBA;
      } else fmt = gl.RGBA;
      var internal = fmt;
      if (texId) {
        var obj = getOrCreateTex(texId, gl.TEXTURE_3D);
        gl.bindTexture(gl.TEXTURE_3D, obj);
      } else {
        var bound = gl.getParameter(gl.TEXTURE_BINDING_3D);
        if (!bound) { var t3 = gl.createTexture(); gl.bindTexture(gl.TEXTURE_3D, t3); }
      }
      gl.texImage3D(gl.TEXTURE_3D, level, internal, width, height, depth, border || 0, fmt, gl.UNSIGNED_BYTE, u8);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.REPEAT);
      if (gl.TEXTURE_WRAP_R !== undefined) gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.REPEAT);
      var err = gl.getError();
      _tex3dCount++;
      console.log('[farsky] texImage3D ok', width, height, depth, 'fmt', format.toString(16), 'bytes', u8.length, 'count', _tex3dCount, 'glErr', err, 'unit', activeTextureUnit, 'tex', texId||0);
      return true;
    } catch (e) {
      console.error('[farsky] texImage3D failed', e, width, height, depth, format);
      return false;
    } finally {
      if (unit != null && prevUnit !== activeTextureUnit) { activeTextureUnit = prevUnit; gl.activeTexture(gl.TEXTURE0 + activeTextureUnit); }
    }
  }

  function replayPendingTex3D() {
    if (!gl || !_pendingTex3D.length) return;
    var q = _pendingTex3D; _pendingTex3D = [];
    console.log('[farsky] replaying', q.length, 'pending texImage3D');
    for (var i = 0; i < q.length; i++) {
      var a = q[i];
      doTexImage3D(a.target,a.level,a.internalformat,a.width,a.height,a.depth,a.border,a.format,a.type,a.data,a.unit,a.texId);
    }
  }

  window.farskyGL12_glTexImage3D = function (target, level, internalformat, width, height, depth, border, format, type, data) {
    if (width <= 0 || height <= 0 || depth <= 0) { console.warn('[farsky] texImage3D: bad dims', width, height, depth); return; }
    if (!gl) {
      _pendingTex3D.push({target:target,level:level,internalformat:internalformat,width:width,height:height,depth:depth,border:border,format:format,type:type,data:data,unit:activeTextureUnit,texId:boundTex3DByUnit[activeTextureUnit]||boundTex3D||0});
      console.log('[farsky] texImage3D queued (no gl)', width, height, depth, 'unit', activeTextureUnit, 'tex', boundTex3D);
      return;
    }
    doTexImage3D(target, level, internalformat, width, height, depth, border, format, type, data, activeTextureUnit, boundTex3DByUnit[activeTextureUnit]||boundTex3D||0);
  };

  window.farskyGL11_glTexSubImage2D = function (target, level, xoffset, yoffset, width, height, format, type, data) {
    if (!gl || width <= 0 || height <= 0) return;
    var u8 = toUint8Array(data);
    if (!u8) return;
    var fp = texFormatAndPixels(format, type, width, height, u8);
    try {
      gl.texSubImage2D(gl.TEXTURE_2D, level, xoffset, yoffset, width, height, fp.format, gl.UNSIGNED_BYTE, fp.pixels);
    } catch (e) { /* texture may not be allocated yet; ignore */ }
  };

  window.farskyGL11_glGenerateMipmap = function (target) {
    if (!gl) return;
    try { gl.generateMipmap(gl.TEXTURE_2D); } catch (e) { /* incomplete texture */ }
  };

  // Immediate mode (glBegin/glEnd) — accumulate into a batch, draw on glEnd.
  // Vertex layout: [x,y,z, u,v, r,g,b,a] (9 floats).
  var immediateMode = false;
  var immediateModeVertices = [];
  var immediateModeColor = [1, 1, 1, 1];
  var immediateModeTexCoord = [0, 0];
  var currentTexture = null;
  var currentProgram = null;

  window.farskyGL11_glBegin = function (mode) {
    if (window.FARSKY_DEBUG) console.log('BEGIN', mode);
    immediateMode = mode;
    immediateModeVertices = [];
  };

  // Triangulate an immediate batch into a flat vertex list
  // (positions/texcoords/colors) and draw it.
  function emitImmediateVerts(flat, glMode) {
    if (!gl || flat.length === 0) return;
    var n = flat.length / 9;
    var positions = new Float32Array(n * 3);
    var texcoords = new Float32Array(n * 2);
    var colors = new Float32Array(n * 4);
    for (var i = 0; i < n; i++) {
      var b = i * 9;
      positions[i * 3] = flat[b];
      positions[i * 3 + 1] = flat[b + 1];
      positions[i * 3 + 2] = flat[b + 2];
      texcoords[i * 2] = flat[b + 3];
      texcoords[i * 2 + 1] = flat[b + 4];
      colors[i * 4] = flat[b + 5];
      colors[i * 4 + 1] = flat[b + 6];
      colors[i * 4 + 2] = flat[b + 7];
      colors[i * 4 + 3] = flat[b + 8];
    }
    drawFlatArrays(positions, texcoords, colors, glMode, n);
  }

  function drawFlatArrays(positions, texcoords, colors, glMode, n) {
    var prog = getImmediateProgram();
    gl.useProgram(prog.program);
    gl.uniformMatrix4fv(prog.locProj, false, projMatrix);
    gl.uniformMatrix4fv(prog.locModelView, false, mvMatrix);
    gl.uniform1i(prog.locTexSampler, 0);
    // Default 1x1 white fallback (see glEnd) handles "no texture bound"
  // so texture * vCol == vCol for colored quads; don't touch alpha here
  // (real PNGs rely on transparent texels being invisible via blending).
    gl.activeTexture(gl.TEXTURE0);
    if (!boundTex2DByUnit[0] && defaultTex) gl.bindTexture(gl.TEXTURE_2D, defaultTex);
    gl.bindBuffer(gl.ARRAY_BUFFER, prog.bufPos);
    gl.bufferData(gl.ARRAY_BUFFER, positions, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(prog.locPos);
    gl.vertexAttribPointer(prog.locPos, 3, gl.FLOAT, false, 0, 0);

    gl.bindBuffer(gl.ARRAY_BUFFER, prog.bufTex);
    gl.bufferData(gl.ARRAY_BUFFER, texcoords, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(prog.locTex);
    gl.vertexAttribPointer(prog.locTex, 2, gl.FLOAT, false, 0, 0);

    gl.bindBuffer(gl.ARRAY_BUFFER, prog.bufCol);
    gl.bufferData(gl.ARRAY_BUFFER, colors, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(prog.locCol);
    gl.vertexAttribPointer(prog.locCol, 4, gl.FLOAT, false, 0, 0);

    gl.drawArrays(glMode || gl.TRIANGLES, 0, n);
    if (window.FARSKY_DEBUG) { var glErr = gl.getError(); if (glErr) console.log('DREW', n, 'verts, error:', glErr); }
  }

  window.farskyGL11_glEnd = function () {
    var savedMode = immediateMode;
    if (window.FARSKY_DEBUG) console.log('END', immediateModeVertices.length, 'mode=', savedMode);
    immediateMode = false;
    if (!gl) return;
    var rawN = immediateModeVertices.length / 9;
    if (rawN === 0) return;

    var flat = [];
    var IV = immediateModeVertices;
    function pushV(arr, i) { var b = i * 9; for (var z = 0; z < 9; z++) arr.push(IV[b + z]); }
    var drawMode = gl.TRIANGLES;
    if (savedMode === 7) { /* GL_QUADS */
      for (var q = 0; q < rawN; q += 4) {
        var order = [0, 1, 2, 0, 2, 3];
        for (var t = 0; t < 6; t++) pushV(flat, q + order[t]);
      }
    } else if (savedMode === 5) { /* GL_TRIANGLE_STRIP */
      for (var s = 0; s + 2 < rawN; s++) {
        var o = (s & 1) ? [s + 1, s, s + 2] : [s, s + 1, s + 2]; // keep winding
        for (var k = 0; k < 3; k++) pushV(flat, o[k]);
      }
    } else if (savedMode === 6 || savedMode === 9) { /* GL_TRIANGLE_FAN / GL_POLYGON */
      for (var f = 1; f + 1 < rawN; f++) {
        pushV(flat, 0); pushV(flat, f); pushV(flat, f + 1);
      }
    } else if (savedMode === 8) { /* GL_QUAD_STRIP */
      for (var qs = 0; qs + 3 < rawN; qs += 2) {
        var qo = [qs, qs + 1, qs + 3, qs, qs + 3, qs + 2];
        for (var qk = 0; qk < 6; qk++) pushV(flat, qo[qk]);
      }
    } else if (savedMode === 1) { /* GL_LINES */
      drawMode = gl.LINES;
      for (var l = 0; l < rawN; l++) pushV(flat, l);
    } else if (savedMode === 0) { /* GL_POINTS */
      drawMode = gl.POINTS;
      for (var p = 0; p < rawN; p++) pushV(flat, p);
    } else { /* GL_TRIANGLES and others */
      for (var i = 0; i < rawN; i++) pushV(flat, i);
    }
    emitImmediateVerts(flat, drawMode);
  };

  function getImmediateProgram() {
    if (window._farskyImmediateProgram) return window._farskyImmediateProgram;
    var vs = `
      attribute vec3 aPos;
      attribute vec2 aTex;
      attribute vec4 aCol;
      varying vec2 vTex;
      varying vec4 vCol;
      uniform mat4 uProj;
      uniform mat4 uModelView;
      void main() {
        gl_Position = uProj * uModelView * vec4(aPos, 1.0);
        vTex = aTex;
        vCol = aCol;
      }`;
    var fs = `
      precision mediump float;
      varying vec2 vTex;
      varying vec4 vCol;
      uniform sampler2D uTex;
      void main() {
        vec4 t = texture2D(uTex, vTex);
        gl_FragColor = t * vCol;
      }`;
    var prog = createProgram(vs, fs);
    var locPos = gl.getAttribLocation(prog, 'aPos');
    var locTex = gl.getAttribLocation(prog, 'aTex');
    var locCol = gl.getAttribLocation(prog, 'aCol');
    var locProj = gl.getUniformLocation(prog, 'uProj');
    var locModelView = gl.getUniformLocation(prog, 'uModelView');
    var locTexSampler = gl.getUniformLocation(prog, 'uTex');
    window._farskyImmediateProgram = {
      program: prog,
      locPos: locPos,
      locTex: locTex,
      locCol: locCol,
      locProj: locProj,
      locModelView: locModelView,
      locTexSampler: locTexSampler,
      bufPos: gl.createBuffer(),
      bufTex: gl.createBuffer(),
      bufCol: gl.createBuffer()
    };
    gl.useProgram(prog);
    gl.uniformMatrix4fv(locProj, false, projMatrix);
    gl.uniformMatrix4fv(locModelView, false, mvMatrix);
    gl.uniform1i(locTexSampler, 0);
    return window._farskyImmediateProgram;
  }

  function createProgram(vsSource, fsSource) {
    var vs = gl.createShader(gl.VERTEX_SHADER);
    gl.shaderSource(vs, vsSource);
    gl.compileShader(vs);
    var fs = gl.createShader(gl.FRAGMENT_SHADER);
    gl.shaderSource(fs, fsSource);
    gl.compileShader(fs);
    var prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    return prog;
  }

  window.farskyGL11_glVertex2f = function (x, y) {
    immediateModeVertices.push(x, y, 0, immediateModeTexCoord[0], immediateModeTexCoord[1],
      immediateModeColor[0], immediateModeColor[1], immediateModeColor[2], immediateModeColor[3]);
  };

  window.farskyGL11_glVertex3f = function (x, y, z) {
    immediateModeVertices.push(x, y, z, immediateModeTexCoord[0], immediateModeTexCoord[1],
      immediateModeColor[0], immediateModeColor[1], immediateModeColor[2], immediateModeColor[3]);
  };

  window.farskyGL11_glTexCoord2f = function (s, t) {
    immediateModeTexCoord = [s, t];
  };

  window.farskyGL11_glColor4f = function (r, g, b, a) {
    immediateModeColor = [r, g, b, a];
  };

  window.farskyGL11_glColor3f = function (r, g, b) {
    immediateModeColor = [r, g, b, 1.0];
  };

  // Fixed-function matrix stacks: separate PROJECTION (GL_PROJECTION =
  // 0x1701) and MODELVIEW (0x1700) matrices. This fixes two bugs:
  //  * glLoadIdentity on MODELVIEW no longer wipes the 2D ortho
  //    projection (text/UI stayed in NDC and rendered stretched),
  //  * gluPerspective now actually builds a projection so menu 3D
  //    objects are transformed instead of raw world coords.
  function identityMat() {
    return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  }
  var projMatrix = identityMat();
  var mvMatrix = identityMat();
  var projStack = [identityMat()];
  var mvStack = [identityMat()];
  var matrixMode = 0x1700; // GL_MODELVIEW

  function activeMatrix() {
    return matrixMode === 0x1701 ? projMatrix : mvMatrix;
  }
  // Writes also mirror into the active stack's top entry. Without this,
  // glOrtho/gluPerspective (and any later transform) update the live
  // matrix only, so the next glPopMatrix restored a stale IDENTITY
  // that had been snapshotted before the projection was applied.
  // Buttons then drew with raw pixel transforms (T·R, scale 1) and
  // were clipped — e.g. captured menu buttons reached the shader as
  // NDC (204,186) instead of [-1,1].
  function setProj(m) {
    projMatrix = m;
    if (projStack.length) projStack[projStack.length - 1] = m;
  }
  function setActiveMatrix(m) {
    if (matrixMode === 0x1701) setProj(m);
    else {
      mvMatrix = m;
      if (mvStack.length) mvStack[mvStack.length - 1] = m;
    }
  }
  function activeStack() {
    return matrixMode === 0x1701 ? projStack : mvStack;
  }
  function syncMatrixUniforms() {
    if (gl && window._farskyImmediateProgram) {
      gl.useProgram(window._farskyImmediateProgram.program);
      gl.uniformMatrix4fv(window._farskyImmediateProgram.locProj, false, projMatrix);
      gl.uniformMatrix4fv(window._farskyImmediateProgram.locModelView, false, mvMatrix);
    }
  }

  function mat4Ortho(left, right, bottom, top, zNear, zFar) {
    var rl = 1 / (right - left);
    var tb = 1 / (top - bottom);
    var fn = -1 / (zFar - zNear);
    var m = new Float32Array(16);
    m[0] = 2 * rl; m[1] = 0; m[2] = 0; m[3] = 0;
    m[4] = 0; m[5] = 2 * tb; m[6] = 0; m[7] = 0;
    m[8] = 0; m[9] = 0; m[10] = 2 * fn; m[11] = 0;
    m[12] = -(right + left) * rl;
    m[13] = -(top + bottom) * tb;
    m[14] = (zFar + zNear) * fn;
    m[15] = 1;
    return m;
  }

  function mat4Perspective(fovy, aspect, zNear, zFar) {
    var f = 1 / Math.tan((fovy * Math.PI / 180) / 2);
    var m = new Float32Array(16);
    m[0] = f / aspect; m[1] = 0; m[2] = 0; m[3] = 0;
    m[4] = 0; m[5] = f; m[6] = 0; m[7] = 0;
    m[8] = 0; m[9] = 0; m[10] = (zFar + zNear) / (zNear - zFar); m[11] = -1;
    m[12] = 0; m[13] = 0; m[14] = (2 * zFar * zNear) / (zNear - zFar); m[15] = 0;
    return m;
  }

  // Post-multiply: out = a * b (column-major).
  function mat4Mult(a, b) {
    var out = new Float32Array(16);
    for (var c = 0; c < 4; c++) {
      for (var r = 0; r < 4; r++) {
        var s = 0;
        for (var k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
        out[c * 4 + r] = s;
      }
    }
    return out;
  }

  function mat4Translate(m, x, y, z) {
    var t = identityMat();
    t[12] = x; t[13] = y; t[14] = z;
    return mat4Mult(m, t);
  }

  function mat4Scale(m, x, y, z) {
    var s = identityMat();
    s[0] = x; s[5] = y; s[10] = z;
    return mat4Mult(m, s);
  }

  function mat4Rotate(m, angleDeg, x, y, z) {
    var len = Math.sqrt(x * x + y * y + z * z) || 1;
    x /= len; y /= len; z /= len;
    var a = angleDeg * Math.PI / 180;
    var c = Math.cos(a), s = Math.sin(a), ic = 1 - c;
    var r = identityMat();
    r[0] = x * x * ic + c;        r[1] = x * y * ic + z * s;  r[2] = x * z * ic - y * s;  r[3] = 0;
    r[4] = y * x * ic - z * s;    r[5] = y * y * ic + c;      r[6] = y * z * ic + x * s;  r[7] = 0;
    r[8] = z * x * ic + y * s;    r[9] = z * y * ic - x * s;  r[10] = z * z * ic + c;     r[11] = 0;
    r[12] = 0; r[13] = 0; r[14] = 0; r[15] = 1;
    return mat4Mult(m, r);
  }

  window.farskyGL11_glMatrixMode = function (mode) {
    matrixMode = mode;
  };

  window.farskyGL11_glLoadIdentity = function () {
    setActiveMatrix(identityMat());
    syncMatrixUniforms();
  };

  window.farskyGL11_glOrtho = function (left, right, bottom, top, zNear, zFar) {
    setProj(mat4Mult(projMatrix, mat4Ortho(left, right, bottom, top, zNear, zFar)));
    syncMatrixUniforms();
  };

  // Defined as a "Real" helper so the bottom-of-file delegate stub
  // (which historically overrode the real implementation) still works.
  window.farskyGLU_gluPerspectiveReal = function (fovy, aspect, zNear, zFar) {
    setProj(mat4Mult(projMatrix, mat4Perspective(fovy, aspect, zNear, zFar)));
    syncMatrixUniforms();
  };

  window.farskyGL11_glMultMatrixReal = function (matrix) {
    if (!matrix || matrix.length < 16) return;
    setActiveMatrix(mat4Mult(activeMatrix(), new Float32Array(matrix)));
    syncMatrixUniforms();
  };

  window.farskyGL11_glTranslatef = function (x, y, z) {
    setActiveMatrix(mat4Translate(activeMatrix(), x, y, z));
    syncMatrixUniforms();
  };

  window.farskyGL11_glRotatef = function (angle, x, y, z) {
    setActiveMatrix(mat4Rotate(activeMatrix(), angle, x, y, z));
    syncMatrixUniforms();
  };

  window.farskyGL11_glScalef = function (x, y, z) {
    setActiveMatrix(mat4Scale(activeMatrix(), x, y, z));
    syncMatrixUniforms();
  };

  window.farskyGL11_glPushMatrix = function () {
    activeStack().push(new Float32Array(activeMatrix()));
  };

  window.farskyGL11_glPopMatrix = function () {
    var stack = activeStack();
    if (stack.length > 1) {
      stack.pop();
      setActiveMatrix(new Float32Array(stack[stack.length - 1]));
    }
    syncMatrixUniforms();
  };

  // Back-face culling is opt-in while winding is unverified in this port:
  //   ?cull=1  honour the game's GL_CULL_FACE / glFrontFace as written
  //   ?cull=2  same, with the front face flipped (if ?cull=1 makes models vanish)
  var CULL_MODE = 2; // verified: menu renders correctly with the flipped front face; ?cull=0 turns culling off
  try { CULL_MODE = parseInt(new URLSearchParams(location.search).get('cull') || '2', 10) || 0; } catch (e) { /* ignore */ }

  window.farskyGL11_glEnable = function (cap) {
    if (!gl) return;
    if (cap === 0x0BE2) gl.enable(gl.BLEND);           // GL_BLEND
    else if (cap === 0x0B71) gl.enable(gl.DEPTH_TEST); // GL_DEPTH_TEST
    else if (cap === 0x0B44) { if (CULL_MODE) gl.enable(gl.CULL_FACE); }  // GL_CULL_FACE (off by default: winding unverified)
    else if (cap === 0x0C11) gl.enable(gl.SCISSOR_TEST); // GL_SCISSOR_TEST
    // 0x0DE1 GL_TEXTURE_2D is a binding target, not an enable cap in WebGL.
    // Calling gl.enable(TEXTURE_2D) queues INVALID_ENUM (1280). No-op.
  };

  window.farskyGL11_glDisable = function (cap) {
    if (!gl) return;
    if (cap === 0x0BE2) gl.disable(gl.BLEND);
    else if (cap === 0x0B71) gl.disable(gl.DEPTH_TEST);
    else if (cap === 0x0B44) gl.disable(gl.CULL_FACE);
    else if (cap === 0x0C11) gl.disable(gl.SCISSOR_TEST);
  };

  window.farskyGL11_glDepthFunc = function (func) {
    if (!gl) return;
    var map = { 0x0200: gl.NEVER, 0x0201: gl.LESS, 0x0202: gl.EQUAL, 0x0203: gl.LEQUAL,
      0x0204: gl.GREATER, 0x0205: gl.NOTEQUAL, 0x0206: gl.GEQUAL, 0x0207: gl.ALWAYS };
    if (map[func]) gl.depthFunc(map[func]);
  };

  window.farskyGL11_glFrontFace = function (mode) {
    if (!gl) return;
    var cw = (mode === 0x0901);               // GL_CW
    if (CULL_MODE === 2) cw = !cw;
    gl.frontFace(cw ? gl.CW : gl.CCW);
  };

  window.farskyGL11_glCullFace = function (mode) {
    if (!gl) return;
    var map = { 0x0404: gl.BACK, 0x0405: gl.FRONT, 0x0406: gl.FRONT_AND_BACK };
    if (map[mode]) gl.cullFace(map[mode]);
  };

  window.farskyGL11_glLineWidth = function (w) {
    if (!gl) return;
    try { gl.lineWidth(w); } catch (e) { /* width > 1 unsupported on some stacks */ }
  };

  window.farskyGL11_glPointSize = function (s) {
    if (!gl) return;
    try { gl.pointSize(s); } catch (e) { /* ignore */ }
  };

  window.farskyGL11_glClearColor = function (r, g, b, a) {
    if (!gl) return;
    gl.clearColor(r, g, b, a);
  };

  window.farskyGL11_glClear = function (mask) {
    if (!gl) return;
    var bits = 0;
    if (mask & 0x00004000) bits |= gl.COLOR_BUFFER_BIT;   // GL_COLOR_BUFFER_BIT
    if (mask & 0x00000100) bits |= gl.DEPTH_BUFFER_BIT;   // GL_DEPTH_BUFFER_BIT
    if (bits) gl.clear(bits);
  };

  window.farskyGL11_glClearDepth = function (depth) {
    if (!gl) return;
    gl.clearDepth(depth);
  };

  window.farskyGL11_glViewport = function (x, y, w, h) {
    if (!gl) return;
    // Game passes logical (1920x1080) coords; the backing store is
    // logical * devicePixelRatio, so scale or the picture is drawn in a
    // corner of the canvas while the mouse maps to the whole canvas.
    var kx = canvas.width / width, ky = canvas.height / height;
    gl.viewport(Math.round(x * kx), Math.round(y * ky), Math.round(w * kx), Math.round(h * ky));
  };

  window.farskyGL11_glBlendFunc = function (sfactor, dfactor) {
    if (!gl) return;
    gl.blendFunc(sfactor, dfactor);
  };

  window.farskyGL11_glGetString = function (name) {
    if (name === 0x1F00) return 'FarSky Browser Shim';       // GL_VENDOR
    if (name === 0x1F01) return 'WebGL2';                    // GL_RENDERER
    if (name === 0x1F02) return 'OpenGL ES 3.0 (WebGL2)';    // GL_VERSION
    if (name === 0x1F03) return '';                          // GL_EXTENSIONS
    return '';
  };

  window.farskyGL11_glGetError = function () { return 0; };  // GL_NO_ERROR
  window.farskyGL11_glDepthMask = function (flag) { if (gl) gl.depthMask(!!flag); };
  window.farskyGL11_glHint = function (target, mode) { /* no-op */ };

  // GL15 buffers — JS-side copies of uploaded data (Float32 / Uint32 /
  // Uint8 arrays) so glDrawElements can decode them. IDs minted in Java.
  var boundArrayBufferId = 0;   // 0x8892 GL_ARRAY_BUFFER
  var boundElementBufferId = 0; // 0x8893 GL_ELEMENT_ARRAY_BUFFER
  var arrayBufferData = {};     // id -> Float32Array
  var elementBufferData = {};   // id -> Uint32Array/Uint16Array
  var byteBufferData = {};      // id -> Uint8Array (glBufferData with ByteBuffer)

  window.farskyGL15_glDeleteBuffer = function (buffer) {
    delete arrayBufferData[buffer];
    delete elementBufferData[buffer];
    delete byteBufferData[buffer];
  };

  window.farskyGL15_glBindBuffer = function (target, buffer) {
    if (target === 0x8892) boundArrayBufferId = buffer || 0;
    else if (target === 0x8893) boundElementBufferId = buffer || 0;
  };

  window.farskyGL15_glBufferDataFloat = function (target, data) {
    var f = toFloat32Array(data);
    if (!f) return;
    if (target === 0x8893) elementBufferData[boundElementBufferId] = new Uint32Array(f);
    else arrayBufferData[boundArrayBufferId] = new Float32Array(f); // copy: game may reuse its buffer
  };

  window.farskyGL15_glBufferDataInt = function (target, data) {
    var a = toInt32Array(data);
    if (!a) return;
    if (target === 0x8893) elementBufferData[boundElementBufferId] = new Uint32Array(a);
    else arrayBufferData[boundArrayBufferId] = new Float32Array(a);
  };

  window.farskyGL15_glBufferDataByte = function (target, data) {
    var b = toUint8Array(data);
    if (!b) return;
    byteBufferData[boundArrayBufferId] = b;
    if (target === 0x8893) elementBufferData[boundElementBufferId] = new Uint32Array(b);
    else arrayBufferData[boundArrayBufferId] = new Float32Array(b);
  };

  window.farskyGL15_glBufferSubData = function (target, offset, data) {
    var b = toUint8Array(data);
    if (!b) return;
    var cur = arrayBufferData[boundArrayBufferId];
    if (!cur) { arrayBufferData[boundArrayBufferId] = new Float32Array(b); return; }
    var f = new Float32Array(b);
    var start = Math.floor(offset / 4);
    for (var i = 0; i < f.length && start + i < cur.length; i++) cur[start + i] = f[i];
    cur._ver = (cur._ver | 0) + 1;
  };

  // TeaVM float[]/int[] arrive as {data: ...} or plain typed arrays.
  function toFloat32Array(data) {
    var raw = (data && data.data) ? data.data : data;
    if (!raw) return null;
    if (raw instanceof Float32Array) return new Float32Array(raw);
    if (raw instanceof Float64Array || Array.isArray(raw)) return new Float32Array(raw);
    if (raw instanceof Int8Array) return new Float32Array(raw);
    return null;
  }
  function toInt32Array(data) {
    var raw = (data && data.data) ? data.data : data;
    if (!raw) return null;
    if (raw instanceof Int32Array || raw instanceof Uint32Array) return new Int32Array(raw);
    if (Array.isArray(raw)) return new Int32Array(raw);
    return null;
  }

  // GL11 fixed-function vertex arrays (used by game/b/e terrain meshes).
  var clientVertex = false, clientTex = false, clientColor = false, clientNormal = false;
  var vertexPtr = { size: 3, type: 0x1406, stride: 0, offset: 0 };
  var texPtr = { size: 2, type: 0x1406, stride: 0, offset: 0 };
  var colorPtr = { size: 4, type: 0x1406, stride: 0, offset: 0 };
  var normalPtr = { size: 3, type: 0x1406, stride: 0, offset: 0 };

  window.farskyGL11_glEnableClientState = function (cap) {
    if (cap === 0x8074) clientVertex = true;
    else if (cap === 0x8075) clientNormal = true;
    else if (cap === 0x8076) clientColor = true;
    else if (cap === 0x8078) clientTex = true;
  };
  window.farskyGL11_glDisableClientState = function (cap) {
    if (cap === 0x8074) clientVertex = false;
    else if (cap === 0x8075) clientNormal = false;
    else if (cap === 0x8076) clientColor = false;
    else if (cap === 0x8078) clientTex = false;
  };
  window.farskyGL11_glVertexPointer = function (size, type, stride, pointer) {
    vertexPtr = { size: size, type: type, stride: stride, offset: pointer };
  };
  window.farskyGL11_glTexCoordPointer = function (size, type, stride, pointer) {
    texPtr = { size: size, type: type, stride: stride, offset: pointer };
  };
  window.farskyGL11_glNormalPointer = function (type, stride, pointer) {
    normalPtr = { size: 3, type: type, stride: stride, offset: pointer };
  };
  window.farskyGL11_glColorPointer = function (size, type, stride, pointer) {
    colorPtr = { size: size, type: type, stride: stride, offset: pointer };
  };

  // ---------- Fallback fixed-function backend (guaranteed-compiling ES 1.00) ----------
  // Draws terrain/objects with vertex colors only: seabed palette mixed by the
  // splat weights the game stores in gl_Color, plus linear distance fog.
  // No extensions, no sampler3D, no legacy fixed-function builtins required.
  function getFallbackInfo() {
    if (_fallbackInfo) return _fallbackInfo;
    if (!gl) return null;
    var vs = [
      'precision highp float;',
      'attribute vec4 a_Vertex;',
      'attribute vec3 a_Normal;',
      'attribute vec4 a_Color;',
      'attribute vec4 a_MultiTexCoord0;',
      'uniform mat4 u_ModelViewProjectionMatrix;',
      'uniform mat4 u_ModelViewMatrix;',
      'uniform mat3 u_NormalMatrix;',
      'varying vec4 v_Col;',
      'varying vec2 v_UV;',
      'varying float v_Dist;',
      'void main(){',
      '  vec4 mv = u_ModelViewMatrix * a_Vertex;',
      '  gl_Position = u_ModelViewProjectionMatrix * a_Vertex;',
      '  v_Col = a_Color;',
      '  v_UV = a_MultiTexCoord0.st;',
      '  v_Dist = length(mv.xyz);',
      '}'
    ].join('\n');
    var fs = [
      'precision highp float;',
      'varying vec4 v_Col;',
      'varying vec2 v_UV;',
      'varying float v_Dist;',
      'uniform vec3 u_fogColor;',
      'uniform vec2 u_fogRange;',
      'void main(){',
      '  vec4 splat = clamp(v_Col, 0.0, 1.0);',
      '  float sw = dot(splat, vec4(1.0));',
      '  vec3 sand = vec3(0.78, 0.72, 0.50);',
      '  vec3 rock = vec3(0.42, 0.36, 0.31);',
      '  vec3 dirt = vec3(0.36, 0.25, 0.17);',
      '  vec3 abyss = vec3(0.10, 0.10, 0.11);',
      '  vec3 col = sand * splat.r + rock * splat.g + dirt * splat.b + abyss * splat.a;',
      '  col = sw > 0.001 ? col / sw : sand;',
      '  float fog = clamp((v_Dist - u_fogRange.x) / max(1.0, u_fogRange.y - u_fogRange.x), 0.0, 1.0);',
      '  col = mix(col, u_fogColor, fog * 0.85);',
      '  gl_FragColor = vec4(col, 1.0);',
      '}'
    ].join('\n');
    var prog = createProgram(vs, fs);
    var info = {
      prog: prog,
      uniforms: {},
      attribs: {},
      broken: !prog,
      isFallback: true
    };
    _fallbackInfo = info;
    if (prog) {
      gl.useProgram(prog);
      var locFog = gl.getUniformLocation(prog, 'u_fogColor');
      var locRange = gl.getUniformLocation(prog, 'u_fogRange');
      if (locFog) gl.uniform3f(locFog, 0.0, 0.008, 0.016);
      if (locRange) gl.uniform2f(locRange, 120.0, 1600.0);
      applyFixedFunctionUniforms(info);
      if (RENDER_MODE === 'fallback') console.log('[farsky] backend: fallback fixed-function renderer active');
    } else {
      console.error('[farsky] fallback program failed to build');
    }
    return info;
  }

  function glModeToWebGL(mode) {
    if (mode === 0) return gl.POINTS;
    if (mode === 1) return gl.LINES;
    if (mode === 3) return gl.LINE_STRIP;
    if (mode === 4) return gl.TRIANGLES;
    if (mode === 5) return gl.TRIANGLE_STRIP;
    if (mode === 6) return gl.TRIANGLE_FAN;
    return gl.TRIANGLES;
  }

  var _customDrawCount = 0;
  var _customDrawWarned = false;
  function drawElementsCustom(info, mode, count, type, indices) {
    if (!gl || !info || !info.prog) return;
    var arr = arrayBufferData[boundArrayBufferId];
    var elem = elementBufferData[boundElementBufferId];
    if (!arr || !elem) { if (window.FARSKY_DEBUG) console.warn('[farsky] custom draw missing buffers'); return; }
    gl.useProgram(info.prog);
    applyFixedFunctionUniforms(info);
    setupCustomProgramAttribs(info);
    _customDrawCount++;
    if (_customDrawCount <= 3) {
      var err = gl.getError();
      console.log('[farsky] custom draw', _customDrawCount, 'mode', mode, 'count', count, 'prog', activeGameProgramId, 'tex3d', _tex3dCount, 'glErr', err);
      console.log('[farsky] mv', mvMatrix[0],mvMatrix[5],mvMatrix[10],mvMatrix[12],mvMatrix[13],mvMatrix[14], 'p', projMatrix[0],projMatrix[5],projMatrix[10],projMatrix[11],projMatrix[14]);
      console.log('[farsky] ptrs V', JSON.stringify(vertexPtr), clientVertex, 'T', JSON.stringify(texPtr), clientTex, 'N', JSON.stringify(normalPtr), clientNormal, 'C', JSON.stringify(colorPtr), clientColor);
    }

    // Element buffer
    if (!info._glEbo) info._glEbo = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, info._glEbo);
    if (mode !== 7 && elem._ebo && elem._eboCount === count) {
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, elem._ebo);
      gl.drawElements(glModeToWebGL(mode), count, elem._eboType, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
      return;
    }
    var idxArr;
    if (elem instanceof Uint16Array) idxArr = elem;
    else if (elem instanceof Uint32Array) {
      // WebGL2 supports UNSIGNED_INT; prefer it if values exceed 65535
      idxArr = elem;
    } else {
      idxArr = new Uint32Array(elem);
    }
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idxArr, gl.DYNAMIC_DRAW);
    var glType = gl.UNSIGNED_INT;
    if (idxArr instanceof Uint16Array) glType = gl.UNSIGNED_SHORT;
    else {
      // check range
      var maxv = 0;
      for (var ci = 0; ci < Math.min(idxArr.length, count); ci++) if (idxArr[ci] > maxv) maxv = idxArr[ci];
      if (maxv <= 65535) { idxArr = new Uint16Array(idxArr); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idxArr, gl.DYNAMIC_DRAW); glType = gl.UNSIGNED_SHORT; }
    }

    var drawMode = glModeToWebGL(mode);
    // QUADS/POLYGON need expansion if indices represent them; but VBO terrain uses TRIANGLES (4) typically.
    if (mode === 7) { // QUADS - expand
      var qidx = [];
      var raw = idxArr;
      for (var q = 0; q + 3 < Math.min(count, raw.length); q += 4) {
        qidx.push(raw[q], raw[q+1], raw[q+2], raw[q], raw[q+2], raw[q+3]);
      }
      var qarr = (maxv <= 65535) ? new Uint16Array(qidx) : new Uint32Array(qidx);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, qarr, gl.DYNAMIC_DRAW);
      gl.drawElements(gl.TRIANGLES, qarr.length, (qarr instanceof Uint16Array) ? gl.UNSIGNED_SHORT : gl.UNSIGNED_INT, 0);
    } else {
      if (mode !== 7 && elem instanceof Uint32Array && idxArr.length >= count) {
        var cn = Math.min(count, idxArr.length);
        elem._ebo = elem._ebo || gl.createBuffer(); elem._eboCount = count; elem._eboType = glType;
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, elem._ebo);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idxArr, gl.STATIC_DRAW);
      }
      gl.drawElements(drawMode, Math.min(count, idxArr.length), glType, 0);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
  }

  window.farskyGL11_glDrawElements = function (mode, count, type, indices) {
    if (!gl) return;
    var useFallback = FALLBACK_ACTIVE;
    var info = activeGameProgramId ? glPrograms[activeGameProgramId] : null;
    if (!FALLBACK_ACTIVE && info && info.broken && RENDER_MODE === 'auto') {
      useFallback = true;
      console.warn('[farsky] active program reported broken → fallback backend');
    }
    if (useFallback) info = getFallbackInfo();
    if (info && info.prog && arrayBufferData[boundArrayBufferId]) {
      try { drawElementsCustom(info, mode, count, type, indices); return; } catch (e) {
        console.error('[farsky] draw failed' + (useFallback ? ' (fallback)' : ''), e);
        if (!FALLBACK_ACTIVE && RENDER_MODE !== 'original') {
          var fb = getFallbackInfo();
          if (fb && fb.prog) { try { drawElementsCustom(fb, mode, count, type, indices); } catch (_e) { console.error('[farsky] fallback draw failed', _e); } }
          return;
        }
      }
    }

    var arr = arrayBufferData[boundArrayBufferId];
    var elem = elementBufferData[boundElementBufferId];
    if (!arr || !elem) return;

    function readVec(ptr, vi) {
      var strideF = ptr.stride ? ptr.stride / 4 : ptr.size;
      var base = Math.floor(ptr.offset / 4) + vi * strideF;
      return base;
    }
    function comp(vi, ptr, k, fallback, enabled) {
      if (!enabled) return fallback;
      var b = readVec(ptr, vi) + k;
      return (b >= 0 && b < arr.length) ? arr[b] : fallback;
    }

    var idx = [];
    var want = Math.min(count, elem.length);
    for (var e = 0; e < want; e++) idx.push(elem[e]);

    var flat = [];
    function pushVertex(vi) {
      flat.push(
        comp(vi, vertexPtr, 0, 0, clientVertex), comp(vi, vertexPtr, 1, 0, clientVertex), comp(vi, vertexPtr, 2, 0, clientVertex),
        clientTex ? comp(vi, texPtr, 0, 0, true) : 0,
        clientTex ? comp(vi, texPtr, 1, 0, true) : 0,
        clientColor ? comp(vi, colorPtr, 0, 1, true) : 1,
        clientColor ? comp(vi, colorPtr, 1, 1, true) : 1,
        clientColor ? comp(vi, colorPtr, 2, 1, true) : 1,
        clientColor ? comp(vi, colorPtr, 3, 1, true) : 1
      );
    }
    var drawMode = gl.TRIANGLES;
    if (mode === 1) drawMode = gl.LINES;
    else if (mode === 0) drawMode = gl.POINTS;

    if (mode === 4) { /* TRIANGLES */
      for (var i = 0; i < idx.length; i++) pushVertex(idx[i]);
    } else if (mode === 5) { /* TRIANGLE_STRIP */
      for (var s = 0; s + 2 < idx.length; s++) {
        if (s % 2 === 0) { pushVertex(idx[s]); pushVertex(idx[s + 1]); pushVertex(idx[s + 2]); }
        else { pushVertex(idx[s + 1]); pushVertex(idx[s]); pushVertex(idx[s + 2]); }
      }
    } else if (mode === 6 || mode === 8) { /* FAN / POLYGON */
      for (var f = 1; f + 1 < idx.length; f++) { pushVertex(idx[0]); pushVertex(idx[f]); pushVertex(idx[f + 1]); }
    } else if (mode === 7) { /* QUADS */
      for (var q = 0; q + 3 < idx.length; q += 4) {
        var o = [0, 1, 2, 0, 2, 3];
        for (var t = 0; t < 6; t++) pushVertex(idx[q + o[t]]);
      }
    } else if (mode === 1) { /* LINES */
      for (var l = 0; l < idx.length; l++) pushVertex(idx[l]);
    } else if (mode === 3) { /* LINE_STRIP */
      for (var ls = 0; ls + 1 < idx.length; ls++) { pushVertex(idx[ls]); pushVertex(idx[ls + 1]); }
    } else {
      for (var a = 0; a < idx.length; a++) pushVertex(idx[a]);
    }
    emitImmediateVerts(flat, drawMode);
  };

  // ---------- GL20 shaders (handle-based) ----------
  var glObjects = {};        // handle id -> WebGLShader/WebGLProgram/WebGLUniformLocation
  var glPrograms = {};       // program handle id -> {prog, uniforms:{}, attribs:{}, translated:boolean}
  var nextGlId = 1;
  var activeGameProgramId = 0;

  function glNewHandle(obj) { var id = nextGlId++; glObjects[id] = obj; return id; }
  function glGet(id) { return id ? glObjects[id] : null; }

  // Fixed-function matrix helpers for custom shaders
  function mat4Inverse(a) {
    var out = new Float32Array(16);
    var a00=a[0],a01=a[1],a02=a[2],a03=a[3],a10=a[4],a11=a[5],a12=a[6],a13=a[7],
        a20=a[8],a21=a[9],a22=a[10],a23=a[11],a30=a[12],a31=a[13],a32=a[14],a33=a[15];
    var b00=a00*a11-a01*a10,b01=a00*a12-a02*a10,b02=a00*a13-a03*a10,b03=a01*a12-a02*a11,
        b04=a01*a13-a03*a11,b05=a02*a13-a03*a12,b06=a20*a31-a21*a30,b07=a20*a32-a22*a30,
        b08=a20*a33-a23*a30,b09=a21*a32-a22*a31,b10=a21*a33-a23*a31,b11=a22*a33-a23*a32;
    var det=b00*b11-b01*b10+b02*b09+b03*b08-b04*b07+b05*b06;
    if (!det) return identityMat();
    det = 1.0/det;
    out[0]=(a11*b11-a12*b10+a13*b09)*det; out[1]=(a02*b10-a01*b11-a03*b09)*det;
    out[2]=(a31*b05-a32*b04+a33*b03)*det; out[3]=(a22*b04-a21*b05-a23*b03)*det;
    out[4]=(a12*b08-a10*b11-a13*b07)*det; out[5]=(a00*b11-a02*b08+a03*b07)*det;
    out[6]=(a32*b02-a30*b05-a33*b01)*det; out[7]=(a20*b05-a22*b02+a23*b01)*det;
    out[8]=(a10*b10-a11*b08+a13*b06)*det; out[9]=(a01*b08-a00*b10-a03*b06)*det;
    out[10]=(a30*b04-a31*b02+a33*b00)*det; out[11]=(a21*b02-a20*b04-a23*b00)*det;
    out[12]=(a11*b07-a10*b09-a12*b06)*det; out[13]=(a00*b09-a01*b07+a02*b06)*det;
    out[14]=(a31*b01-a30*b03-a32*b00)*det; out[15]=(a20*b03-a21*b01+a22*b00)*det;
    return out;
  }
  function mat4Transpose(a) {
    var o = new Float32Array(16);
    o[0]=a[0];o[1]=a[4];o[2]=a[8];o[3]=a[12]; o[4]=a[1];o[5]=a[5];o[6]=a[9];o[7]=a[13];
    o[8]=a[2];o[9]=a[6];o[10]=a[10];o[11]=a[14]; o[12]=a[3];o[13]=a[7];o[14]=a[11];o[15]=a[15];
    return o;
  }
  function mat3FromMat4(a) {
    return new Float32Array([a[0],a[1],a[2], a[4],a[5],a[6], a[8],a[9],a[10]]);
  }

  function translateGLSL110toES300(src, isFrag) {
    if (!src) return src;
    // If already ES 3.00, leave alone
    if (/^\s*#version\s+300\s+es/m.test(src)) return src;
    var s = String(src).replace(/\r/g, '');
    var out = '';
    var lines = s.split('\n');
    var i = 0;
    // Replace #version line
    if (lines.length && /^\s*#version/.test(lines[0])) { i = 1; }
    out += '#version 300 es\n';
    if (isFrag) out += 'precision highp float;\nprecision highp int;\nprecision highp sampler3D;\n';

    // Inject legacy fixed-function compatibility
    if (isFrag) {
      out += 'in vec4 v_FrontColor;\n';
      out += 'in vec4 v_TexCoord0;\nin vec4 v_TexCoord1;\nin vec4 v_TexCoord2;\nin vec4 v_TexCoord3;\n';
      out += 'in vec3 v_Normal;\nin vec3 v_Position;\n';
      out += 'out vec4 fragColor;\n';
      out += '#define gl_FragColor fragColor\n';
      out += '#define gl_Color v_FrontColor\n';
      out += 'vec4 _glTexCoord[4];\n#define gl_TexCoord _glTexCoord\n';
      out += '#define texture3D texture\n';
      out += '#define texture2D texture\n';
      out += '#define textureCube texture\n';
    } else {
      out += 'in vec4 a_Vertex;\nin vec3 a_Normal;\nin vec4 a_Color;\nin vec4 a_MultiTexCoord0;\nin vec4 a_MultiTexCoord1;\n';
      out += 'out vec4 v_FrontColor;\nout vec4 v_TexCoord0;\nout vec4 v_TexCoord1;\nout vec4 v_TexCoord2;\nout vec4 v_TexCoord3;\n';
      out += 'out vec3 v_Normal;\nout vec3 v_Position;\n';
      out += 'uniform mat4 u_ModelViewProjectionMatrix;\nuniform mat4 u_ModelViewMatrix;\nuniform mat4 u_ProjectionMatrix;\nuniform mat3 u_NormalMatrix;\n';
      out += '#define gl_Vertex a_Vertex\n#define gl_Normal a_Normal\n#define gl_Color a_Color\n';
      out += '#define gl_MultiTexCoord0 a_MultiTexCoord0\n#define gl_MultiTexCoord1 a_MultiTexCoord1\n';
      out += '#define gl_ModelViewProjectionMatrix u_ModelViewProjectionMatrix\n';
      out += '#define gl_ModelViewMatrix u_ModelViewMatrix\n#define gl_ProjectionMatrix u_ProjectionMatrix\n';
      out += '#define gl_NormalMatrix u_NormalMatrix\n';
      out += '#define gl_FrontColor v_FrontColor\n';
      out += 'vec4 _glTexCoord[4];\n#define gl_TexCoord _glTexCoord\n';
    }

    var body = lines.slice(i).join('\n');
    body = body.replace(/\bvarying\b/g, isFrag ? 'in' : 'out');
    body = body.replace(/\battribute\b/g, 'in');
    // texture3D/texture2D -> texture in ES3
    body = body.replace(/\btexture3D\s*\(/g, 'texture(');
    body = body.replace(/\btexture2DLod\s*\(/g, 'textureLod(');
    // keep texture2D(...) as texture(...) in frag via define, but in body too is fine
    body = body.replace(/\btexture2D\s*\(/g, 'texture(');
    body = body.replace(/\btextureCube\s*\(/g, 'texture(');

    // GLSL ES 3.00: 'texture' is a builtin function; uniforms/vars named 'texture' shadow it.
    // Rename sampler/variable identifier `texture` when NOT used as a function call `texture(`.
    body = body.replace(/\btexture\b(?!\s*\()/g, 'u_texture');

    if (isFrag) {
      // setup gl_TexCoord array from varyings at start of main
      body = body.replace(/void\s+main\s*\([^)]*\)\s*\{/,
        'void main(){ gl_TexCoord[0]=v_TexCoord0; gl_TexCoord[1]=v_TexCoord1; gl_TexCoord[2]=v_TexCoord2; gl_TexCoord[3]=v_TexCoord3;');
    } else {
      body = body.replace(/\bftransform\s*\(\s*\)/g, '(u_ModelViewProjectionMatrix * a_Vertex)');
      body = body.replace(/\bgl_Position\s*=\s*([^;]+);/g, function (m, rhs) {
        return 'gl_Position = ' + rhs + '; v_TexCoord0 = gl_TexCoord[0]; v_TexCoord1 = gl_TexCoord[1]; v_TexCoord2 = gl_TexCoord[2]; v_TexCoord3 = gl_TexCoord[3]; v_Normal = a_Normal; v_Position = (u_ModelViewMatrix * a_Vertex).xyz;';
      });
      // Ensure gl_FrontColor/texcoord defaults if shader didn't set them
      body = body.replace(/void\s+main\s*\([^)]*\)\s*\{/,
        'void main(){ gl_TexCoord[0]=a_MultiTexCoord0; gl_TexCoord[1]=a_MultiTexCoord1; gl_TexCoord[2]=vec4(0.0); gl_TexCoord[3]=vec4(0.0); gl_FrontColor = a_Color;');
    }

    // Fix reserved/ES3 issues: 'filter' can be problematic in some cases? keep as-is.
    return out + body;
  }

  function applyFixedFunctionUniforms(info) {
    if (!gl || !info || !info.prog) return;
    var prog = info.prog;
    function u(name) {
      if (info.uniforms[name] !== undefined) return info.uniforms[name];
      var loc = gl.getUniformLocation(prog, name);
      info.uniforms[name] = loc;
      return loc;
    }
    var mvp = mat4Mult(projMatrix, mvMatrix);
    var locMVP = u('u_ModelViewProjectionMatrix'); if (locMVP) gl.uniformMatrix4fv(locMVP, false, mvp);
    var locMV = u('u_ModelViewMatrix'); if (locMV) gl.uniformMatrix4fv(locMV, false, mvMatrix);
    var locP = u('u_ProjectionMatrix'); if (locP) gl.uniformMatrix4fv(locP, false, projMatrix);
    var nmat = mat3FromMat4(mat4Transpose(mat4Inverse(mvMatrix)));
    var locN = u('u_NormalMatrix'); if (locN) gl.uniformMatrix3fv(locN, false, nmat);
  }

  function setupCustomProgramAttribs(info) {
    if (!gl || !info || !info.prog) return;
    var prog = info.prog;
    var arr = arrayBufferData[boundArrayBufferId];
    if (!arr) return;
    // Create/upload a real GL buffer for the bound array data
    // Per-array GL buffer cache: upload only when the array is new or modified.
    if (!(arr instanceof Float32Array)) { arr = new Float32Array(arr); arrayBufferData[boundArrayBufferId] = arr; }
    if (!arr._vbo) { arr._vbo = gl.createBuffer(); arr._vboVer = -1; }
    gl.bindBuffer(gl.ARRAY_BUFFER, arr._vbo);
    if (arr._vboVer !== (arr._ver | 0)) { gl.bufferData(gl.ARRAY_BUFFER, arr, gl.STATIC_DRAW); arr._vboVer = arr._ver | 0; }

    // Clear stale attribute state left by previously drawn programs.
    for (var ai = 0; ai < 8; ai++) gl.disableVertexAttribArray(ai);
    function bindAttr(names, ptr, enabled, sizeFallback) {
      if (!enabled) {
        var dl = -1;
        for (var di = 0; di < names.length && dl < 0; di++) dl = gl.getAttribLocation(prog, names[di]);
        if (dl >= 0) {
          if (names[0] === 'a_Color') gl.vertexAttrib4f(dl, immediateModeColor[0], immediateModeColor[1], immediateModeColor[2], immediateModeColor[3]);
          else if (names[0] === 'a_Normal') gl.vertexAttrib3f(dl, 0, 0, 1);
          else if (names[0] === 'a_MultiTexCoord0') gl.vertexAttrib4f(dl, 0, 0, 0, 1);
        } if (!_customDrawWarned && window.FARSKY_DEBUG) console.warn('[farsky] attr disabled', names[0]); return; }
      var loc = -1;
      for (var i = 0; i < names.length; i++) {
        loc = gl.getAttribLocation(prog, names[i]);
        if (loc >= 0) break;
      }
      if (loc < 0) { if (!_customDrawWarned) { console.warn('[farsky] attr not found', names[0]); } return; }
      var stride = ptr.stride || (ptr.size * 4);
      var type = gl.FLOAT;
      if (ptr.type === 0x1401) type = gl.UNSIGNED_BYTE; // GL_UNSIGNED_BYTE
      else if (ptr.type === 0x1406) type = gl.FLOAT;
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, ptr.size || sizeFallback, type, type === gl.UNSIGNED_BYTE, stride, ptr.offset || 0);
    }
    bindAttr(['a_Vertex', 'gl_Vertex'], vertexPtr, clientVertex, 3);
    bindAttr(['a_Normal', 'gl_Normal'], normalPtr, clientNormal, 3);
    bindAttr(['a_Color', 'gl_Color'], colorPtr, clientColor, 4);
    bindAttr(['a_MultiTexCoord0', 'gl_MultiTexCoord0'], texPtr, clientTex, 2);
    _customDrawWarned = true;
  }

  window.farskyGL20_glCreateShader = function (type) {
    if (!gl) return 0;
    var s = gl.createShader(type === 0x8B31 ? gl.VERTEX_SHADER : gl.FRAGMENT_SHADER);
    if (!s) return 0;
    var id = glNewHandle(s);
    glObjects[id + ':type'] = (type === 0x8B31 ? 'vert' : 'frag');
    return id;
  };

  window.farskyGL20_glShaderSource = function (shader, source) {
    var s = glGet(shader);
    if (!s || source == null) return;
    var src = String(source);
    var isFrag = glObjects[shader + ':type'] === 'frag';
    src = translateGLSL110toES300(src, isFrag);
    glObjects[shader + ':src'] = src;
    gl.shaderSource(s, src);
  };

  window.farskyGL20_glCompileShader = function (shader) {
    var s = glGet(shader);
    if (!s) { _brokenShaders[shader] = true; return; }
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      _brokenShaders[shader] = true;
      console.error('[farsky] shader compile error', shader, gl.getShaderInfoLog(s));
      console.error(glObjects[shader + ':src']);
    }
  };

  window.farskyGL20_glGetShaderi = function (shader, pname) {
    var s = glGet(shader);
    if (!s) return 0;
    if (pname === 0x8B81) return gl.getShaderParameter(s, gl.COMPILE_STATUS) ? 1 : 0; // COMPILE_STATUS
    if (pname === 0x8B84) { var log = gl.getShaderInfoLog(s) || ''; return log.length; } // INFO_LOG_LENGTH
    try { return gl.getShaderParameter(s, pname) | 0; } catch(e) { return 0; }
  };

  window.farskyGL20_glGetShaderInfoLog = function (shader) {
    var s = glGet(shader);
    return s ? (gl.getShaderInfoLog(s) || '') : '';
  };

  window.farskyGL20_glDeleteShader = function (shader) {
    var s = glGet(shader);
    if (s) gl.deleteShader(s);
  };

  window.farskyGL20_glCreateProgram = function () {
    if (!gl) return 0;
    var p = gl.createProgram();
    if (!p) return 0;
    var id = glNewHandle(p);
    glPrograms[id] = { prog: p, uniforms: {}, attribs: {}, translated: true };
    return id;
  };

  window.farskyGL20_glAttachShader = function (program, shader) {
    var p = glGet(program), s = glGet(shader);
    if (p && s) {
      gl.attachShader(p, s);
      if (_brokenShaders[shader]) {
        var info = glPrograms[program];
        if (info) info.broken = true;
      }
    }
  };

  window.farskyGL20_glLinkProgram = function (program) {
    var p = glGet(program);
    if (!p) return;
    gl.linkProgram(p);
    var info = glPrograms[program];
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      if (info) info.broken = true;
      console.error('[farsky] program link error', program, gl.getProgramInfoLog(p));
    }
  };

  window.farskyGL20_glValidateProgram = function (program) {
    var p = glGet(program);
    if (p) try { gl.validateProgram(p); } catch(e) {}
  };

  window.farskyGL20_glGetProgrami = function (program, pname) {
    var p = glGet(program);
    if (!p) return 0;
    if (pname === 0x8B82) return gl.getProgramParameter(p, gl.LINK_STATUS) ? 1 : 0; // LINK_STATUS
    if (pname === 0x8B83) return gl.getProgramParameter(p, gl.VALIDATE_STATUS) ? 1 : 0; // VALIDATE_STATUS
    if (pname === 0x8B84) { var log = gl.getProgramInfoLog(p) || ''; return log.length; }
    try { return gl.getProgramParameter(p, pname) | 0; } catch(e) { return 0; }
  };

  window.farskyGL20_glGetProgramInfoLog = function (program) {
    var p = glGet(program);
    return p ? (gl.getProgramInfoLog(p) || '') : '';
  };

  window.farskyGL20_glUseProgram = function (program) {
    if (!gl) return;
    activeGameProgramId = program || 0;
    var p = glGet(program);
    gl.useProgram(p || null);
  };

  window.farskyGL20_glDeleteProgram = function (program) {
    var p = glGet(program);
    if (p) gl.deleteProgram(p);
    delete glPrograms[program];
    if (activeGameProgramId === program) activeGameProgramId = 0;
  };

  function getUniformLocHandle(program, name) {
    var info = glPrograms[program];
    var p = glGet(program);
    if (!p) return 0;
    var key = 'u:' + name;
    if (info && info.uniforms[key] !== undefined) {
      var cached = info.uniforms[key];
      return cached ? cached._hid : 0;
    }
    var loc = gl.getUniformLocation(p, String(name));
    if (!loc) { if (info) info.uniforms[key] = null; return 0; }
    var hid = glNewHandle(loc);
    loc._hid = hid;
    loc._progId = program;
    if (info) info.uniforms[key] = loc;
    return hid;
  }

  function ensureUniformProgram(loc) {
    if (!loc || !loc._progId) return;
    var cur = gl.getParameter(gl.CURRENT_PROGRAM);
    var want = glGet(loc._progId);
    if (want && cur !== want) gl.useProgram(want);
  }

  window.farskyGL20_glGetUniformLocation = function (program, name) {
    return getUniformLocHandle(program, name);
  };

  window.farskyGL20_glGetAttribLocation = function (program, name) {
    var p = glGet(program);
    if (!p) return -1;
    return gl.getAttribLocation(p, String(name));
  };

  window.farskyGL20_glUniform1i = function (location, v0) {
    var loc = glGet(location); if (loc) { ensureUniformProgram(loc); gl.uniform1i(loc, v0); }
  };
  window.farskyGL20_glUniform1f = function (location, v0) {
    var loc = glGet(location); if (loc) { ensureUniformProgram(loc); gl.uniform1f(loc, v0); }
  };
  window.farskyGL20_glUniform2f = function (location, x, y) {
    var loc = glGet(location); if (loc) { ensureUniformProgram(loc); gl.uniform2f(loc, x, y); }
  };
  window.farskyGL20_glUniform3f = function (location, x, y, z) {
    var loc = glGet(location); if (loc) { ensureUniformProgram(loc); gl.uniform3f(loc, x, y, z); }
  };
  window.farskyGL20_glUniform4f = function (location, x, y, z, w) {
    var loc = glGet(location); if (loc) { ensureUniformProgram(loc); gl.uniform4f(loc, x, y, z, w); }
  };
  window.farskyGL20_glUniformMatrix4fv = function (location, transpose, data) {
    var loc = glGet(location); if (!loc) return;
    var arr = toFloat32Array(data);
    if (arr) { ensureUniformProgram(loc); gl.uniformMatrix4fv(loc, !!transpose, arr); }
  };

  window.farskyGL20_glEnableVertexAttribArray = function (index) {
    if (gl && index >= 0) gl.enableVertexAttribArray(index);
  };
  window.farskyGL20_glDisableVertexAttribArray = function (index) {
    if (gl && index >= 0) gl.disableVertexAttribArray(index);
  };
  window.farskyGL20_glVertexAttribPointer = function (index, size, type, normalized, stride, pointer) {
    if (gl && index >= 0) gl.vertexAttribPointer(index, size, type, !!normalized, stride, pointer);
  };

  // ---------- Keyboard ----------
  // LWJGL key codes (org.lwjgl.input.Keyboard) vs DOM keyCode.
  var keysDown = {};       // LWJGL code -> true (for isKeyDown)
  var keyQueue = [];       // pending {key: LWJGL, state: bool} events
  var currentEventKey = 0;
  var currentEventState = false;

  var domToLwjgl = {
    8: 14, 9: 15, 13: 28, 27: 1, 32: 57, 16: 42, 17: 29, 18: 56, 20: 58,
    37: 203, 38: 200, 39: 205, 40: 208,
    48: 11, 49: 2, 50: 3, 51: 4, 52: 5, 53: 6, 54: 7, 55: 8, 56: 9, 57: 10,
    65: 30, 66: 48, 67: 46, 68: 32, 69: 18, 70: 33, 71: 34, 72: 35, 73: 23,
    74: 36, 75: 37, 76: 38, 77: 50, 78: 49, 79: 24, 80: 25, 81: 16, 82: 19,
    83: 31, 84: 20, 85: 22, 86: 47, 87: 17, 88: 45, 89: 21, 90: 44,
    112: 59, 113: 60, 114: 61, 115: 62, 116: 63, 117: 64, 118: 65, 119: 66,
    120: 67, 121: 68, 122: 87, 123: 88,
    186: 39, 187: 13, 188: 51, 189: 12, 190: 52, 191: 53, 192: 41,
    219: 26, 220: 43, 221: 27, 222: 40
  };

  var lwjglToDom = {};
  for (var dc in domToLwjgl) { lwjglToDom[domToLwjgl[dc]] = parseInt(dc, 10); }
  // Some DOM codes collide (Shift/Ctrl/Alt); prefer the left-hand LWJGL codes above.

  var lwjglToName = {
    1: 'ESCAPE', 2: '1', 3: '2', 4: '3', 5: '4', 6: '5', 7: '6', 8: '7', 9: '8', 10: '9', 11: '0',
    12: 'MINUS', 13: 'EQUALS', 14: 'BACK', 15: 'TAB', 16: 'Q', 17: 'W', 18: 'E', 19: 'R', 20: 'T',
    21: 'Y', 22: 'U', 23: 'I', 24: 'O', 25: 'P', 26: 'LBRACKET', 27: 'RBRACKET', 28: 'RETURN',
    29: 'LCONTROL', 30: 'A', 31: 'S', 32: 'D', 33: 'F', 34: 'G', 35: 'H', 36: 'J', 37: 'K', 38: 'L',
    39: 'SEMICOLON', 40: 'APOSTROPHE', 41: 'GRAVE', 42: 'LSHIFT', 43: 'BACKSLASH', 44: 'Z', 45: 'X',
    46: 'C', 47: 'V', 48: 'B', 49: 'N', 50: 'M', 51: 'COMMA', 52: 'PERIOD', 53: 'SLASH',
    54: 'RSHIFT', 56: 'LMENU', 57: 'SPACE', 58: 'CAPITAL', 59: 'F1', 60: 'F2', 61: 'F3', 62: 'F4',
    63: 'F5', 64: 'F6', 65: 'F7', 66: 'F8', 67: 'F9', 68: 'F10', 87: 'F11', 88: 'F12',
    200: 'UP', 203: 'LEFT', 205: 'RIGHT', 208: 'DOWN'
  };

  window.addEventListener('keydown', function (e) {
    var lw = domToLwjgl[e.keyCode];
    if (lw === undefined) lw = 0;
    keysDown[lw] = true;
    keyQueue.push({ key: lw, state: true });
  }, true);
  window.addEventListener('keyup', function (e) {
    var lw = domToLwjgl[e.keyCode];
    if (lw === undefined) lw = 0;
    keysDown[lw] = false;
    keyQueue.push({ key: lw, state: false });
  }, true);

  window.farskyKeyboardCreate = function () {
    keysDown = {};
    keyQueue = [];
    currentEventKey = 0;
    currentEventState = false;
  };

  window.farskyKeyboardDestroy = function () {
    keysDown = {};
    keyQueue = [];
  };

  window.farskyKeyboardPoll = function () {
    // events are already captured via listeners
  };

  window.farskyKeyboardIsKeyDown = function (keyCode) {
    return !!keysDown[keyCode];
  };

  window.farskyKeyboardNext = function () {
    if (keyQueue.length === 0) return false;
    var ev = keyQueue.shift();
    currentEventKey = ev.key;
    currentEventState = ev.state;
    return true;
  };
  window.farskyKeyboardGetEventKeyState = function () { return currentEventState; };
  window.farskyKeyboardGetEventKey = function () { return currentEventKey; };

  // ---------- Mouse ----------
  // LWJGL Mouse coordinates are bottom-origin (game computes
  // y = Display.getHeight() - Mouse.getY() and expects top-origin UI
  // coords). The canvas CSS size may differ from the logical 1920x1080
  // (aspect-fit scaling), so browser pixels are scaled by
  // logical/css at event and query time.
  var mouseTopX = 0, mouseTopY = 0; // logical, top-origin
  var mouseDX = 0, mouseDY = 0, mouseWheel = 0;
  var mouseButtons = {};
  var _pointerGrabbed = false; // true while pointer lock is held (mouse look mode)

  var _wantGrab = false; // game asked for a grabbed (FPS) cursor
  var _skipMoves = 0;    // drop the first movement events after a lock change (browser spikes)
  function requestLock() {
    if (!canvas || !canvas.requestPointerLock || document.pointerLockElement) return;
    try {
      // Raw (unaccelerated) deltas where supported; fall back to the plain call.
      var r = canvas.requestPointerLock({ unadjustedMovement: true });
      if (r && r.catch) r.catch(function () {
        try { var r2 = canvas.requestPointerLock(); if (r2 && r2.catch) r2.catch(function () {}); } catch (e) { /* ignore */ }
      });
    } catch (e) {
      try { var r3 = canvas.requestPointerLock(); if (r3 && r3.catch) r3.catch(function () {}); } catch (e2) { /* ignore */ }
    }
  }
  // The game calls Mouse.setGrabbed(...) every frame: act only on a change,
  // otherwise lock requests/exits churn and the cursor jumps.
  function setPointerGrabbed(g) {
    g = !!g;
    if (g === _wantGrab) return;
    _wantGrab = g;
    if (g) {
      requestLock();
      if (canvas) canvas.style.cursor = 'none';
    } else {
      try { if (document.pointerLockElement && document.exitPointerLock) document.exitPointerLock(); } catch (e) { /* ignore */ }
      if (canvas) canvas.style.cursor = '';
    }
  }
  // Lock is dropped when the tab/window loses focus (or Esc); re-lock on the next click.
  window.addEventListener('mousedown', function () {
    if (_wantGrab) requestLock();
  }, true);
  document.addEventListener('pointerlockchange', function () {
    _pointerGrabbed = !!document.pointerLockElement;
    _skipMoves = 2;
    if (canvas) canvas.style.cursor = (_pointerGrabbed || _wantGrab) ? 'none' : '';
  });

  canvas = null; // will be set on display create

  function updateCanvas() {
    canvas = document.getElementById('farsky-canvas');
  }

  function mouseScale() {
    updateCanvas();
    if (!canvas) return { sx: 1, sy: 1, left: 0, top: 0, width: width, height: height };
    var rect = canvas.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return { sx: 1, sy: 1, left: rect.left, top: rect.top, width: rect.width, height: rect.height };
    return { sx: width / rect.width, sy: height / rect.height, left: rect.left, top: rect.top, width: rect.width, height: rect.height };
  }

  window.addEventListener('mousemove', function (e) {
    var s = mouseScale();
    if (!canvas) return;
    if (_pointerGrabbed && typeof e.movementX === 'number') {
      // Pointer-locked mouse look: use raw movement deltas (positive-up Y).
      if (_skipMoves > 0) { _skipMoves--; return; }
      var mx = e.movementX, my = e.movementY;
      if (Math.abs(mx) > 400 || Math.abs(my) > 400) return; // browser spike
      mouseDX += mx * s.sx;
      mouseDY += -my * s.sy;
      mouseTopX = Math.max(0, Math.min(width, mouseTopX + mx * s.sx));
      mouseTopY = Math.max(0, Math.min(height, mouseTopY - my * s.sy));
      return;
    }
    var nx = (e.clientX - s.left) * s.sx;
    var ny = (e.clientY - s.top) * s.sy;
    // Game wants a grabbed cursor but the lock is not held yet (needs a click):
    // track position only, no look delta, so there is no jump on lock.
    if (!_wantGrab) {
      mouseDX += nx - mouseTopX;
      mouseDY += -(ny - mouseTopY);
    }
    mouseTopX = nx;
    mouseTopY = ny;
  }, true);

  // Re-sync the absolute cursor on every click so the hit position always
  // matches the pointer, even after a resize/zoom change or a missed move.
  function syncAbsolute(e) {
    if (_pointerGrabbed) return;
    var s = mouseScale();
    if (!canvas) return;
    var nx = (e.clientX - s.left) * s.sx, ny = (e.clientY - s.top) * s.sy;
    mouseTopX = nx; mouseTopY = ny;
  }
  window.addEventListener('mousedown', function (e) { syncAbsolute(e); mouseButtons[e.button] = true; }, true);
  window.addEventListener('mouseup', function (e) { syncAbsolute(e); mouseButtons[e.button] = false; }, true);
  window.addEventListener('wheel', function (e) {
    mouseWheel += (e.deltaY < 0 ? 120 : (e.deltaY > 0 ? -120 : 0));
  }, true);

  window.farskyMouseCreate = function () {
    updateCanvas();
    mouseTopX = 0; mouseTopY = 0; mouseDX = 0; mouseDY = 0; mouseWheel = 0; mouseButtons = {};
  };

  window.farskyMouseDestroy = function () {
    mouseButtons = {};
  };

  window.farskyMousePoll = function () {
    mouseDX = 0;
    mouseDY = 0;
    mouseWheel = 0;
  };

  window.farskyMouseIsButtonDown = function (button) {
    return !!mouseButtons[button];
  };

  window.farskyMouseGetX = function () { return Math.round(mouseTopX); };
  window.farskyMouseGetY = function () { return Math.round(height - mouseTopY); };
  window.farskyMouseGetDX = function () {
    if (takenX !== frameId) { takenX = frameId; outX = takeLook(0); return outX; }
    return 0; // later sub-steps of the same frame: motion already delivered
  };
  window.farskyMouseGetDY = function () {
    if (takenY !== frameId) { takenY = frameId; outY = takeLook(1); return outY; }
    return 0;
  };
  window.farskyMouseGetDWheel = function () { return mouseWheel; };
  window.farskyMouseSetGrabbed = function (grabbed) { updateCanvas(); setPointerGrabbed(!!grabbed); };
  window.farskyMouseIsGrabbed = function () { return _pointerGrabbed; };
  window.farskyMouseIsInsideWindow = function () { return true; };

  // ---------- OpenAL (Web Audio) shims ----------
  // Java AL10 mints ids; we keep AudioBuffers keyed by buffer id and
  // per-source state (gain node, buffer slot, queue). alBufferData receives
  // decoded PCM bytes as a TeaVM byte[] (see toUint8Array).
  var alSources = {}; // source id -> {gain, bufferId, queue, node, playing, startTime, offset}
  var alGain = {};    // source id -> GainNode

  function decodePcm(u8, format, freq) {
    var mono = (format === 0x1100 || format === 0x1101);
    var channels = mono ? 1 : 2;
    var bits = (format === 0x1101 || format === 0x1103) ? 16 : 8;
    var frames = Math.floor(u8.length / (channels * (bits / 8)));
    var buf = audioCtx.createBuffer(channels, Math.max(1, frames), freq || 44100);
    for (var c = 0; c < channels; c++) {
      var ch = buf.getChannelData(c);
      for (var i = 0; i < frames; i++) {
        var pos = (i * channels + c) * (bits / 8);
        if (bits === 16) {
          var v16 = (u8[pos] | (u8[pos + 1] << 8));
          if (v16 >= 32768) v16 -= 65536;
          ch[i] = v16 / 32768;
        } else {
          ch[i] = ((u8[pos] & 255) - 128) / 128;
        }
      }
    }
    return buf;
  }

  function playAlSource(entry) {
    if (!audioCtx || !entry) return;
    if (audioCtx.state === 'suspended') audioCtx.resume();
    stopAlNode(entry);
    var ab = entry.bufferId != null ? buffers[entry.bufferId] : null;
    var stream = false;
    if (!ab) {
      // Streamed audio: consume the queue in order.
      if (entry.queue && entry.queue.length) {
        ab = entry.queue.shift();
        stream = true;
      }
    }
    if (!ab) { entry.playing = false; return; }
    var node = audioCtx.createBufferSource();
    node.buffer = ab;
    node.loop = !stream && !!entry.looping;
    node.playbackRate.value = entry.pitch || 1;
    var out = alGain[entry.id];
    if (!out) {
      out = audioCtx.createGain();
      out.gain.value = entry.gain != null ? entry.gain : 1;
      out.connect(audioCtx.destination);
      alGain[entry.id] = out;
    }
    entry.node = node;
    entry.ab = ab;
    node.connect(out);
    node.onended = function () {
      if (entry.node !== node) return;
      entry.node = null;
      entry.playing = false;
      // Streamed chunks: continue with the next queued buffer.
      if (entry.queue && entry.queue.length) {
        playAlSource(entry);
      } else {
        entry.startTime = 0;
      }
    };
    entry.startTime = audioCtx.currentTime;
    node.start(0);
    entry.playing = true;
  }

  function stopAlNode(entry) {
    if (entry && entry.node) {
      try { entry.node.stop(); } catch (e) { }
      try { entry.node.disconnect(); } catch (e) { }
      entry.node = null;
      entry.playing = false;
    }
  }

  // Ids are minted in Java; register entries lazily.
  function alEntry(id) {
    var e = alSources[id];
    if (!e) {
      e = { id: id, gain: 1, pitch: 1, looping: false, bufferId: null, queue: [], node: null, playing: false, startTime: 0 };
      alSources[id] = e;
    }
    return e;
  }

  window.farskyAL10_alGenSources = function (n, arr, offset) {
    ensureAudio();
    for (var i = 0; i < n; i++) alEntry(arr[offset + i]);
  };

  window.farskyAL10_alDeleteSources = function (n, arr, offset) {
    var a = (arr && arr.data) ? arr.data : arr;
    for (var i = 0; i < n; i++) {
      var id = a[offset + i];
      var e = alSources[id];
      if (e) stopAlNode(e);
      delete alGain[id];
      delete alSources[id];
    }
  };

  window.farskyAL10_alDeleteSource = function (source) {
    var e = alSources[source];
    if (e) stopAlNode(e);
    delete alGain[source];
    delete alSources[source];
  };

  window.farskyAL10_alSourcei = function (source, param, value) {
    var e = alEntry(source);
    if (param === 0x1009) { // AL_BUFFER
      e.bufferId = value || null;
    } else if (param === 0x1007) { // AL_LOOPING
      e.looping = (value === 1);
    }
  };

  window.farskyAL10_alSourcef = function (source, param, value) {
    var e = alEntry(source);
    if (param === 0x100A) { // AL_GAIN
      e.gain = value;
      var g = alGain[source];
      if (g) g.gain.value = value;
    } else if (param === 0x1003) { // AL_PITCH
      e.pitch = value;
      if (e.node) e.node.playbackRate.value = value;
    }
  };

  window.farskyAL10_alSourcePlay = function (source) {
    ensureAudio();
    if (!audioCtx) return;
    var e = alEntry(source);
    playAlSource(e);
  };

  window.farskyAL10_alSourceStop = function (source) {
    var e = alSources[source];
    if (e) stopAlNode(e);
  };

  window.farskyAL10_alSourcePause = function (source) {
    stopAlNode(alSources[source]);
  };

  window.farskyAL10_alGenBuffers = function (n, arr, offset) {
    for (var i = 0; i < n; i++) { /* ids minted in Java; nothing to do */ }
  };

  window.farskyAL10_alDeleteBuffers = function (n, arr, offset) {
    var a = (arr && arr.data) ? arr.data : arr;
    for (var i = 0; i < n; i++) delete buffers[a[offset + i]];
  };

  window.farskyAL10_alDeleteBuffer = function (buffer) {
    delete buffers[buffer];
  };

  window.farskyAL10_alBufferData = function (buffer, format, data, freq) {
    ensureAudio();
    if (!audioCtx) return;
    var u8 = toUint8Array(data);
    if (!u8 || u8.length === 0) return;
    try {
      buffers[buffer] = decodePcm(u8, format, freq);
    } catch (e) {
      if (window.FARSKY_DEBUG) console.warn('[farsky] alBufferData decode failed', e);
    }
  };

  window.farskyAL10_alGetError = function () { return 0; };

  window.farskyAL10_alGetSourcei = function (source, param) {
    var e = alSources[source];
    if (param === 0x1010) { // AL_SOURCE_STATE
      return (e && e.playing) ? 0x1012 : 0x1014; // PLAYING / STOPPED
    }
    if (param === 0x1009) return (e && e.bufferId != null) ? e.bufferId : 0; // AL_BUFFER
    return 0;
  };

  window.farskyAL10_alGetSourcef = function (source, param) {
    var e = alSources[source];
    if (param === 0x100A) return e ? e.gain : 1;
    if (param === 0x1003) return e ? e.pitch : 1;
    if (param === 0x1024) { // AL_SEC_OFFSET
      if (!e || !e.playing || !e.startTime || !audioCtx) return 0;
      return audioCtx.currentTime - e.startTime;
    }
    return 0;
  };

  window.farskyAL10_alGetBufferi = function (buffer, param) {
    var ab = buffers[buffer];
    if (!ab) return 0;
    if (param === 0x1100 || param === 0x1101 || param === 0x1102 || param === 0x1103) {
      var bits = 16; // our PCM buffers are 32-bit float, expose 16-bit mono/stereo
      return ab.numberOfChannels === 1 ? 0x1101 : 0x1103;
    }
    if (param === 0x1105) return ab.length; // AL_SIZE
    if (param === 0x1106) return ab.sampleRate; // AL_FREQUENCY
    if (param === 0x1107) return ab.numberOfChannels; // AL_CHANNELS
    if (param === 0x1108) return bits; // AL_BITS
    return 0;
  };

  window.farskyAL10_alListener = function (param, count, data) { /* positional audio not simulated */ };

  window.farskyAL10_alSourceQueueBuffers = function (source, queue) {
    var e = alEntry(source);
    ensureAudio();
    if (!audioCtx) return;
    var n = (queue && queue.data) ? queue.data.length : (queue ? queue.length : 0);
    for (var i = 0; i < n; i++) {
      var bid = (queue.data) ? queue.data[i] : queue[i];
      if (buffers[bid]) e.queue.push(buffers[bid]);
    }
  };

  window.farskyGLU_gluOrtho2D = function (left, right, bottom, top) {
    // Forward to the ortho projection used by the immediate-mode renderer.
    window.farskyGL11_glOrtho(left, right, bottom, top, -1, 1);
  };
  window.farskyGLU_gluPerspective = function (fovy, aspect, zNear, zFar) {
    return farskyGLU_gluPerspectiveReal(fovy, aspect, zNear, zFar);
  };

  window.farskyGL11_glMultMatrix = function (matrix) {
    return farskyGL11_glMultMatrixReal(matrix);
  };
  function width0() { return width; }
  function height0() { return height; }
  window.farskyGL11_glCopyTexImage2D = function (target, level, internalformat, x, y, width, height, border) {
    if (!gl) return;
    // Copy the current framebuffer into the bound 2D texture (scene capture for post effects).
    var ifmt = (internalformat === 0x1907 || internalformat === 0x8051 || internalformat === 3) ? gl.RGB : gl.RGBA;
    // Game coords are logical; the framebuffer is logical * devicePixelRatio.
    // Copying only the logical-size corner made post-effect passes draw a
    // magnified, offset ghost of the scene over the real one.
    var kx = canvas.width / width0(), ky = canvas.height / height0();
    try {
      gl.copyTexImage2D(glTarget(target), level, ifmt, Math.round(x * kx), Math.round(y * ky),
        Math.max(1, Math.round(width * kx)), Math.max(1, Math.round(height * ky)), 0);
    } catch (e) { console.error('[farsky] copyTexImage2D failed', e, width, height); }
  };

  window.farskyGL20_glValidateProgram = function (program) {
    var p = glGet(program);
    if (p) { try { gl.validateProgram(p); } catch (e) { /* ignore */ } }
  };

  window.farskyMouseHasWheel = function () { return true; };

  window.farskyKeyboardGetKeyName = function (key) { return lwjglToName[key] || ''; };

  window.farskyAL_destroy = function () { /* no-op */ };

  window.farskyALC10_alcOpenDevice = function () { return 1; };
  window.farskyALC10_alcCreateContext = function () { return 1; };
  window.farskyALC10_alcMakeContextCurrent = function () { return true; };
  window.farskyALC10_alcDestroyContext = function () {};
  window.farskyALC10_alcCloseDevice = function () { return true; };
  window.farskyALC10_alcGetError = function () { return 0; };

  // ---------- Sys ----------
  window.farskySys_getTime = function () {
    return performance.now();
  };

  window.farskySys_sleep = function (ms) {
    // busy-wait spin (matches TeaVM shim behavior)
    var start = performance.now();
    while (performance.now() - start < ms) { /* spin */ }
  };

})();
