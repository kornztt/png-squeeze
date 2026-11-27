# PNG Squeeze

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/kornztt/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/kornztt/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

A from-scratch lossless PNG compressor for the make.fun PNG Squeeze bounty:
it picks the best lossless form per screenshot (palette / grey / grey+alpha /
RGB / RGBA, with a transparent-key tRNS where that drops the alpha channel),
chooses each scanline's filter (fixed, minimum-sum, fewest-pairs or a
brute-force pick weighed by a small deflate run), and compresses the filtered
bytes with its own lazy-matching LZ77 + dynamic-Huffman deflate (falling back
to zlib level 9 when that is smaller). Deterministic: fixed effort budgets,
no clock reads.

Run: `node main.ts` (reads `/input/<id>/image.png`, writes
`/output/<id>/image.png`; `MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR` override
the directories for local runs).
