# Shared theme files

Theme schema: 1

Diligent Projects holds the originals. Diligent Communications copies each file byte for byte. The size and SHA-256 use LF line endings. The default colours are from Primer, with the notice in [LICENSE-PRIMER](../design/LICENSE-PRIMER).

The boot script is served from `public/theme/` and runs as a classic script immediately after the charset. It reads the `diligent.theme.v1` storage key. Its JSON has `schema: 1`, a `mode` of `system`, `light` or `dark`, and a `theme` ID (`github` for the default). Optional `light` and `dark` maps use the bare value names and six- or eight-digit hex colours.

| File | Bytes | SHA-256 |
| --- | ---: | --- |
| `theme.css` | 7090 | `dd7af4279a39961abf5c5834938b28bbfe7e582cd81330074f509507924535f1` |
| `values.js` | 7181 | `ddedb325d8e67b061da977ee345f1ce3d157c92d6254a833c7fc94ff64743ed9` |
| `theme.js` | 2101 | `01e907e84902fad17b6ae4b4768f60d733d4441585386e6551b09b99563dc375` |
| `theme-boot.js` | 1060 | `0659a575a8755de8c25d7bfecb5eeec407e341082d7f2a463cfa18fedde9cce9` |
