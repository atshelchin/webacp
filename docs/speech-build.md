# The speech recognizer's WebAssembly

`sherpa-onnx-wasm-main-vad-asr.{js,wasm,data}` and `sherpa-onnx-asr.js` are sherpa-onnx's VAD + offline ASR build
for the browser (Apache-2.0, https://github.com/k2-fsa/sherpa-onnx), built here **without threads** and **without a
model inside**:

- Without threads, the page needs no cross-origin isolation (COOP/COEP), which would break frames from other origins
  and sign-in pop-ups. sherpa-onnx's own releases are built with threads and fail without isolation. Recognition runs
  with one thread either way (`numThreads: 1`); this build heard 8.7 s of Chinese in 1.8 s on an M-series Mac.
- The model (SenseVoice int8, 240 MB, the one webacp's devices used) is not baked into `.data`: Cloudflare serves at
  most 25 MiB per file. `recognizer.worker.js` downloads it from Hugging Face (or hf-mirror.com) on first use and keeps
  it in Cache Storage.

How it was built (sherpa-onnx `cd2b345`, emscripten 4.0.23, the version sherpa-onnx is known to build with; 7.0.4
fails on missing includes):

```sh
git clone https://github.com/emscripten-core/emsdk.git && cd emsdk
./emsdk install 4.0.23 && ./emsdk activate 4.0.23 && source ./emsdk_env.sh && cd ..

git clone https://github.com/k2-fsa/sherpa-onnx.git && cd sherpa-onnx
# The build insists on these files; empty ones keep the model out of .data.
: > wasm/vad-asr/assets/silero_vad.onnx && : > wasm/vad-asr/assets/tokens.txt
mkdir build-wasm-nothreads && cd build-wasm-nothreads
export SHERPA_ONNX_IS_USING_BUILD_WASM_SH=ON
cmake -G Ninja -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_TOOLCHAIN_FILE=$EMSDK/upstream/emscripten/cmake/Modules/Platform/Emscripten.cmake \
  -DSHERPA_ONNX_ENABLE_PYTHON=OFF -DSHERPA_ONNX_ENABLE_TESTS=OFF -DSHERPA_ONNX_ENABLE_CHECK=OFF \
  -DBUILD_SHARED_LIBS=OFF -DSHERPA_ONNX_ENABLE_PORTAUDIO=OFF -DSHERPA_ONNX_ENABLE_JNI=OFF \
  -DSHERPA_ONNX_ENABLE_TTS=OFF -DSHERPA_ONNX_ENABLE_C_API=ON -DSHERPA_ONNX_ENABLE_WEBSOCKET=OFF \
  -DSHERPA_ONNX_ENABLE_GPU=OFF -DSHERPA_ONNX_ENABLE_WASM=ON -DSHERPA_ONNX_ENABLE_WASM_VAD_ASR=ON \
  -DSHERPA_ONNX_ENABLE_BINARY=OFF -DSHERPA_ONNX_LINK_LIBSTDCPP_STATICALLY=OFF ..
ninja sherpa-onnx-wasm-main-vad-asr
cp bin/sherpa-onnx-wasm-main-vad-asr.{js,wasm,data} ../wasm/asr/sherpa-onnx-asr.js <webacp>/web/static/asr/
```

What makes it thread-free is simply not adding `-pthread`: onnxruntime's prebuilt wasm library that sherpa-onnx links
(`onnxruntime-wasm-static_lib-simd-1.28.2`) is itself built without atomics or shared memory. Check a new build with
`grep -c SharedArrayBuffer sherpa-onnx-wasm-main-vad-asr.js` (0) and `node tests/e2e/asr.mjs`.

The emscripten build does not export `FS` on `Module`; in the classic worker script it is a global, which
`recognizer.worker.js` uses.
