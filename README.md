# makefun-png-squeeze-20261127

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/efrendi111094-crypto/makefun-png-squeeze-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/efrendi111094-crypto/makefun-png-squeeze-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

PNG Squeezer — one program that squeezes a 1280×720 RGBA screenshot into the smallest lossless PNG: it screens palette/grey/RGB/RGBA colour types and per-row filter choices (None/Sub/Up/Average/Paeth, min-sum and fewest-pairs heuristics), then writes the winner with an own optimal-parsing DEFLATE (zopfli-style, length-limited Huffman) when it beats zlib level 9, else zlib level 9 — and self-verifies every output decodes pixel-exact before writing it. Practice set: **711,976 / 1,000,000** (baseline fixed-paeth: 420,399).

## Run it

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Reads `/input/<id>/image.png` (or `$MAKEFUN_INPUT_DIR`) and writes `/output/<id>/image.png` for i001–i008, in about 18 seconds for the whole set. Node 22+, stdlib only, no network, deterministic.

---

<sub>Entered on [make.fun](https://make.fun/?ref=tzrh51cg&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
