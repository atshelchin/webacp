# Vendored: Lumen Code reference implementation (JavaScript core)

**Do not edit the `.js` files in this directory.** They are byte-for-byte copies of the upstream
files; update them only by copying a newer pinned release over them (and re-running
`bun test tests/lumen.test.ts` and `bun src/scan/build-worker.ts`).

- Source: https://github.com/mondaylabsltd/lumen-code
- Release: tag `v1.2.2`, commit `5129501e822e7db60fb705c8475b46c486cf5abb` (2026-11-20).
  `src/core/` is identical on `main` at `1a0ac44467f179b3b83a5c522a37b122036a5479`.
- Vendored on: 2026-12-10
- License: MIT, see `LICENSE` (copied from the repository root).
- There is no npm package; the maintainers' integration guide (`docs/guide/03-integration.md`)
  says to take the code from the repository, pinned to a tag or commit.

| File (`src/core/…`) | Bytes | SHA-256 |
| --- | ---: | --- |
| `util.js` | 1 808 | `796b1481191a8acde2cfe5c2feb3b24457977cdfba698bacf8d2ea89c405ecc1` |
| `rs.js` | 4 869 | `5db2e6ea8397ed0ed44723bd7aed9f5527c61cc8467b2b8bf7a32e765d9b067d` |
| `layout.js` | 9 588 | `945139db38b1d6494ce33859a667c429760ece7852365f2be04eecdbb236903c` |
| `frame.js` | 7 898 | `a061fc0436258e4bdd50e2ec9a8f98a3ff6d71715776db29430ae2d103280c29` |
| `fountain.js` | 12 738 | `e0ff867714d6e49b8781a0668227c74bc8b7dd082a2b9030fa27a377a618a753` |
| `inflate.js` | 5 712 | `57cc0d047771346e7d2f16983ce0b45f09029a83839c1ef69eeebabcdc0f0fd0` |
| `transfer.js` | 12 169 | `94f654d78ce38aa5e0a70cc44cfd8d47e40234ebb0a260d38f32760bd09433a2` |
| `render.js` | 6 117 | `3cb424c23148043977bd30e895690440a960c86fc79bdae794d7302641a5c423` |
| `scan.js` | 52 276 | `6fe58031586d7cb124fa4a0ae965d3a224c786e3874722cc5c3bec2bac703315` |

Total 113 175 bytes. `tests/lumen.test.ts` checks these hashes.

Not vendored: `wasm-engine.js` and `dist/wasm/lumen.wasm` (the WebAssembly engine would need
`'wasm-unsafe-eval'` in the app's Content-Security-Policy), the website, apps and tools.

Our own code next to the copies: `index.ts` (typed wrapper: option mapping, limits, file-name
sanitising, text detection), `player.ts` (the sender canvas) and the `*.d.ts` typings of the
JavaScript modules.
