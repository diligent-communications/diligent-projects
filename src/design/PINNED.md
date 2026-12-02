# Tokens copied from Diligent Communications

Two blocks of the Communications stylesheet are copied here unchanged, so the two apps share one set of tokens while staying independent. Each file starts with a short comment; everything after that comment is the copied block, byte for byte.

- **Source.** The public Diligent Communications repository, `modules/app/public/app.css`, at commit `ef01c5153a850a02e5eb6915c9e5f066ee35de63`.
- **Licence.** The token values come from GitHub's `@primer/primitives` 11.10.0, MIT licensed. The notice is [LICENSE-PRIMER](LICENSE-PRIMER).
- **Not edited here.** What Projects adds (four more Primer values, row tones, money cells, the helper pane, paper) is in `projects.css`, `ui.css`, `sheet.css` and `paper.css`. A newer copy is taken on purpose, in a change of its own, with this record.
- **Checked.** `src/design/design.test.ts` fails when a copied block differs from its SHA-256 below.

| File | Source lines | Bytes | SHA-256 |
| --- | --- | --- | --- |
| `tokens.css` | 8 to 107 | 3705 | `51b6777093389c0f5006ded684bc86e34f85ddc474149b34f2f6b2859260673b` |
| `grid-vars.css` | 2114 to 2131 | 682 | `a4870d2373fb09ca665df19e72111e3e9b0049c8f7596b0c27f86729875e8f84` |

## Shared shell values

The Projects and Comms shell design approved on December 1, 2026 defines these chrome values in rem. The hash covers the rules after the opening comment, with LF line endings.

| File | Source | Bytes | SHA-256 |
| --- | --- | --- | --- |
| `shell.css` | Approved shell design, sections 7.1 and 7.8 | 138 | `74b5d1916b67a38e83f67801cde87a1d05ddeb82f0b60a71f18a8bb5f0179cf2` |

Projects holds the shared theme files. See [SHARED.md](../theme/SHARED.md) for the schema and their hashes.
