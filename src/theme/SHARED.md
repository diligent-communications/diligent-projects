# Shared theme files

Theme schema: 1

Diligent Projects holds the originals. Diligent Communications copies each file byte for byte. The size and SHA-256 use LF line endings. The default colours are from Primer, with the notice in [LICENSE-PRIMER](../design/LICENSE-PRIMER).

The boot script is served from `public/theme/` and runs as a classic script immediately after the charset. It reads the `diligent.theme.v1` storage key. Its JSON has `schema: 1`, a `mode` of `system`, `light` or `dark`, and a `theme` ID (`github` for the default). Optional `light` and `dark` maps use the bare value names and six- or eight-digit hex colours.

For a custom theme file, call `validateTheme(file, { values: themeValues, presets: themePresets })` with the shared registries.

| File | Bytes | SHA-256 |
| --- | ---: | --- |
| `theme.css` | 7090 | `dd7af4279a39961abf5c5834938b28bbfe7e582cd81330074f509507924535f1` |
| `values.js` | 7181 | `ddedb325d8e67b061da977ee345f1ce3d157c92d6254a833c7fc94ff64743ed9` |
| `theme.js` | 14830 | `1ab9a4d935a0df200fefe58dba61b4170bb5d6a4b5e2f683162aa93d0efb9867` |
| `theme-boot.js` | 1060 | `0659a575a8755de8c25d7bfecb5eeec407e341082d7f2a463cfa18fedde9cce9` |
| `presets.js` | 10034 | `7334de2d980f36e5ebeed5ee366971b6622ef8086a0f7918e7794ccac5cb7a54` |
| `LICENSE-THEMES` | 2949 | `8d4198993d49f43bdc42014a644f06397618ed35c7380a7a4a171981fdc933f9` |
