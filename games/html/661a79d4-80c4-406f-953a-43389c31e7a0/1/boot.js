// Boot sequence for the recompiled engine.
// per-game settings come from that game's java_world.js (cfg.game); Candy Crush Friends otherwise
const GAME = Object.assign({pkg: 'com.king.candycrushsaga', dirs: ['files', 'cache', 'app_storage', 'shared_prefs'],
                            chdir: '/assets'}, cfg.game || {});
const PKG = GAME.pkg;
const DATA_DIR = '/data/data/' + PKG;
const DEBUG = /[?&]debug=1/.test(location.search);

function mangle(s) {
  return s.replace(/_/g, '_1').replace(/;/g, '_2').replace(/\[/g, '_3').replace(/\//g, '_');
}

const MB = n => (n / 1048576).toFixed(n < 10485760 ? 1 : 0);

const progressFor = (label, base, span) => m => {
  if (m.type === 'inflate') { UI.progress(base + span, label.replace('Downloading', 'Unpacking') + '…'); return; }
  const f = m.total ? m.have / m.total : 0;
  UI.progress(base + span * f, (m.type === 'retry' ? 'Connection lost, resuming… ' : label + ' ')
    + `${MB(m.have)} / ${MB(m.total)} MB`);
};

// game code: compiled straight from the stored copy, downloaded only when it changed
cfg.instantiateWasm = (imports, receive) => {
  (async () => {
    const onProgress = progressFor('Downloading game code', 0.02, 0.55);
    let resp = await AssetStore.response('game.wasm', 'application/wasm', onProgress);
    if (!resp) resp = fetch('game.wasm');
    UI.progress(0.58, 'Compiling game code…');
    const {instance, module} = await WebAssembly.instantiateStreaming(resp, imports);
    receive(instance, module);
  })().catch(e => { console.error(e); UI.fail('Could not load the game code: ' + (e.message || e)); });
  return {};
};

window.boot = (async () => {
  try {
    UI.progress(0.02, 'Loading game code…');
    const M = await createGame(cfg);
    window.M = M;
    out('[page] module ready', 'o');

    const base = M._rt_reserve();
    if (!base) throw new Error('guest memory reservation failed');
    const img = await AssetStore.bytes('image.bin', progressFor('Downloading game image', 0.6, 0.1));
    new Uint8Array(M.wasmMemory.buffer).set(img, base);
    out(`[page] guest image ${MB(img.length)} MB at 0x${base.toString(16)}`);

    // game assets: one download, kept on disk, read on demand
    const assets = await AssetStore.openAssets(progressFor('Downloading game data', 0.7, 0.2));
    const FS = M.FS;
    UI.progress(0.92, 'Preparing files…');
    M.assets = assets.mount(FS);
    out(`[page] assets: ${assets.index.apk ? 'APK zip at ' + assets.index.apk : assets.index.files.length + ' files'} (${assets.mode === 'disk' ? 'on disk, loaded on demand' : 'in memory'})`);

    // persistent app data (saves, settings) in IndexedDB
    FS.mkdirTree(DATA_DIR);
    try {
      FS.mount(M.IDBFS || FS.filesystems.IDBFS, {}, DATA_DIR);
      await new Promise(res => FS.syncfs(true, err => { if (err) out('[page] save load: ' + err, 'w'); res(); }));
    } catch (e) { out('[page] IDBFS unavailable: ' + e, 'w'); }
    for (const d of [...GAME.dirs.map(x => DATA_DIR + '/' + x), '/sdcard/Android/data/' + PKG + '/cache',
                     '/sdcard/Android/data/' + PKG + '/files', '/tmp'])
      FS.mkdirTree(d);
    // Candy Crush opens assets with relative paths ("res_output/...")
    if (GAME.chdir) FS.chdir(GAME.chdir);

    // save to IndexedDB only after the game changed something under DATA_DIR
    let dirty = false, syncing = false;
    const inData = p => typeof p === 'string' && p.startsWith(DATA_DIR);
    for (const op of ['write', 'unlink', 'rename', 'mkdir', 'rmdir', 'truncate', 'ftruncate']) {
      const orig = FS[op];
      FS[op] = function (a, ...rest) {
        const p = a && typeof a === 'object' ? a.path : a;
        if (inData(p) || (op === 'rename' && inData(rest[0]))) dirty = true;
        return orig.call(this, a, ...rest);
      };
    }
    const sync = (force) => {
      if (syncing || (!dirty && !force)) return;
      dirty = false; syncing = true;
      FS.syncfs(false, () => { syncing = false; });
    };
    cfg.java.syncFs = () => sync(true);
    setInterval(sync, 5000);
    addEventListener('pagehide', () => sync(true));
    addEventListener('visibilitychange', () => { if (document.hidden) sync(true); });

    M.java_native = (cls, name) => {
      let fn = M.ccall('jni_find_native', 'number', ['string', 'string'], [cls, name]);
      if (!fn) fn = M.ccall('rt_lookup_export', 'number', ['string'], ['Java_' + mangle(cls) + '_' + mangle(name)]);
      return fn >>> 0;
    };
    // views over linear memory that stay valid after it grows
    M.heap = () => { const b = M.wasmMemory.buffer; if (!M._h8 || M._h8.buffer !== b) M._h8 = new Uint8Array(b); return M._h8; };
    M.jstr = s => M.ccall('jni_new_string', 'number', ['string'], [String(s)]);
    M.jget = h => { const p = M._jni_get_string(h); return p ? M.UTF8ToString(p) : null; };

    if (/[?&]trace=1/.test(location.search)) { M._hle_set_log(1); cfg.java.traceFiles = true; }
    if (!M._rt_gl_attach()) throw new Error('WebGL2 is not available in this browser');
    if (/[?&]glcheck=1/.test(location.search)) M._rt_gl_check(1);
    if (/[?&]nosound=1/.test(location.search) && M._rt_sl_disable) M._rt_sl_disable(1);

    UI.progress(0.96, 'Starting…');
    out('[page] running constructors ...');
    if (GAME.loadOrder) M.ccall('rt_setenv', 'number', ['string', 'string'], ['RT_INIT_ORDER', GAME.loadOrder.map(b => '0x' + b.toString(16)).join(',')]);
    M._rt_boot();

    const env = M._jni_env_addr(), vm = M._jni_vm_addr();
    M.envAddr = env; M.vmAddr = vm;
    // every library's JNI_OnLoad in load order when the build lists them (jni_onload.json),
    // else the first one found
    let onloads = null;
    try { const r = await fetch('jni_onload.json'); if (r.ok) onloads = await r.json(); } catch (e) {}
    if (!onloads || !onloads.length) onloads = [M.ccall('rt_lookup_export', 'number', ['string'], ['JNI_OnLoad']) >>> 0];
    if (GAME.loadOrder) {
      const mod = a => Math.max(...GAME.loadOrder.filter(b => b <= a));
      onloads.sort((x, y) => GAME.loadOrder.indexOf(mod(x)) - GAME.loadOrder.indexOf(mod(y)));
    }
    for (const jol of onloads) {
      const v = M._rt_call8(jol, BigInt(vm), 0n, 0n, 0n, 0n, 0n, 0n, 0n);
      out('[page] JNI_OnLoad @0x' + jol.toString(16) + ' -> 0x' + BigInt.asUintN(32, v).toString(16), 'o');
    }

    // ?nostart=1: load everything but do not start the game (testing lifted functions from the console)
    if (/[?&]nostart=1/.test(location.search)) { out("[page] nostart: game not started"); window.M = M; return; }
    if (window.startApp) await window.startApp(M);
    UI.ready(M);
    if (window.TitleCredit) TitleCredit.init(M, cfg.java, cfg.canvas).catch(e => console.warn('[credit]', e));
  } catch (e) {
    console.error(e);
    out('[page] ' + (e && e.message || e), 'e');
    UI.fail(String(e && e.message || e));
  }
})();
