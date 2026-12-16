// preview.webacp.dev/forma/: sandboxed Forma-3D runner (opaque origin).
// Runs forma-3d's JS/WASM from jsDelivr inside `sandbox="allow-scripts"` so no
// third-party CDN script ever executes in webacp.dev's paired origin.
(function () {
	var parents = self.WEBACP_PARENTS || [];
	var version = self.WEBACP_FORMA_VERSION || '0.4.5';
	var base = 'https://cdn.jsdelivr.net/npm/forma-3d@' + version;
	var engine = null;

	function load() {
		if (!engine) {
			engine = import(base + '/lib/edge.mjs')
				.then(function (forma) {
					return forma.loadForma(fetch(base + '/wasm/forma.wasm'));
				})
				.catch(function (error) {
					engine = null;
					throw error;
				});
		}
		return engine;
	}

	async function build(code, opts) {
		var forma = await load();
		var session = forma.createSession();
		try {
			var observation;
			try {
				var evalOpts = { strict: true };
				if (opts && opts.unit) evalOpts.unit = opts.unit;
				observation = session.eval(code, evalOpts);
			} catch (error) {
				return { observation: { ok: false, text: error instanceof Error ? error.message : String(error) }, glb: null };
			}
			if (!observation.ok) return { observation: observation, glb: null };
			var glb = opts && opts.scene ? session.exportSceneBytes('glb') : session.exportBytes('glb');
			return { observation: observation, glb: glb };
		} finally {
			session.free();
		}
	}

	async function spec(topic) {
		var forma = await load();
		return topic ? forma.specTopic(topic) : forma.spec({ dialect: 'pipe' });
	}

	addEventListener('message', function init(event) {
		var data = event.data;
		if (event.source !== parent || parents.indexOf(event.origin) < 0 || !data || data.type !== 'webacp/forma-init' || !event.ports[0]) return;
		removeEventListener('message', init);
		var port = event.ports[0];
		port.onmessage = async function (e) {
			var req = e.data || {};
			try {
				if (req.op === 'build') {
					var res = await build(String(req.code || ''), req.opts || {});
					if (res.glb) {
						var copy = res.glb.slice().buffer;
						port.postMessage({ id: req.id, ok: true, result: { observation: res.observation, glb: copy } }, [copy]);
					} else {
						port.postMessage({ id: req.id, ok: true, result: { observation: res.observation, glb: null } });
					}
				} else if (req.op === 'spec') {
					port.postMessage({ id: req.id, ok: true, result: await spec(req.topic) });
				} else {
					port.postMessage({ id: req.id, ok: false, error: 'Unknown forma operation' });
				}
			} catch (error) {
				port.postMessage({ id: req.id, ok: false, error: error instanceof Error ? error.message : String(error) });
			}
		};
	});

	parent.postMessage({ type: 'webacp/forma-ready' }, '*');
})();
