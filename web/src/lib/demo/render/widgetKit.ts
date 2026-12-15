// The design kit every widget gets: the page's look as ready-made pieces, so
// an agent assembles a tool from them instead of designing one from scratch
// (spacing, type, controls, states all decided here, once). Documented for
// the agent in the show_widget description (tools/tools.ts).

export const KIT_CSS = `
*,*::before,*::after{box-sizing:border-box}
html,body{margin:0;overflow-x:hidden}
body{padding:16px;background:transparent;color:var(--text);font:15px/1.55 system-ui,-apple-system,'Segoe UI','PingFang SC',sans-serif;-webkit-font-smoothing:antialiased}
:root{accent-color:var(--accent);--r:10px}
img,svg,canvas,video{max-width:100%}
h1,h2,h3{margin:0;line-height:1.3;font-weight:650}h1{font-size:19px}h2{font-size:16.5px}h3{font-size:14.5px}
p{margin:0}
a{color:var(--accent)}

/* expanded (full screen): a centered column with room around it */
html.expanded body{padding:32px 28px 48px}
html.expanded body>*{max-width:760px;margin-left:auto;margin-right:auto}
html.expanded .app{max-width:640px;gap:24px}
html.expanded .hero .value{font-size:42px}
@media (max-width:640px){html.expanded body{padding:20px 16px 32px}}
/* 3D and physics scenes take the room when there is room */
html.expanded.has-scene [data-webacp-scene]{aspect-ratio:auto!important;height:calc(100vh - 150px)!important}
/* the browser's full screen: a scene edge to edge, the rest floating over it */
html.fullscreen body{padding:0}
html.fullscreen body>*{max-width:none}
html.fullscreen .app{max-width:none}
html.fullscreen.has-scene [data-webacp-scene]{position:fixed!important;inset:0!important;width:100vw!important;height:100vh!important;aspect-ratio:auto!important;border-radius:0!important;z-index:0;pointer-events:auto}
html.fullscreen.has-scene .app{display:block}
html.fullscreen.has-scene .app>:not([data-webacp-scene]){position:fixed;z-index:1;left:50%;bottom:max(18px,env(safe-area-inset-bottom));transform:translateX(-50%);width:min(720px,calc(100vw - 32px));background:color-mix(in srgb,var(--bg) 80%,transparent);-webkit-backdrop-filter:blur(10px);backdrop-filter:blur(10px);border-radius:14px;padding:8px 10px 8px 14px;box-shadow:0 6px 24px rgb(0 0 0 / .12)}
html.fullscreen:not(.has-scene) body{padding:48px 28px}

/* layout */
.app{display:grid;gap:20px;max-width:560px;margin:0 auto}
.stack{display:grid;gap:12px}.stack.tight{gap:6px}
.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.row.between{justify-content:space-between}.row.end{justify-content:flex-end}
.row>.grow,.grow{flex:1;min-width:0}
.grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px}
.section{display:grid;gap:12px;padding-top:18px;border-top:1px solid var(--line)}
.section:first-child{border-top:0;padding-top:0}
.section-title{font-size:13px;font-weight:600;color:var(--muted);letter-spacing:.01em}

/* type */
.muted{color:var(--muted)}.small{font-size:13px}.mono{font-family:var(--mono);font-size:12.5px;overflow-wrap:anywhere}
.num{font-variant-numeric:tabular-nums}
.hero{display:grid;gap:2px}
.hero .label{font-size:13px;color:var(--muted)}
.hero .value{font-size:34px;font-weight:700;letter-spacing:-.02em;line-height:1.15;font-variant-numeric:tabular-nums}
.hero .sub{font-size:13.5px;color:var(--muted)}

/* controls */
.field{display:grid;gap:6px}
.field>label,.label{font-size:13px;color:var(--muted);font-weight:500}
.field .hint{font-size:12.5px;color:var(--muted)}
input:not([type=checkbox]):not([type=radio]):not([type=range]),select,textarea{font:inherit;font-size:15px;color:var(--text);background:var(--bg);border:1px solid var(--line);border-radius:var(--r);height:40px;padding:0 12px;width:100%;min-width:0;outline:none;transition:border-color .15s,box-shadow .15s}
textarea{height:auto;min-height:84px;padding:10px 12px;resize:vertical;line-height:1.5}
input:focus,select:focus,textarea:focus{border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft)}
input::placeholder,textarea::placeholder{color:var(--faint)}
input[type=range]{width:100%}
button{font:inherit;font-size:14.5px;font-weight:550;height:40px;padding:0 16px;border-radius:var(--r);border:1px solid var(--line);background:var(--bg);color:var(--text);cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:6px;white-space:nowrap;transition:background .15s,border-color .15s,filter .15s}
button:hover{background:var(--hover)}
button:disabled{opacity:.5;cursor:default}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff}
button.primary:hover{filter:brightness(1.08);background:var(--accent)}
button.ghost{background:transparent;border-color:transparent;color:var(--muted)}
button.ghost:hover{background:var(--hover);color:var(--text)}
button.danger{color:var(--bad);border-color:color-mix(in srgb,var(--bad) 35%,var(--line))}
button.block{width:100%}
button.icon{width:40px;padding:0}
button.sm{height:32px;padding:0 12px;font-size:13px}
.input-group{display:flex}
.input-group>input,.input-group>select{border-radius:var(--r) 0 0 var(--r)}
.input-group>button{border-radius:0 var(--r) var(--r) 0;margin-left:-1px;height:auto;align-self:stretch;padding:0 14px}
.segmented{display:inline-flex;background:var(--panel);border-radius:var(--r);padding:3px;gap:3px}
.segmented>button{height:32px;border:0;background:transparent;color:var(--muted);font-size:13.5px;padding:0 12px;border-radius:8px}
.segmented>button.on,.segmented>button[aria-pressed=true]{background:var(--bg);color:var(--text);box-shadow:0 1px 3px rgb(0 0 0 / .12)}
label.check{display:flex;align-items:center;gap:8px;font-size:14.5px;cursor:pointer}

/* values and lists */
.copyable{display:flex;align-items:center;gap:6px;padding:4px 4px 4px 12px;background:var(--panel);border-radius:var(--r);min-height:40px}
.copyable>:first-child{flex:1;min-width:0;font-family:var(--mono);font-size:13px;overflow-wrap:anywhere}
.copyable>button{height:32px;width:32px;padding:0;border:0;background:transparent;color:var(--muted)}
.copyable>button:hover{background:var(--hover);color:var(--text)}
.list{display:grid;border:1px solid var(--line);border-radius:12px;overflow:hidden}
.list>.item{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:11px 14px;min-height:44px}
.list>.item+.item{border-top:1px solid var(--line)}
.item .value{font-variant-numeric:tabular-nums;font-weight:550;text-align:right}
.badge{display:inline-flex;align-items:center;height:22px;padding:0 8px;border-radius:999px;font-size:12px;font-weight:600;background:var(--panel);color:var(--muted)}
.badge.ok{background:color-mix(in srgb,var(--ok) 14%,transparent);color:var(--ok)}
.badge.warn{background:color-mix(in srgb,var(--warn) 16%,transparent);color:var(--warn)}
.badge.bad{background:color-mix(in srgb,var(--bad) 12%,transparent);color:var(--bad)}
.chip{display:inline-block;padding:2px 9px;border-radius:999px;background:var(--accent-soft);color:var(--accent);font-size:12.5px;font-weight:550}

/* feedback */
.status{padding:10px 12px;border-radius:var(--r);font-size:13.5px;background:var(--panel);color:var(--text)}
.status.ok{background:color-mix(in srgb,var(--ok) 12%,transparent);color:var(--ok)}
.status.warn{background:color-mix(in srgb,var(--warn) 14%,transparent);color:color-mix(in srgb,var(--warn) 80%,var(--text))}
.status.error{background:color-mix(in srgb,var(--bad) 10%,transparent);color:var(--bad)}
.status:empty,[hidden]{display:none!important}
.empty{color:var(--muted);text-align:center;padding:24px 12px;font-size:14px}
details.advanced{border:1px solid var(--line);border-radius:var(--r)}
details.advanced>summary{cursor:pointer;list-style:none;padding:10px 12px;font-size:14px;color:var(--muted);display:flex;justify-content:space-between}
details.advanced>summary::after{content:'▾'}
details.advanced[open]>summary::after{content:'▴'}
details.advanced>summary::-webkit-details-marker{display:none}
details.advanced>:not(summary){margin:0 12px 12px}

/* explanations (small figures) */
.flow{display:flex;flex-wrap:wrap;align-items:center;gap:8px 10px}
.flow .node{padding:6px 12px;border:1px solid var(--line);border-radius:999px;font-weight:550;white-space:nowrap}
.flow .edge{color:var(--muted);font-size:12.5px;white-space:nowrap}.flow .edge::after{content:' →'}
.stats{display:flex;gap:12px 28px;flex-wrap:wrap}.stats b{display:block;font-size:22px;font-weight:700;letter-spacing:-.01em}.stats small{color:var(--muted);font-size:12.5px}
.tex{font-size:1.05em}
table{border-collapse:collapse;width:100%;font-size:14px}th,td{border-bottom:1px solid var(--line);padding:8px 10px;text-align:left}th{color:var(--muted);font-weight:600;font-size:13px}
`;

const COPY_ICON =
	'<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
const CHECK_ICON =
	'<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>';

/** Behavior that comes with the kit: buttons with data-copy copy the text
 * of the element they name (an empty one gets a copy icon). */
export const KIT_JS = `
(function(){
  function fill(){document.querySelectorAll('button[data-copy]').forEach(function(b){if(!b.innerHTML.trim()){b.innerHTML='${COPY_ICON}';b.setAttribute('aria-label',b.getAttribute('aria-label')||'Copy')}})}
  addEventListener('DOMContentLoaded',fill);new MutationObserver(fill).observe(document.documentElement,{childList:true,subtree:true});
  addEventListener('click',function(e){var b=e.target.closest&&e.target.closest('button[data-copy]');if(!b)return;var t=document.querySelector(b.getAttribute('data-copy'));if(!t)return;
    var text=('value' in t&&t.value!==undefined&&t.tagName!=='BUTTON')?t.value:t.textContent;
    var done=function(){var old=b.innerHTML;b.innerHTML=b.textContent.trim()&&old.indexOf('<svg')<0?'Copied':'${CHECK_ICON}';setTimeout(function(){b.innerHTML=old},1200)};
    if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(text.trim()).then(done,function(){parent.postMessage({webacp:'copy',text:text.trim()},'*');done()})}else{parent.postMessage({webacp:'copy',text:text.trim()},'*');done()}});
})();
`;

/** three.js and matter.js, loaded on demand, in one house style: the page's
 * palette, studio light, soft shadows, the same controls and pausing. An
 * agent describes the scene; these decide how it looks. */
export const THREE_VERSION = '0.187.0';
export const KIT_IMPORTMAP = `<script type="importmap">{"imports":{"three":"https://cdn.jsdelivr.net/npm/three@${THREE_VERSION}/build/three.module.js","three/addons/":"https://cdn.jsdelivr.net/npm/three@${THREE_VERSION}/examples/jsm/"}}</script>`;

export const KIT_SCENES = `
(function(){
  var css = function(n){ return getComputedStyle(document.documentElement).getPropertyValue(n).trim(); };
  webacp.theme = function(){
    return { bg: css('--bg'), panel: css('--panel'), text: css('--text'), muted: css('--muted'), line: css('--line'), accent: css('--accent'),
      ok: css('--ok'), warn: css('--warn'), bad: css('--bad'), palette: [1,2,3,4,5,6].map(function(i){ return css('--c' + i); }),
      dark: matchMedia('(prefers-color-scheme: dark)').matches };
  };
  var reduced = function(){ return matchMedia('(prefers-reduced-motion: reduce)').matches; };
  /** Run frame() while el is on screen and the tab visible. */
  webacp.loop = function(el, frame){
    var seen = true, raf = 0, stopped = false;
    var tick = function(t){ raf = 0; if (stopped) return; frame(t); schedule(); };
    // Expanded or full screen: always in view (the check can lag a layout change).
    var shown = function(){ return seen || document.documentElement.classList.contains('expanded'); };
    var schedule = function(){ if (!raf && shown() && !document.hidden && !stopped) raf = requestAnimationFrame(tick); };
    new IntersectionObserver(function(e){ seen = e[0].isIntersecting; schedule(); }).observe(el);
    document.addEventListener('visibilitychange', schedule);
    schedule();
    return { stop: function(){ stopped = true; }, wake: schedule };
  };
  var box = function(el){
    if (typeof el === 'string') el = document.querySelector(el);
    if (!el.style.aspectRatio && !el.style.height) el.style.aspectRatio = '16 / 10';
    el.style.position = 'relative'; el.style.borderRadius = el.style.borderRadius || '12px'; el.style.overflow = 'hidden'; el.style.touchAction = 'none';
    // Marks the scene, so expanded and full screen views give it the room.
    el.setAttribute('data-webacp-scene', ''); document.documentElement.classList.add('has-scene');
    return el;
  };

  /** A three.js scene in the house style. */
  webacp.three = async function(target, opts){
    opts = opts || {};
    var THREE = await import('three');
    var Orbit = (await import('three/addons/controls/OrbitControls.js')).OrbitControls;
    var Room = (await import('three/addons/environments/RoomEnvironment.js')).RoomEnvironment;
    var el = box(target), th = webacp.theme();
    var renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping; renderer.toneMappingExposure = 1.05;
    renderer.shadowMap.enabled = true; renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.domElement.style.cssText = 'width:100%;height:100%;display:block';
    el.appendChild(renderer.domElement);
    var scene = new THREE.Scene();
    var pmrem = new THREE.PMREMGenerator(renderer);
    scene.environment = pmrem.fromScene(new Room(), 0.04).texture;
    var camera = new THREE.PerspectiveCamera(opts.fov || 35, 1.6, 0.05, 500);
    var home = opts.camera || [3.2, 2.4, 4.2];
    camera.position.set(home[0], home[1], home[2]);
    scene.add(new THREE.HemisphereLight(0xffffff, th.dark ? 0x222428 : 0xdde3ea, th.dark ? 0.55 : 0.8));
    var key = new THREE.DirectionalLight(0xffffff, th.dark ? 1.6 : 1.9);
    key.position.set(4, 7, 5); key.castShadow = true; key.shadow.mapSize.set(1024, 1024); key.shadow.radius = 6; key.shadow.bias = -0.0004;
    var s = 6; Object.assign(key.shadow.camera, { left: -s, right: s, top: s, bottom: -s, near: 0.5, far: 30 });
    scene.add(key);
    var fill = new THREE.DirectionalLight(0xffffff, 0.45); fill.position.set(-5, 2, -3); scene.add(fill);
    var ground = null;
    if (opts.ground !== false) {
      ground = new THREE.Mesh(new THREE.PlaneGeometry(60, 60), new THREE.ShadowMaterial({ opacity: th.dark ? 0.35 : 0.12 }));
      ground.rotation.x = -Math.PI / 2; ground.position.y = opts.groundY || 0; ground.receiveShadow = true; scene.add(ground);
    }
    var controls = new Orbit(camera, renderer.domElement);
    controls.enableDamping = true; controls.dampingFactor = 0.08; controls.target.set(0, opts.targetY || 0, 0);
    controls.autoRotate = !!opts.autoRotate && !reduced(); controls.autoRotateSpeed = 1.2;
    var mats = {};
    /** A material in palette slot i (1–6) or 'accent' / 'neutral', in the house finish. */
    var mat = function(i, extra){
      var key = String(i) + JSON.stringify(extra || {});
      if (mats[key]) return mats[key];
      var color = i === 'accent' ? th.accent : i === 'neutral' ? (th.dark ? '#c9ced6' : '#eef0f3') : th.palette[((i || 1) - 1) % 6];
      return (mats[key] = new THREE.MeshStandardMaterial(Object.assign({ color: color, roughness: 0.42, metalness: 0.06, envMapIntensity: 0.9 }, extra || {})));
    };
    var add = function(obj){ obj.traverse && obj.traverse(function(o){ if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; } }); scene.add(obj); return obj; };
    var fit = function(obj){
      // Everything that was added, not the ground or the lights.
      var b = new THREE.Box3();
      if (obj) b.setFromObject(obj); else scene.children.forEach(function(c){ if (c !== ground && !c.isLight) b.expandByObject(c); });
      if (b.isEmpty()) b.set(new THREE.Vector3(-1, -1, -1), new THREE.Vector3(1, 1, 1));
      var size = b.getSize(new THREE.Vector3()), mid = b.getCenter(new THREE.Vector3());
      var r = Math.max(size.x, size.y, size.z) || 1;
      controls.target.copy(mid);
      camera.position.copy(mid).add(new THREE.Vector3(0.75, 0.55, 1).normalize().multiplyScalar(r * 2.5));
      camera.near = r / 100; camera.far = r * 100; camera.updateProjectionMatrix();
      home = camera.position.toArray(); if (ground) ground.position.y = b.min.y;
    };
    var frames = [];
    // Resizing clears the canvas: draw a frame at once, then let the loop go on.
    var resize = function(){ var w = el.clientWidth, h = el.clientHeight || w / 1.6; if (!w || !h) return; renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix(); renderer.render(scene, camera); loop.wake(); };
    var loop = webacp.loop(el, function(t){ frames.forEach(function(f){ f(t); }); controls.update(); renderer.render(scene, camera); });
    new ResizeObserver(resize).observe(el); resize();
    // Expanded or full screen: the new size, a frame at once, the loop running.
    addEventListener('webacp:layout', function(){ resize(); loop.wake(); });
    controls.addEventListener('change', function(){ loop.wake(); });
    return {
      THREE: THREE, scene: scene, camera: camera, renderer: renderer, controls: controls, mat: mat, add: add, fit: fit,
      /** Call fn(time) every frame (animations). */
      frame: function(fn){ frames.push(fn); loop.wake(); },
      reset: function(){ camera.position.fromArray(home); controls.update(); },
      /** Build a model from Forma-Pipe code in the browser (forma engine, loaded
       * on demand) and show it in place of the previous one; returns forma's
       * observation (throws with its text when the code does not build). For
       * parametric models: call again when a slider moves. */
      forma: async function(code, fopts){
        fopts = fopts || {};
        var base = 'https://cdn.jsdelivr.net/npm/forma-3d@0.4.5';
        webacp._forma = webacp._forma || import(base + '/lib/edge.mjs').then(function(f){ return f.loadForma(fetch(base + '/wasm/forma.wasm')); });
        var engine = await webacp._forma, session = engine.createSession();
        try {
          var obs = session.eval(code, { strict: true });
          if (!obs.ok) throw new Error(obs.text || 'forma could not build the model');
          var bytes = fopts.scene ? session.exportSceneBytes('glb') : session.exportBytes('glb');
          if (this._formaModel) { scene.remove(this._formaModel); }
          var keepView = !!this._formaModel;
          var home0 = camera.position.toArray(), target0 = controls.target.clone();
          this._formaModel = await this.model(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), fopts);
          if (keepView) { camera.position.fromArray(home0); controls.target.copy(target0); }
          loop.wake();
          return obs;
        } finally { session.free(); }
      },
      /** Show a .glb model (URL, ArrayBuffer or base64), centered and framed.
       * opts.color: a palette slot for the whole model, 'parts' for one slot per
       * part, 'keep' for the model's own materials. Models without materials
       * of their own (e.g. forma's) get the house finish in slot 1. */
      model: async function(src, mopts){
        var Loader = (await import('three/addons/loaders/GLTFLoader.js')).GLTFLoader;
        var data = src;
        if (typeof src === 'string' && !/^(https?:|blob:|data:)/.test(src)) { var bin = atob(src); data = new Uint8Array(bin.length); for (var i = 0; i < bin.length; i++) data[i] = bin.charCodeAt(i); data = data.buffer; }
        var gltf = await new Promise(function(ok, no){ var l = new Loader(); typeof data === 'string' ? l.load(data, ok, undefined, no) : l.parse(data, '', ok, no); });
        mopts = mopts || {};
        var own = !!(gltf.parser && gltf.parser.json && gltf.parser.json.materials && gltf.parser.json.materials.length);
        var color = mopts.color == null ? (own ? 'keep' : 1) : mopts.color;
        if (color !== 'keep') { var k = 0; gltf.scene.traverse(function(o){ if (o.isMesh) { o.material = mat(color === 'parts' ? (k++ % 6) + 1 : color); } }); }
        add(gltf.scene); fit(gltf.scene); return gltf.scene;
      }
    };
  };

  /** A matter.js world in the house style: palette bodies with rounded
   * corners, a floor and walls, dragging with mouse or finger. */
  webacp.physics = async function(target, opts){
    opts = opts || {};
    var mod = await import('https://cdn.jsdelivr.net/npm/matter-js@0.20.0/+esm');
    var M = mod.default || mod, th = webacp.theme();
    var el = box(target);
    var W = el.clientWidth, H = el.clientHeight || Math.round(W / 1.6);
    var canvas = document.createElement('canvas'); canvas.style.cssText = 'width:100%;height:100%;display:block;object-fit:contain'; el.appendChild(canvas);
    el.style.background = el.style.background || th.panel;
    var engine = M.Engine.create(); engine.gravity.y = opts.gravity == null ? 1 : opts.gravity;
    var render = M.Render.create({ canvas: canvas, engine: engine, options: { width: W, height: H, wireframes: false, background: 'transparent', pixelRatio: Math.min(devicePixelRatio, 2) } });
    var wall = { isStatic: true, render: { visible: false } };
    var floor = M.Bodies.rectangle(W / 2, H + 25, W * 3, 50, Object.assign({}, wall, { render: { visible: false } }));
    M.Composite.add(engine.world, [floor, M.Bodies.rectangle(-25, H / 2, 50, H * 4, wall), M.Bodies.rectangle(W + 25, H / 2, 50, H * 4, wall)]);
    var n = 0;
    var style = function(o){ o = o || {}; var c = o.color === 'accent' ? th.accent : th.palette[((o.color || (n++ % 6) + 1) - 1) % 6]; return { fillStyle: c, strokeStyle: 'transparent', lineWidth: 0 }; };
    var mouse = M.Mouse.create(canvas); mouse.pixelRatio = render.options.pixelRatio;
    M.Composite.add(engine.world, M.MouseConstraint.create(engine, { mouse: mouse, constraint: { stiffness: 0.18, render: { visible: false } } }));
    var runner = M.Runner.create();
    var running = false;
    webacp.loop(el, function(){ if (!running) { running = true; M.Runner.run(runner, engine); M.Render.run(render); } });
    new IntersectionObserver(function(e){ if (!e[0].isIntersecting && running) { running = false; M.Runner.stop(runner); M.Render.stop(render); } }).observe(el);
    var api = {
      Matter: M, engine: engine, world: engine.world, width: W, height: H,
      box: function(x, y, w, h, o){ var b = M.Bodies.rectangle(x, y, w, h, Object.assign({ chamfer: { radius: Math.min(w, h) * 0.18 }, render: style(o) }, (o && o.body) || {})); M.Composite.add(engine.world, b); return b; },
      ball: function(x, y, r, o){ var b = M.Bodies.circle(x, y, r, Object.assign({ render: style(o) }, (o && o.body) || {})); M.Composite.add(engine.world, b); return b; },
      add: function(body, o){ body.render = Object.assign(body.render || {}, style(o)); M.Composite.add(engine.world, body); return body; },
      clear: function(){ M.Composite.allBodies(engine.world).forEach(function(b){ if (!b.isStatic) M.Composite.remove(engine.world, b); }); }
    };
    if (reduced()) engine.timing.timeScale = 0.6;
    return api;
  };
})();
`;
