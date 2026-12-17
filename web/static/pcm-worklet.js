// Downsamples the browser microphone input to 16 kHz mono s16le chunks (64 ms)
// using a 4th-order Butterworth anti-aliasing low-pass filter (7 kHz cutoff)
// before linear interpolation. Loaded from 'self' so strict CSP stays intact.

class LowPass {
	constructor(rate, cutoff, q) {
		const w = (2 * Math.PI * cutoff) / rate;
		const alpha = Math.sin(w) / (2 * q);
		const cos = Math.cos(w);
		const a0 = 1 + alpha;
		this.b0 = (1 - cos) / 2 / a0;
		this.b1 = (1 - cos) / a0;
		this.b2 = (1 - cos) / 2 / a0;
		this.a1 = (-2 * cos) / a0;
		this.a2 = (1 - alpha) / a0;
		this.x1 = 0;
		this.x2 = 0;
		this.y1 = 0;
		this.y2 = 0;
	}

	next(x) {
		const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
		this.x2 = this.x1;
		this.x1 = x;
		this.y2 = this.y1;
		this.y1 = y;
		return y;
	}
}

class WebAcpPcmProcessor extends AudioWorkletProcessor {
	constructor() {
		super();
		this._step = sampleRate / 16000;
		this._pos = this._step;
		this._prev = 0;
		this._filters = sampleRate > 16000
			? [new LowPass(sampleRate, 7000, 0.5412), new LowPass(sampleRate, 7000, 1.3066)]
			: [];
		this._buf = new Int16Array(1024);
		this._fill = 0;
	}

	process(inputs) {
		const ch = inputs[0] && inputs[0][0];
		if (!ch || !ch.length) return true;
		for (let i = 0; i < ch.length; i++) {
			let y = ch[i];
			for (let f = 0; f < this._filters.length; f++) y = this._filters[f].next(y);
			while (this._pos <= 1) {
				const s = Math.max(-1, Math.min(1, this._prev + (y - this._prev) * this._pos));
				this._buf[this._fill++] = s < 0 ? s * 0x8000 : s * 0x7fff;
				if (this._fill === this._buf.length) {
					const out = this._buf;
					this._buf = new Int16Array(1024);
					this._fill = 0;
					this.port.postMessage(out.buffer, [out.buffer]);
				}
				this._pos += this._step;
			}
			this._pos -= 1;
			this._prev = y;
		}
		return true;
	}
}

registerProcessor('webacp-pcm', WebAcpPcmProcessor);
