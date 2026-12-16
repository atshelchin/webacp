// Downsamples the browser microphone input to 16 kHz mono s16le chunks (~80 ms)
// for `_webacp/voice/hear`. Loaded from 'self' so strict CSP stays intact.
class WebAcpPcmProcessor extends AudioWorkletProcessor {
	constructor() {
		super();
		this._step = sampleRate / 16000;
		this._pos = 0;
		this._acc = 0;
		this._count = 0;
		this._buf = new Int16Array(1280);
		this._fill = 0;
	}

	process(inputs) {
		const ch = inputs[0] && inputs[0][0];
		if (!ch || !ch.length) return true;
		const step = this._step;
		for (let i = 0; i < ch.length; i++) {
			this._acc += ch[i];
			this._count++;
			this._pos += 1;
			if (this._pos >= step) {
				this._pos -= step;
				const sample = Math.max(-1, Math.min(1, this._acc / this._count));
				this._acc = 0;
				this._count = 0;
				this._buf[this._fill++] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
				if (this._fill === this._buf.length) {
					const out = this._buf;
					this._buf = new Int16Array(1280);
					this._fill = 0;
					this.port.postMessage(out.buffer, [out.buffer]);
				}
			}
		}
		return true;
	}
}

registerProcessor('webacp-pcm', WebAcpPcmProcessor);
