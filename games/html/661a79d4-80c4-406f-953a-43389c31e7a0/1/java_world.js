// Java side of Flow Free (Big Duck Games, package com.bigduckgames.flow) for the browser.
// The game is cocos2d-iphone + Noodlecake's own UIKit/Foundation port, started through cocos2d's
// Java shell (Cocos2dxRenderer on a GLSurfaceView, ES 1). Reimplemented here: the renderer
// start-up and frame loop, touches, app lifecycle (UIApplication), text (NoodleBitmap),
// device answers, preferences, and quiet stand-ins for ads / analytics / store SDKs.
cfg.java = cfg.java || {methods: {}, fields: {}, ctors: {}, objects: {}, seen: {}};
(() => {
  const J = cfg.java, m = J.methods;
  const PKG = 'com.bigduckgames.flow';
  // libraries in System.loadLibrary order (constructors and JNI_OnLoad run in this order)
  const LOAD_ORDER = [0x5a20000, 0x4670000, 0x46b0000, 0x4c90000, 0x4cd0000, 0x4fa0000, 0x5030000, 0x5250000,
                      0x5600000, 0x5650000, 0x5a00000, 0x56f0000, 0x5690000, 0x55b0000, 0x4000000];
  cfg.game = {pkg: PKG, dirs: ['files', 'cache', 'shared_prefs', 'Documents', 'Library'], chdir: '/assets', loadOrder: LOAD_ORDER};
  const M = () => cfg;
  const S = h => M().jget(h);
  const out = (t, k) => (typeof window.out === 'function' ? window.out(t, k) : console.log(t));
  const jobj = c => M().ccall('jni_java_object', 'number', ['string'], [c]);

  // ---------------------------------------------------------------- arrays
  J.arr = (t, vals) => {
    const esz = {Z: 1, B: 1, C: 2, S: 2, I: 4, J: 8, F: 4, D: 8}[t];
    const h = M().ccall('jni_new_prim_array', 'number', ['number', 'number', 'string'], [esz, vals.length, '[' + t]);
    const p = M()._jni_array_data(h);
    const dv = new DataView(M().heap().buffer);
    vals.forEach((v, i) => {
      const a = p + i * esz;
      if (t === 'I') dv.setInt32(a, v, true); else if (t === 'F') dv.setFloat32(a, v, true);
      else if (t === 'J') dv.setBigInt64(a, BigInt(v), true); else if (t === 'D') dv.setFloat64(a, v, true);
      else if (esz === 2) dv.setInt16(a, v, true); else dv.setInt8(a, v);
    });
    return h;
  };
  const byteArray = (u8) => {
    const h = M().ccall('jni_new_prim_array', 'number', ['number', 'number', 'string'], [1, u8.length, '[B']);
    M().heap().set(u8, M()._jni_array_data(h));
    return h;
  };

  // ---------------------------------------------------------------- SharedPreferences (localStorage)
  const PREFS_KEY = 'ff.prefs';
  let prefs = {};
  try { prefs = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}'); } catch (e) { prefs = {}; }
  let saveT = 0;
  const savePrefs = () => { clearTimeout(saveT); saveT = setTimeout(() => { try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch (e) {} }, 50); };
  addEventListener('pagehide', () => { try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch (e) {} });
  J.prefs = () => prefs;

  // ---------------------------------------------------------------- device
  const W = 720, H = 1280;
  const lang = (navigator.language || 'en-US').split('-')[0], country = (navigator.language || 'en-US').split('-')[1] || 'US';
  J.fields['android/os/Build$VERSION.SDK_INT'] = 30;
  J.fields['android/os/Build.MANUFACTURER'] = () => M().jstr('Google');
  J.fields['android/os/Build.MODEL'] = () => M().jstr('Pixel 4');
  J.fields['android/os/Build.BRAND'] = () => M().jstr('google');
  J.fields['android/os/Build.DEVICE'] = () => M().jstr('flame');
  J.fields['android/os/Build$VERSION.RELEASE'] = () => M().jstr('11');
  m['*.getPackageName'] = () => PKG;
  m['*.getApplicationContext'] = () => J.activity || jobj('com/noodlecake/flow/flow');
  m['*.getAssets'] = () => jobj('android/content/res/AssetManager');
  m['java/util/Locale.getDefault'] = () => jobj('java/util/Locale');
  m['java/util/Locale.getLanguage'] = () => lang;
  m['java/util/Locale.getCountry'] = () => country;
  m['java/util/Locale.toString'] = () => lang + '_' + country;
  m['java/util/TimeZone.getDefault'] = () => jobj('java/util/TimeZone');
  m['java/util/TimeZone.getID'] = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  m['java/util/TimeZone.getRawOffset'] = () => -new Date().getTimezoneOffset() * 60000;
  m['java/lang/System.currentTimeMillis'] = () => BigInt(Date.now());

  // ---------------------------------------------------------------- UIKit (com.noodlecake.lib)
  const UK = 'com/noodlecake/lib/UIKit';
  m[UK + '.isTablet'] = () => false;
  m[UK + '.enableAccelerometer'] = () => {};
  m[UK + '.disableAccelerometer'] = () => {};
  m[UK + '.convertDpToPx'] = (s, [v]) => Math.round(Number(v) * 2.625);
  m[UK + '.convertPxToDp'] = (s, [v]) => Math.round(Number(v) / 2.625);
  m[UK + '.isDeviceLocked'] = () => false;
  m[UK + '.getActivity'] = () => J.activity || 0;
  m[UK + '.getContext'] = () => J.activity || 0;
  const UD = 'com/noodlecake/lib/uikit/UIDevice';
  m[UD + '.getModel'] = () => 'Pixel 4';
  m[UD + '.getSystemVersion'] = () => '11';
  m[UD + '.getSystemName'] = () => 'Android';
  m[UD + '.getName'] = () => 'Pixel 4';
  m[UD + '.getUniqueIdentifier'] = () => devId();
  m[UD + '.getOrientation'] = () => 1;
  m[UD + '.getScreenWidth'] = () => W;
  m[UD + '.getScreenHeight'] = () => H;
  m[UD + '.getScreenDensity'] = () => 2.625;
  m[UD + '.getDensityDpi'] = () => 420;
  function devId() {
    let id = localStorage.getItem('ff.devid');
    if (!id) { id = crypto.randomUUID(); try { localStorage.setItem('ff.devid', id); } catch (e) {} }
    return id;
  }
  m['com/noodlecake/lib/uikit/UIAlertView.show'] = (s, a) => out('[alert] ' + a.map(x => { try { return S(x); } catch (e) { return x; } }).join(' | '), 'w');
  m['com/noodlecake/lib/uikit/UIAlertView.showAlertView'] = m['com/noodlecake/lib/uikit/UIAlertView.show'];

  // ---------------------------------------------------------------- text (NoodleBitmap.createTextBitmap)
  // createTextBitmap(String text, String font, int size, int align, int width, int height):
  // draws with Canvas2D and hands premultiplied RGBA to nativeInitBitmapDC(potW, potH, w, h, byte[])
  const fontsLoaded = new Map();
  function fontFamily(name) {
    if (!/\.(ttf|otf)$/i.test(name)) return /bold/i.test(name) ? 'Roboto-Bold.ttf' : (name || 'sans-serif');
    if (fontsLoaded.has(name)) return fontsLoaded.get(name);
    const fam = 'ff_' + fontsLoaded.size;
    fontsLoaded.set(name, fam + ', sans-serif');
    for (const p of [name, '/assets/' + name, '/assets/fonts/' + name.split('/').pop()]) {
      try {
        const bytes = M().FS.readFile(p);
        const ff = new FontFace(fam, bytes);
        ff.load().then(f => document.fonts.add(f)).catch(e => console.warn('[font]', name, e));
        break;
      } catch (e) {}
    }
    return fam + ', sans-serif';
  }
  // preload the APK fonts so the first labels already use them
  J.preloadFonts = () => { for (const f of ['Roboto-Regular.ttf', 'Roboto-Bold.ttf', 'Roboto-Light.ttf', 'Roboto-Thin.ttf']) fontFamily(f); };
  const tc = document.createElement('canvas');
  const tx = tc.getContext('2d', {willReadFrequently: true});
  const pot = v => { let p = 1; while (p < v) p <<= 1; return p; };
  function layout(text, font, size, align, w0, h0) {
    const px = Math.max(1, Number(size));
    const fam = fontFamily(S(font) || '');
    tx.font = `${px}px ${fam}`;
    const str = (S(text) || '') === '' ? ' ' : S(text);
    const asc = Math.ceil(px * 0.93), desc = Math.ceil(px * 0.25), lh = asc + desc;
    const maxW = Number(w0) | 0, maxH = Number(h0) | 0;
    let lines = [];
    for (const para of str.split('\n')) {
      if (!maxW || Math.ceil(tx.measureText(para).width) <= maxW) { lines.push(para); continue; }
      let cur = '';
      for (const word of para.split(/(\s+)/)) {
        const t = cur + word;
        if (cur && Math.ceil(tx.measureText(t).width) > maxW) { lines.push(cur.trimEnd()); cur = word.trimStart(); } else cur = t;
      }
      lines.push(cur);
    }
    if (maxH) { const n = Math.max(1, Math.floor(maxH / lh)); if (lines.length > n) lines = lines.slice(0, n); }
    const width = Math.max(1, ...lines.map(l => Math.ceil(tx.measureText(l).width)));
    return {px, fam, lines, asc, lh, width, total: lh * lines.length};
  }
  const NB = 'com/noodlecake/lib/font/NoodleBitmap';
  m[NB + '.getTextHeight'] = (s, [text, font, size, align, w, h]) => layout(text, font, size, align, w, h).total;
  m[NB + '.createTextBitmap'] = (s, [text, font, size, align, w, h]) => {
    const L = layout(text, font, size, align, w, h);
    const hh = Number(h) | 0 || L.total;
    const bw = pot(L.width), bh = pot(hh);
    tc.width = bw; tc.height = bh;
    tx.clearRect(0, 0, bw, bh);
    tx.font = `${L.px}px ${L.fam}`;
    tx.fillStyle = '#fff';
    tx.textBaseline = 'alphabetic';
    const al = Number(align);
    tx.textAlign = al === 50 ? 'right' : al === 51 ? 'center' : 'left';
    const x = al === 50 ? L.width : al === 51 ? L.width / 2 : 0;
    let y = L.asc;
    for (const l of L.lines) { tx.fillText(l, x, y); y += L.lh; }
    const d = new Uint8Array(tx.getImageData(0, 0, bw, bh).data.buffer);
    for (let i = 0; i < d.length; i += 4) { const a = d[i + 3]; if (a !== 255) { d[i] = d[i] * a / 255; d[i + 1] = d[i + 1] * a / 255; d[i + 2] = d[i + 2] * a / 255; } }
    const init = M().java_native(NB, 'nativeInitBitmapDC');
    J.callStatic(init, NB, bw, bh, L.width, hh, byteArray(d));
  };

  // ---------------------------------------------------------------- the game's helpers: offline, no ads, no store
  const FL = 'com/noodlecake/flow';
  m[FL + '/AdManager.*'] = () => 0;
  m['*.isAdReady'] = () => false;
  m['*.isInterstitialReady'] = () => false;
  m['*.isRewardedReady'] = () => false;
  m['*.isRewardedAdReady'] = () => false;
  m['*.isNetworkAvailable'] = () => false;
  m['*.isConnected'] = () => false;
  m[FL + '/utils/ConfigHelper.getString'] = (s, a) => { const d = a[a.length - 1]; try { return S(d) || ''; } catch (e) { return ''; } };
  m[FL + '/utils/ConfigHelper.getBool'] = (s, a) => !!a[a.length - 1];
  m[FL + '/utils/ConfigHelper.getLong'] = (s, a) => BigInt(a[a.length - 1] || 0);
  m[FL + '/utils/ConfigHelper.getInt'] = (s, a) => Number(a[a.length - 1] || 0);
  m[FL + '/utils/ConfigHelper.getDouble'] = (s, a) => Number(a[a.length - 1] || 0);
  m[FL + '/utils/DateHelper.currentTimeMillis'] = () => BigInt(Date.now());
  // GNUstep Foundation asks Java for its folders: Documents (saves, NSUserDefaults), tmp, the APK
  const GC = 'gnustep/foundation/Common';
  m[GC + '.getDocumentsDir'] = () => '/data/data/' + PKG + '/files';
  m[GC + '.getTmpDir'] = () => '/data/data/' + PKG + '/cache';
  m[GC + '.getPackageDir'] = () => 0;              // no APK file: Foundation then reads resources from /assets
  m[GC + '.getPackageName'] = () => PKG;
  m[GC + '.getAppLabel'] = () => 'Flow';
  m[GC + '.getVersionName'] = () => '5.6';
  m[GC + '.getVersionCode'] = () => '560';
  m[GC + '.getDefaultLanguageString'] = () => lang || 'en';
  m[GC + '.getDefaultCountryString'] = () => country;
  m[FL + '/flow.getIsTablet'] = () => false;
  m[FL + '/flow.getVersionName'] = () => '5.6';
  m[FL + '/utils/ConfigHelper.getAndroidSDKVersion'] = () => 30;
  // DateHelper: day numbers count local calendar days from 2001-01-01 (day 1)
  const REF = new Date(2001, 0, 1);
  const dayNo = sec => { const d = new Date(sec * 1000); const a = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()), b = Date.UTC(2001, 0, 1); return Math.max(Math.round((a - b) / 86400000) + 1, 1); };
  m[FL + '/utils/DateHelper.getDayNumber'] = (s, [d]) => dayNo(Number(d));
  m[FL + '/utils/DateHelper.getTimeWithDayNumber'] = (s, [i]) => new Date(2001, 0, 1 + Math.max(Number(i), 1) - 1).getTime() / 1000;
  m[FL + '/utils/DateHelper.ticksForDate'] = (s, [str]) => { const t = Date.parse(S(str) || ''); return isNaN(t) ? 0 : Math.floor(t / 1000); };
  m[FL + '/utils/DateHelper.getLocalizedDateString'] = (s, [d]) => new Date(Number(d) * 1000).toLocaleDateString(undefined, {month: 'long', day: 'numeric', year: 'numeric'});
  void REF;
  // notifications / cloud saves / Google Play / analytics: off
  const FN = 'com/bigduckgames/flow/FlowNotificationManager';
  m[FN + '.getSystemPermissionGranted'] = () => false;
  m[FN + '.removeNotificationAlarms'] = () => {};
  m[FN + '.clearNotifications'] = () => {};
  m[FN + '.showSystemEnablePrompt'] = () => {};
  m[FN + '.checkAndRequestPermission'] = () => {};
  m[FL + '/utils/CloudStorageHelper.loadCloudData'] = () => {};
  m[FL + '/utils/CloudStorageHelper.saveCloudData'] = () => {};
  m[FL + '/utils/CloudStorageHelper.hasLoadedSuccessfully'] = () => false;
  m[FL + '/utils/CloudStorageHelper.shouldLoadOnConnection'] = () => false;
  const NG = 'com/noodlecake/noodlenews/NoodlecakeGameActivity';
  m[NG + '.isGoogleAPIConnected'] = () => false;
  m[NG + '.shouldGoogleAPIConnect'] = () => false;
  m[NG + '.setAnimationInterval'] = () => {};
  m['com/noodlecake/noodlenews/Popup.setPlatform'] = () => {};
  m['com/noodlecake/lib/UIKit.handlePendingUrls'] = () => {};
  m[FL + '/AdManager.hasInterstitial'] = () => false;
  m[FL + '/AdManager.hasRewardedVideo'] = () => false;
  for (const n of ['setSoundVolumePercent', 'showAds', 'hideAds', 'loadInterstitial', 'loadRewardedVideo', 'showInterstitial', 'showRewardedVideo', 'showBanner', 'hideBanner'])
    m[FL + '/AdManager.' + n] = () => {};
  for (const n of ['setUserProperty', 'logCrashlytics', 'logEvent', 'fetchRemoteConfigData', 'setCrashlyticsCustomValue', 'setUserId'])
    m[FL + '/utils/FirebaseHelper.' + n] = () => {};
  for (const n of ['logEvent', 'endTimedEvent', 'onStartSession', 'onEndSession', 'setUserId'])
    m['com/flurry/android/FlurryAgent.' + n] = () => 0;
  m['com/flurry/android/FlurryAgent$UserProperties.set'] = () => {};
  m['com/google/firebase/perf/FirebasePerformance.getInstance'] = () => jobj('com/google/firebase/perf/FirebasePerformance');
  m['com/google/firebase/perf/FirebasePerformance.isPerformanceCollectionEnabled'] = () => false;
  m['java/util/HashMap.put'] = () => 0;
  m['android/os/Bundle.putString'] = () => {};
  const PW = 'com/noodlecake/iap/PurchaseWrapper';
  for (const n of ['addConsumableSku', 'initializeConsumableSkus', 'requestProductDetails', 'restorePurchases'])
    m[PW + '.' + n] = () => {};
  m['com/noodlecake/noodlenews/NoodlecakeGameActivity.getVersionCode'] = () => 560;
  m['com/noodlecake/noodlenews/NoodlecakeGameActivity.getVersionName'] = () => '5.6';

  // ---------------------------------------------------------------- start-up (flow.onCreate -> GLSurfaceView)
  window.startApp = async (Mod) => {
    const env = BigInt(Mod.envAddr);
    const klass = c => BigInt(Mod.ccall('jni_find_class', 'number', ['string'], [c]));
    const fn = (c, n) => { const a = Mod.java_native(c, n); if (!a) throw new Error('native not found: ' + c + '.' + n); return a; };
    const opt = (c, n) => Mod.java_native(c, n);
    const call = (f, ...args) => { while (args.length < 7) args.push(0n); return Mod._rt_call8(f, env, ...args.map(BigInt)); };
    J.callStatic = (f, c, ...args) => call(f, klass(c), ...args);
    const activity = Mod.ccall('jni_java_object', 'number', ['string'], ['com/noodlecake/flow/flow']);
    J.activity = activity;
    const canvas = cfg.canvas;
    canvas.width = W; canvas.height = H;
    Mod.onGuestTrap = (pc, what) => {
      Error.stackTraceLimit = 80;
      const fns = (new Error().stack || '').split('\n').map(l => (/(f_[0-9a-f]+)/.exec(l) || [])[1]).filter(Boolean);
      out('[app] trap ' + what + ' stack: ' + fns.join(' < '), 'e');
    };
    J.preloadFonts();

    const CR = 'org/cocos2dx/lib/Cocos2dxRenderer', UA = 'com/noodlecake/lib/uikit/UIApplication';
    const crCls = klass(CR), uaCls = klass(UA);
    out(`[app] Cocos2dxRenderer.nativeInit(${W}, ${H})`);
    call(fn(CR, 'nativeInit'), crCls, W, H);
    call(fn(CR, 'nativeSurfaceChanged'), crCls, W, H);
    const life = n => { const f = opt(UA, n); if (f) J.later.push(() => { out('[app] UIApplication.' + n); call(f, uaCls); }); };
    J.later = J.later || [];
    life('appWillEnterForeground');
    life('appDidBecomeActive');
    addEventListener('pagehide', () => { const f = opt(UA, 'appWillResignActive'), g = opt(UA, 'appDidEnterBackground');
      try { if (f) call(f, uaCls); if (g) call(g, uaCls); } catch (e) {} if (J.syncFs) J.syncFs(); });

    const render = fn(CR, 'nativeRender');
    const tBegin = fn(CR, 'nativeTouchesBegin'), tEnd = fn(CR, 'nativeTouchesEnd');
    const tMove = fn(CR, 'nativeTouchesMove'), tCancel = fn(CR, 'nativeTouchesCancel');
    const ids = new Map(); let nextId = 0;
    const pos = e => { const r = canvas.getBoundingClientRect(); return [(e.clientX - r.left) * W / r.width, (e.clientY - r.top) * H / r.height]; };
    J.pending = [];
    let audioStarting = false;
    const startAudio = () => {
      if (audioStarting || !window.AudioOut) return;
      audioStarting = true;
      AudioOut.start(Mod).then(a => { J.audio = a; out('[audio] started at ' + a.ctx.sampleRate + ' Hz', 'o'); })
        .catch(e => { out('[audio] could not start: ' + e, 'e'); audioStarting = false; });
    };
    J.startAudio = startAudio;
    canvas.addEventListener('pointerdown', e => {
      startAudio(); try { canvas.setPointerCapture(e.pointerId); } catch (x) {}
      const id = nextId++ & 7; ids.set(e.pointerId, id);
      J.pending.push(['b', id, ...pos(e)]); e.preventDefault();
    });
    canvas.addEventListener('pointermove', e => { const id = ids.get(e.pointerId); if (id !== undefined) { J.pending.push(['m', id, ...pos(e)]); e.preventDefault(); } });
    const up = kind => e => { const id = ids.get(e.pointerId); if (id === undefined) return; ids.delete(e.pointerId); J.pending.push([kind, id, ...pos(e)]); e.preventDefault(); };
    canvas.addEventListener('pointerup', up('e'));
    canvas.addEventListener('pointercancel', up('c'));
    // Escape = Android back (KEYCODE_BACK 4)
    const key = opt(CR, 'nativeKeyDown');
    if (key) addEventListener('keydown', e => { if (e.key === 'Escape' && !e.repeat) J.later.push(() => call(key, crCls, 4)); });

    let frames = 0;
    const frame = (now) => {
      try {
        for (const f of J.later.splice(0)) f();
        const t = BigInt(Math.round(performance.now() * 1e6));
        for (const [k, id, x, y] of J.pending.splice(0)) {
          if (k === 'b') Mod._rt_call_iff4(tBegin, env, crCls, BigInt(id), x, y, t);
          else if (k === 'e') Mod._rt_call_iff4(tEnd, env, crCls, BigInt(id), x, y, t);
          else { const f = k === 'm' ? tMove : tCancel; call(f, crCls, J.arr('I', [id]), J.arr('F', [x]), J.arr('F', [y]), t); }
        }
        call(render, crCls);
        if (J.audio) J.audio.pump(); else Mod._sl_pump();
      } catch (e) {
        out('[app] frame threw: ' + e, 'e'); console.error(e); return;
      }
      frames++;
      if (frames === 3) document.getElementById('credit')?.classList.add('show');
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
    out('[app] frame loop started', 'o');
  };
})();
