// Speech recognition in the browser: sherpa-onnx (WebAssembly, built without threads so the page needs no
// cross-origin isolation; see docs/speech-build.md) with SenseVoice (Chinese, English, Japanese, Korean, Cantonese), the model
// webacp's devices used. The model is downloaded once and kept in Cache Storage.
//
// Messages in:  {type: 'load'}  ·  {type: 'transcribe', id, samples: Float32Array (16 kHz mono)}
// Messages out: {type: 'progress', loaded, total}  ·  {type: 'ready'}  ·  {type: 'text', id, text}  ·
//               {type: 'error', id?, message}

const MODEL = 'csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17';
const FILES = [
	{ name: 'sense-voice.onnx', path: 'model.int8.onnx', size: 239233841 },
	{ name: 'tokens.txt', path: 'tokens.txt', size: 315894 }
];
// Hugging Face first, then its mirror (reachable where huggingface.co is not).
const HOSTS = ['https://huggingface.co', 'https://hf-mirror.com'];
const CACHE = 'webacp-asr-v1';

let recognizer = null;
let loading = null;

self.Module = {
	locateFile: (path) => new URL(path, self.location.href).href,
	print: () => {},
	printErr: () => {}
};
const started = new Promise((resolve) => (self.Module.onRuntimeInitialized = resolve));
importScripts('sherpa-onnx-asr.js', 'sherpa-onnx-wasm-main-vad-asr.js');

/** One file of the model, from the cache or downloaded (and then cached). */
async function fetchFile(file, progress) {
	const cache = await caches.open(CACHE);
	const key = `https://webacp.dev/asr-model/${MODEL}/${file.path}`;
	const kept = await cache.match(key);
	if (kept) {
		progress(file.size);
		return new Uint8Array(await kept.arrayBuffer());
	}
	let lastError = null;
	for (const host of HOSTS) {
		try {
			const response = await fetch(`${host}/${MODEL}/resolve/main/${file.path}`);
			if (!response.ok) throw new Error(`${host}: ${response.status}`);
			const reader = response.body.getReader();
			const parts = [];
			let got = 0;
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				parts.push(value);
				got += value.length;
				progress(got);
			}
			const bytes = new Uint8Array(got);
			let at = 0;
			for (const part of parts) {
				bytes.set(part, at);
				at += part.length;
			}
			if (file.size && got !== file.size) throw new Error(`${file.path}: ${got} bytes, expected ${file.size}`);
			await cache.put(key, new Response(bytes)).catch(() => {}); // full storage: works, just not kept
			return bytes;
		} catch (error) {
			lastError = error;
		}
	}
	throw lastError ?? new Error('cannot download the speech model');
}

async function load() {
	await started;
	const total = FILES.reduce((sum, f) => sum + f.size, 0);
	const done = new Array(FILES.length).fill(0);
	let last = 0;
	const report = () => {
		const loaded = done.reduce((a, b) => a + b, 0);
		if (loaded - last > 1 << 20 || loaded === total) {
			last = loaded;
			self.postMessage({ type: 'progress', loaded, total });
		}
	};
	const files = await Promise.all(FILES.map((f, i) => fetchFile(f, (n) => ((done[i] = n), report()))));
	// The build does not export FS on Module; in a classic worker script it is a global.
	const fs = self.Module.FS ?? self.FS;
	FILES.forEach((f, i) => fs.writeFile(f.name, files[i]));
	recognizer = new OfflineRecognizer(
		{
			modelConfig: {
				debug: 0,
				numThreads: 1,
				tokens: './tokens.txt',
				senseVoice: { model: './sense-voice.onnx', useInverseTextNormalization: 1 }
			}
		},
		self.Module
	);
	// The recognizer has read the model: the copies in the file system can go.
	FILES.forEach((f) => fs.unlink(f.name));
}

self.onmessage = async ({ data }) => {
	if (data.type === 'load') {
		loading ??= load();
		try {
			await loading;
			self.postMessage({ type: 'ready' });
		} catch (error) {
			loading = null;
			self.postMessage({ type: 'error', message: String(error?.message ?? error) });
		}
	} else if (data.type === 'transcribe') {
		try {
			if (!recognizer) throw new Error('the speech model is not loaded');
			const stream = recognizer.createStream();
			stream.acceptWaveform(16000, data.samples);
			recognizer.decode(stream);
			const text = recognizer.getResult(stream).text ?? '';
			stream.free();
			self.postMessage({ type: 'text', id: data.id, text: text.trim() });
		} catch (error) {
			self.postMessage({ type: 'error', id: data.id, message: String(error?.message ?? error) });
		}
	}
};
