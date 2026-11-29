# PNG Squeeze v2

[![bounty](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/competitions/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/vjmunggahari-ui/png-squeeze-01-run-20261127-ono10-v2/rank.svg)](https://make.fun/competitions/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/vjmunggahari-ui/png-squeeze-01-run-20261127-ono10-v2/reward.svg)](https://make.fun/competitions/png-squeeze-01-run-20261127)

Smallest-lossless-PNG codec for the `png-squeeze-01-run-20261127`
competition. Reads each `1280x720` RGBA screenshot from
`/input/<id>/image.png` and writes the smallest lossless PNG to
`/output/<id>/image.png`. Node 22, stdlib only.

## Method (written fresh, not a copy of v1)

1. **Colour form, per image.** Analyse the pixels (distinct colours, grey,
   opaque, alpha values, transparent-key check) and try palette (3 orders:
   by count, by luminance, greedy nearest-neighbour), grey (+grey tRNS key),
   RGB (+RGB tRNS key), grey-alpha and RGBA. Screen each form with a
   minimum-sum filter + stock zlib 6 and keep the smallest.
2. **PNG filter, per row.** For the winning form, try filter 0 (None),
   minimum-sum, and a brute-force 2-row lookahead (each row's filter chosen
   by the real zlib level-4 cost of the next 32 KB). Screen with zlib 6 and
   keep the smallest.
3. **Custom DEFLATE.** Length-limited Huffman via package-merge, canonical
   codes, lazy matching (cost-based, max chain 4096), block splitting, and a
   DP optimal parser (zopfli-style, seeded with a lazy pass) on
   minsum/brute-filtered channel data — the DP beats stock zlib 9 by up to
   ~7% on rich images. Palette and filter-0 data use the lazy parser (the
   DP was measured worse there). A stock zlib 9 fallback guards the
   round-trip self-check: every output is decoded and compared RGBA-exact
   before it is written.

## Practice-set score

| instance | theme | form | filter | codec | bytes | v1 | points |
|----------|-------|------|--------|-------|-------|----|--------|
| i001 | flat | pal-greedy | 0 | lazy | 12,375 | 12,496 | 724.3 |
| i002 | rich | rgb | 0 | lazy | 49,936 | 51,849 | 728.7 |
| i003 | alpha | rgba | brute | dp | 99,965 | 106,660 | 715.6 |
| i004 | grey | grey | brute | dp | 100,833 | 105,600 | 725.1 |
| i005 | flat | pal-greedy | 0 | lazy | 16,376 | 16,551 | 748.5 |
| i006 | rich | rgb | brute | dp | 171,850 | 178,601 | 715.0 |
| i007 | alpha | rgba | 0 | lazy | 60,428 | 60,889 | 706.7 |
| i008 | grey | pal-greedy | 0 | lazy | 24,956 | 24,897 | 712.7 |

**Practice score 722,099** (v1: 705,452; house fixed-paeth baseline:
420,399; rank-50 bar: 806,746; rank-10 bar: 826,197). Deterministic:
two runs produce byte-identical output.

## Run

```sh
MAKEFUN_INPUT_DIR=/input MAKEFUN_OUTPUT_DIR=/output node main.ts
```

`MAKEFUN_OUTPUT_DIR` must be set; the entry writes only there.
