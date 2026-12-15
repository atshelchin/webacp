// Inside the sandbox: genui.loop / three / physics / model, the house style for 3D
// and physics on the built-in libraries (no CDN): the page's palette, studio light,
// soft shadows, the same controls, paused off screen, reduced motion respected.
// Same options and returned objects as the reference demo's helpers, minus forma.
/* eslint-disable @typescript-eslint/no-explicit-any */

export interface SceneEnv {
	lib(name: string): Promise<any>;
	theme(): { dark: boolean; accent: string; panel: string; palette: readonly string[] };
	/** The page shows this frame (not scrolled away, tab visible). */
	shown(): boolean;
}

const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

export function createScenes(env: SceneEnv) {
	/** Runs frame(t) while `el` is on screen and the page shows the widget; a frame that
	 * returns false pauses the loop until wake(). */
	function loop(el: Element, frame: (t: number) => unknown) {
		let seen = true;
		let raf = 0;
		let stopped = false;
		const shown = () => (seen || document.documentElement.classList.contains('expanded') || document.documentElement.classList.contains('fullscreen')) && env.shown() && !document.hidden;
		const tick = (t: number) => {
			raf = 0;
			if (stopped) return;
			if (frame(t) !== false) schedule();
		};
		const schedule = () => {
			if (!raf && !stopped && shown()) raf = requestAnimationFrame(tick);
		};
		const io = new IntersectionObserver((e) => ((seen = e[e.length - 1].isIntersecting), schedule()));
		io.observe(el);
		document.addEventListener('visibilitychange', schedule);
		addEventListener('genui:visible', schedule);
		schedule();
		return {
			stop() {
				stopped = true;
				io.disconnect();
				cancelAnimationFrame(raf);
			},
			wake: schedule,
		};
	}

	function box(target: string | Element): HTMLElement {
		const el = (typeof target === 'string' ? document.querySelector(target) : target) as HTMLElement | null;
		if (!el) throw new Error(`genui: no element ${String(target)}`);
		if (!el.style.aspectRatio && !el.style.height) el.style.aspectRatio = '16 / 10';
		el.style.position = 'relative';
		el.style.borderRadius = el.style.borderRadius || '12px';
		el.style.overflow = 'hidden';
		el.style.touchAction = 'none';
		el.setAttribute('data-genui-scene', '');
		document.documentElement.classList.add('has-scene');
		return el;
	}

	function sceneError(el: HTMLElement, text: string): void {
		const p = document.createElement('p');
		p.className = 'genui-scene-error';
		p.textContent = text;
		el.append(p);
	}

	function toBytes(src: unknown): ArrayBuffer {
		if (src instanceof ArrayBuffer) return src;
		if (ArrayBuffer.isView(src)) return src.buffer.slice(src.byteOffset, src.byteOffset + src.byteLength) as ArrayBuffer;
		if (typeof src === 'string' && /^[A-Za-z0-9+/=\s]+$/.test(src)) {
			const bin = atob(src.replace(/\s+/g, ''));
			const out = new Uint8Array(bin.length);
			for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
			return out.buffer;
		}
		throw new Error('genui: a model is an ArrayBuffer, a Uint8Array or base64 text (the sandbox cannot fetch URLs)');
	}

	/** A three.js scene in the house style. */
	async function three(target: string | Element, opts: any = {}) {
		const { THREE, OrbitControls, RoomEnvironment, GLTFLoader } = await env.lib('three');
		const el = box(target);
		const th = env.theme();
		let renderer: any;
		try {
			renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
		} catch (e) {
			sceneError(el, '3D needs WebGL, which this browser does not offer right now.');
			throw e;
		}
		renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
		renderer.outputColorSpace = THREE.SRGBColorSpace;
		renderer.toneMapping = THREE.ACESFilmicToneMapping;
		renderer.toneMappingExposure = 1.05;
		renderer.shadowMap.enabled = true;
		renderer.shadowMap.type = THREE.PCFSoftShadowMap;
		renderer.domElement.style.cssText = 'width:100%;height:100%;display:block';
		el.appendChild(renderer.domElement);
		const scene = new THREE.Scene();
		const pmrem = new THREE.PMREMGenerator(renderer);
		scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
		const camera = new THREE.PerspectiveCamera(opts.fov || 35, 1.6, 0.05, 500);
		let home: number[] = opts.camera || [3.2, 2.4, 4.2];
		camera.position.set(home[0], home[1], home[2]);
		const hemi = new THREE.HemisphereLight(0xffffff, th.dark ? 0x222428 : 0xdde3ea, th.dark ? 0.55 : 0.8);
		scene.add(hemi);
		const key = new THREE.DirectionalLight(0xffffff, th.dark ? 1.6 : 1.9);
		key.position.set(4, 7, 5);
		key.castShadow = true;
		key.shadow.mapSize.set(1024, 1024);
		key.shadow.radius = 6;
		key.shadow.bias = -0.0004;
		const s = 6;
		Object.assign(key.shadow.camera, { left: -s, right: s, top: s, bottom: -s, near: 0.5, far: 30 });
		scene.add(key);
		const fill = new THREE.DirectionalLight(0xffffff, 0.45);
		fill.position.set(-5, 2, -3);
		scene.add(fill);
		let ground: any = null;
		if (opts.ground !== false) {
			ground = new THREE.Mesh(new THREE.PlaneGeometry(60, 60), new THREE.ShadowMaterial({ opacity: th.dark ? 0.35 : 0.12 }));
			ground.rotation.x = -Math.PI / 2;
			ground.position.y = opts.groundY || 0;
			ground.receiveShadow = true;
			scene.add(ground);
		}
		const controls = new OrbitControls(camera, renderer.domElement);
		controls.enableDamping = !reduced();
		controls.dampingFactor = 0.08;
		controls.target.set(0, opts.targetY || 0, 0);
		controls.autoRotate = !!opts.autoRotate && !reduced();
		controls.autoRotateSpeed = 1.2;
		const homeTarget = controls.target.clone();
		const mats: Record<string, any> = {};
		/** A material in palette slot i (1–6) or 'accent' / 'neutral', in the house finish. */
		const mat = (i: number | 'accent' | 'neutral' = 1, extra?: object) => {
			const k = String(i) + JSON.stringify(extra || {});
			if (mats[k]) return mats[k];
			const t = env.theme();
			const color = i === 'accent' ? t.accent : i === 'neutral' ? (t.dark ? '#c9ced6' : '#eef0f3') : t.palette[(((Number(i) || 1) - 1) % 6 + 6) % 6];
			return (mats[k] = new THREE.MeshStandardMaterial({ color, roughness: 0.42, metalness: 0.06, envMapIntensity: 0.9, ...(extra || {}) }));
		};
		const add = (obj: any) => {
			obj.traverse?.((o: any) => {
				if (o.isMesh) (o.castShadow = true), (o.receiveShadow = true);
			});
			scene.add(obj);
			loop_.wake();
			return obj;
		};
		const fit = (obj?: any) => {
			const b = new THREE.Box3();
			if (obj) b.setFromObject(obj);
			else for (const c of scene.children) if (c !== ground && !c.isLight) b.expandByObject(c);
			if (b.isEmpty()) b.set(new THREE.Vector3(-1, -1, -1), new THREE.Vector3(1, 1, 1));
			const size = b.getSize(new THREE.Vector3());
			const mid = b.getCenter(new THREE.Vector3());
			const r = Math.max(size.x, size.y, size.z) || 1;
			controls.target.copy(mid);
			homeTarget.copy(mid);
			camera.position.copy(mid).add(new THREE.Vector3(0.75, 0.55, 1).normalize().multiplyScalar(r * 2.5));
			camera.near = r / 100;
			camera.far = r * 100;
			camera.updateProjectionMatrix();
			home = camera.position.toArray();
			if (ground) ground.position.y = b.min.y;
			loop_.wake();
		};
		const frames: ((t: number) => void)[] = [];
		const render = () => renderer.render(scene, camera);
		const resize = () => {
			const w = el.clientWidth;
			const h = el.clientHeight || w / 1.6;
			if (!w || !h) return;
			renderer.setSize(w, h, false);
			camera.aspect = w / h;
			camera.updateProjectionMatrix();
			render();
			loop_.wake();
		};
		// Idle scenes stop drawing: the loop runs while something moves.
		let still = 0;
		const loop_ = loop(el, (t) => {
			for (const f of frames) f(t);
			const moved = controls.update();
			render();
			if (moved || frames.length || controls.autoRotate) still = 0;
			else if (++still > 30) return (still = 0), false;
		});
		new ResizeObserver(resize).observe(el);
		resize();
		addEventListener('genui:layout', resize);
		controls.addEventListener('change', () => loop_.wake());
		addEventListener('genui:theme', () => {
			const t = env.theme();
			hemi.groundColor.set(t.dark ? 0x222428 : 0xdde3ea);
			if (ground) ground.material.opacity = t.dark ? 0.35 : 0.12;
			render();
		});
		const view = {
			THREE,
			scene,
			camera,
			renderer,
			controls,
			mat,
			add,
			fit,
			/** Call fn(time) every frame (animations). */
			frame(fn: (t: number) => void) {
				frames.push(fn);
				loop_.wake();
			},
			reset() {
				camera.position.fromArray(home);
				controls.target.copy(homeTarget);
				controls.update();
				render();
				loop_.wake();
			},
			/** Show a .glb (ArrayBuffer, Uint8Array or base64), centered and framed. color: a
			 * palette slot 1–6 (or 'c1'…'c6') for the whole model, 'parts' for one slot per
			 * part, 'keep' for its own materials (default: keep if it has any, else slot 1). */
			async model(src: unknown, mopts: any = {}) {
				const data = toBytes(src);
				const gltf: any = await new Promise((ok, no) => new GLTFLoader().parse(data, '', ok, no));
				const own = !!gltf.parser?.json?.materials?.length;
				let color = mopts.color == null ? (own ? 'keep' : 1) : mopts.color;
				if (typeof color === 'string' && /^c[1-6]$/.test(color)) color = Number(color.slice(1));
				if (color !== 'keep') {
					let k = 0;
					gltf.scene.traverse((o: any) => {
						if (o.isMesh) o.material = mat(color === 'parts' ? (k++ % 6) + 1 : color);
					});
				}
				add(gltf.scene);
				fit(gltf.scene);
				return gltf.scene;
			},
		};
		return view;
	}

	/** A matter.js world in the house style: palette bodies with rounded corners, a floor
	 * and walls, dragging with mouse or finger. */
	async function physics(target: string | Element, opts: any = {}) {
		const M = await env.lib('matter');
		const th = env.theme();
		const el = box(target);
		const W = el.clientWidth;
		const H = el.clientHeight || Math.round(W / 1.6);
		const canvas = document.createElement('canvas');
		canvas.style.cssText = 'width:100%;height:100%;display:block;object-fit:contain';
		el.appendChild(canvas);
		el.style.background = el.style.background || th.panel;
		const engine = M.Engine.create();
		engine.gravity.y = opts.gravity == null ? 1 : opts.gravity;
		const render = M.Render.create({ canvas, engine, options: { width: W, height: H, wireframes: false, background: 'transparent', pixelRatio: Math.min(devicePixelRatio, 2) } });
		const wall = { isStatic: true, render: { visible: false } };
		M.Composite.add(engine.world, [M.Bodies.rectangle(W / 2, H + 25, W * 3, 50, wall), M.Bodies.rectangle(-25, H / 2, 50, H * 4, wall), M.Bodies.rectangle(W + 25, H / 2, 50, H * 4, wall)]);
		let n = 0;
		const style = (o: any = {}) => {
			const t = env.theme();
			const c = o.color === 'accent' ? t.accent : t.palette[(((o.color || (n++ % 6) + 1) - 1) % 6 + 6) % 6];
			return { fillStyle: c, strokeStyle: 'transparent', lineWidth: 0 };
		};
		const mouse = M.Mouse.create(canvas);
		mouse.pixelRatio = render.options.pixelRatio;
		M.Composite.add(engine.world, M.MouseConstraint.create(engine, { mouse, constraint: { stiffness: 0.18, render: { visible: false } } }));
		const runner = M.Runner.create();
		let running = false;
		const go = (on: boolean) => {
			if (on === running) return;
			running = on;
			if (on) M.Runner.run(runner, engine), M.Render.run(render);
			else M.Runner.stop(runner), M.Render.stop(render);
		};
		const l = loop(el, () => go(true));
		const io = new IntersectionObserver((e) => !e[e.length - 1].isIntersecting && go(false));
		io.observe(el);
		addEventListener('genui:visible', () => !env.shown() && go(false));
		document.addEventListener('visibilitychange', () => (document.hidden ? go(false) : l.wake()));
		if (reduced()) engine.timing.timeScale = 0.6;
		return {
			Matter: M,
			engine,
			world: engine.world,
			width: W,
			height: H,
			box(x: number, y: number, w: number, h: number, o?: any) {
				const b = M.Bodies.rectangle(x, y, w, h, { chamfer: { radius: Math.min(w, h) * 0.18 }, render: style(o), ...(o?.body || {}) });
				M.Composite.add(engine.world, b);
				return b;
			},
			ball(x: number, y: number, r: number, o?: any) {
				const b = M.Bodies.circle(x, y, r, { render: style(o), ...(o?.body || {}) });
				M.Composite.add(engine.world, b);
				return b;
			},
			add(body: any, o?: any) {
				body.render = Object.assign(body.render || {}, style(o));
				M.Composite.add(engine.world, body);
				return body;
			},
			clear() {
				for (const b of M.Composite.allBodies(engine.world)) if (!b.isStatic) M.Composite.remove(engine.world, b);
			},
		};
	}

	/** Shows a .glb in a three.js view at `target`; returns { view, object }. */
	async function model(target: string | Element, src: unknown, opts: any = {}) {
		const view = await three(target, opts);
		const object = await view.model(src, opts);
		return { view, object };
	}

	return { loop, three, physics, model };
}
