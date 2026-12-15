"""Silero VAD v5 (MIT, github.com/snakers4/silero-vad) → the page's weights and a test fixture.

    python -I tools/silero/export.py <silero_vad.onnx> <reference.wav: 16 kHz mono s16le raw> <out dir>

Writes:
  silero-16k.bin    the 16 kHz branch's weights for src/chat/vad/silero.ts, float16, in the
                    order WEIGHTS below (the two LSTM biases summed), after an 8-byte header
                    'SVAD' + uint32 count of values.
  silero-ref.json   the reference audio (int16, base64) and the ONNX model's probability for
                    each 512-sample chunk, run as the official wrapper runs it (64 samples of
                    context, the state carried) — tests/silero.test.ts checks the page's
                    inference against it.
The STFT basis is not exported: it is a periodic-Hann windowed DFT (checked below), done by
an FFT on the page.
"""
import base64, hashlib, json, sys
import numpy as np
import onnx
import onnxruntime as ort
from onnx import numpy_helper

SHA256 = 'f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31'
model_path, wav_path, out = sys.argv[1], sys.argv[2], sys.argv[3]
raw = open(model_path, 'rb').read()
assert hashlib.sha256(raw).hexdigest() == SHA256, 'not the Silero VAD model this was written for'

m = onnx.load_from_string(raw)
ifn = [n for n in m.graph.node if n.op_type == 'If'][0]
g = [a.g for a in ifn.attribute if a.name == 'then_branch'][0]
W = {t.name.split('/', 1)[1]: numpy_helper.to_array(t).astype(np.float32) for t in g.initializer}

basis = W['stft.forward_basis_buffer'][:, 0, :]
n = np.arange(256)
k = np.arange(129)[:, None]
hann = 0.5 - 0.5 * np.cos(2 * np.pi * n / 256)
dft = np.vstack([np.cos(2 * np.pi * k * n / 256) * hann, -np.sin(2 * np.pi * k * n / 256) * hann])
assert np.abs(dft - basis).max() < 1e-6, 'the STFT is no longer a periodic-Hann DFT'

WEIGHTS = [
    W['encoder.0.reparam_conv.weight'], W['encoder.0.reparam_conv.bias'],
    W['encoder.1.reparam_conv.weight'], W['encoder.1.reparam_conv.bias'],
    W['encoder.2.reparam_conv.weight'], W['encoder.2.reparam_conv.bias'],
    W['encoder.3.reparam_conv.weight'], W['encoder.3.reparam_conv.bias'],
    W['decoder.rnn.weight_ih'], W['decoder.rnn.weight_hh'],
    W['decoder.rnn.bias_ih'] + W['decoder.rnn.bias_hh'],
    W['decoder.decoder.2.weight'].reshape(128), W['decoder.decoder.2.bias'],
]
flat = np.concatenate([w.reshape(-1) for w in WEIGHTS])
half = flat.astype('<f2')
print('values', flat.size, 'max fp16 error', float(np.abs(half.astype(np.float32) - flat).max()))
with open(f'{out}/silero-16k.bin', 'wb') as f:
    f.write(b'SVAD' + np.uint32(flat.size).tobytes() + half.tobytes())

audio16 = np.frombuffer(open(wav_path, 'rb').read(), dtype='<i2')
audio = audio16.astype(np.float32) / 32768
s = ort.InferenceSession(raw, providers=['CPUExecutionProvider'])
state = np.zeros((2, 1, 128), np.float32)
context = np.zeros(64, np.float32)
probs = []
for at in range(0, len(audio) - 511, 512):
    chunk = audio[at:at + 512]
    x = np.concatenate([context, chunk])[None, :]
    p, state = s.run(None, {'input': x, 'state': state, 'sr': np.array(16000, np.int64)})
    probs.append(round(float(p[0][0]), 6))
    context = chunk[-64:]
json.dump({'rate': 16000, 'audio': base64.b64encode(audio16.tobytes()).decode(), 'probs': probs}, open(f'{out}/silero-ref.json', 'w'))
print('chunks', len(probs), 'speech chunks (p>0.5)', sum(p > 0.5 for p in probs))
