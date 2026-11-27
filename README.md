# png-squeeze-01-run-20261127

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/c/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/yylunpdo/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/c/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/c/png-squeeze-01-run-20261127)

Squeeze screenshots into the smallest PNG — a make.fun entry for
`png-squeeze-01-run-20261127`.

`main.ts` (Node 22, pure stdlib, zero dependencies) reads each 1280x720 RGBA
screenshot from `/input/<id>/image.png` and writes a lossless, minimal PNG to
`/output/<id>/image.png`: colour-type reduction (palette / grey / RGB / RGBA),
per-scanline filter search, zlib level 9, and an optimal-parse deflate pass.
Deterministic: two runs write byte-identical files.
