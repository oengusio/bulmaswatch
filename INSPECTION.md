# Inspecting the themes (agent runbook)

How to verify bulmaswatch themes after any change: build sanity, deployment freshness,
computed-style fidelity vs the Bulma 0.8 original, and Firefox-specific behavior.
Written for agents — everything here is runnable, nothing requires a human.

**Sites**

| What | URL |
|---|---|
| Live (maintainer's deploy) | `https://oengusio.github.io/bulmaswatch/<theme>/` |
| Original v0.8 reference | `https://jenil.github.io/bulmaswatch/<theme>/` |

22 themes: `cerulean cosmo cyborg darkly default flatly journal litera lumen lux
materia minty nuclear pulse sandstone simplex slate solar spacelab superhero united yeti`.

**Repo layout**

| Path | Role |
|---|---|
| `scripts/generate.mjs` | Migrates/repairs theme sources; idempotent; ~6 min for all themes (compiles a dart-sass snippet per bridge) |
| `scripts/variable-map.json` | The curated v0.8→v1 knowledge: `rename`, `removed`, `bridges`, `compatRules`, `autoDefine`, `semanticDerivations` |
| `scripts/build.mjs` | Compiles every theme + `assets/` with dart-sass → postcss/autoprefixer → `<theme>/bulmaswatch.min.css` (+`.map`); ~1 min |
| `scripts/preview.mjs` | Renders `_includes/**` into `preview.html` (cache-busted, no-store) for local-only checks |
| `qa/` | This harness (scripts + `package.json`: puppeteer, playwright) |

The maintainer commits and redeploys — agents here cannot `git commit`/`git push`.
End any work session with an exact list of changed files.

## Setup

```bash
npm install                 # repo root: bulma 1.0.4, sass, postcss, autoprefixer
cd qa && npm install        # puppeteer + playwright
npx playwright install firefox   # Firefox is the maintainer's browser — required for step 5
```

## 1. Build sanity

```bash
node scripts/generate.mjs          # ~6 min; writes theme sources
node scripts/build.mjs             # ~1 min; expect "23 built, 0 failed"
```

Check the generator summary line: `0 unresolved | 0 manual | 0 dead` is clean.
Idempotency smoke test (no writes): `node scripts/generate.mjs --dry-run --theme solar`.

## 2. Deployment freshness

Before judging the live site, prove it matches the local build:

```bash
curl -s https://oengusio.github.io/bulmaswatch/solar/bulmaswatch.min.css | md5sum
md5sum solar/bulmaswatch.min.css
```

Different hashes → the deploy is stale; report that instead of analyzing colors.

## 3. Full fidelity battery (all themes, computed styles)

```bash
cd qa
node spotcheck-live.mjs    # LIVE site vs original — ~8 min, writes spotcheck-live-results.json
node spotcheck.mjs         # local preview.html vs original — writes spotcheck-results.json
```

How it works: headless Chromium loads each theme page (live/original) and samples
~45 computed styles per theme — body, title, navbar variants (base/primary/white/dark:
item + dropdown colors/bg), plain/primary buttons, input (+is-success), select,
file-cta/file-name, menu links/active, dropdown items, progress bar+fill, modal head,
box, notification (base + is-primary), message headers (base + is-primary), hero,
tabs, pagination, panel heading, card/header, table, label, help, content links.
Then it diffs new vs old per probe.

Both sites render the same `_includes` markup, so the comparison is apples-to-apples.
(An older `preview.html`-based mode had markup-mismatch artifacts — prefer live.)

To extend: add entries to the `PROBE` function in `spotcheck*.mjs` and re-run.

## 4. Classify the diffs

```bash
python3 -I analyze2.py spotcheck-live-results.json
```

`-I` is deliberate (untrusted-input hygiene). It groups diffs by probe and theme,
marks per-channel Δ≤3 as *benign rounding*, and prints the remainder.
**Everything left must match the "Known inherent diffs" table below** — anything
outside that table is a real regression: investigate, fix in `variable-map.json`
(or the theme's `_overrides.scss`), regenerate, rebuild, re-run.

## 5. Firefox checks (mandatory for pseudo-element work)

The maintainer uses Firefox; Chromium-only checks have missed real bugs twice
(`::-moz-progress-bar` ignores custom properties redeclared on the element;
indeterminate animation rides on the element background).

```bash
node ffprobe.mjs    # solar: computed styles + section screenshots + second
                    # screenshot 800ms later (diff = animation is moving)
node ffprobe2.mjs   # darkly/cyborg: notification + message-header base/variant colors
```

Pattern: Playwright `firefox`, `page.evaluate` for computed styles,
element screenshots for visual proof, two timed shots to prove animation.

## 6. Targeted probes

`warnprobe.mjs` shows the pattern for one-off checks (e.g. `.button.is-warning`):
inject the element if the page lacks it, compare computed
`backgroundColor`/`color` between live/original, print side by side.

## Known inherent diffs — do NOT "fix" these

Measured 2026-12-20 against the deployed v1 build; all verified intentional or
unavoidable. If a diff matches a row here, it is not a bug.

| Category | Example (new vs old) | Why |
|---|---|---|
| v1 stock palette, themes that define no custom color (default, cerulean, cosmo, lumen, lux, materia, pulse, …) | text `(64,70,84)` vs `(74,74,74)`; link `(41,66,255)` vs `(50,115,220)`; success `(72,199,142)` vs `(72,199,116)`; borders `(214,217,224)` vs `(219,219,219)`; info cyan / danger red lighter (v1 uses `hsl(…,100%,70%)`) | Bulma v1 re-tuned its stock colors; the themes don't override them |
| v1 redesigns | pagination (rounded, background-based), hero title/subtitle composition | v1 changed the components |
| v1 invert alpha | nuclear text `rgb(0,0,0)` vs `rgba(0,0,0,0.7)` | v1 composes opaque inverts; v0.8 used 0.7/0.9 alpha |
| Probe artifacts | progress probes: old site pages have no `<progress>` elements (old = `rgba(0,0,0,0)`) | the reference pages simply lack the component |
| v1 default grays in components | cyborg message header `(31,34,41)` vs `(36,36,36)` (v1 `$black-ter` is blue-ish) | same stock-palette row |
| Approved deviations | base progress fill = theme primary (maintainer request); no auto-dark mode (built against `bulma/versions/bulma-no-dark-mode`); `strong { color: currentColor }` restored | deliberate |

## Pitfalls (learned the hard way — read before editing the map or overrides)

1. **Base-level property rules clobber v1 variant colors.** v1's `.is-X` variants
   only *re-register CSS variables*; the resolved property comes from one base rule.
   Any later same-specificity rule on the base selector (compat rule **or theme
   override**) paints over every variant. Always exclude variants:
   `.notification:not(.is-white, .is-black, .is-light, .is-dark, .is-text, .is-link,
   .is-primary, .is-info, .is-success, .is-warning, .is-danger)`.
   This bit us three times (notification compat rule, darkly + cyborg overrides).
2. **`:not(a, b)` counts as ONE class** for specificity — `(0,3,1)` loses to
   `(0,4,1)`. When a selector must beat another, repeat `:not()` per class.
3. **Redefined SCSS variables**: resolve by variable *name* against the full
   sources, never by a declaration's value text — nuclear re-invokes every grey
   (`$white: inv($white)`), and re-evaluating `inv($white)` against the final value
   double-applies the transform. Last declaration wins.
4. **v0.8's `findColorInvert` ≠ v1's `bulmaFindColorInvert`**: v0.8 uses gamma-**2**
   luminance, threshold 0.55, returns `rgba(#000,0.7)` / opaque `#fff`; v1 uses
   gamma-2.4 and `rgba(#fff,0.9)` — mid-greys (~#bab–#c4) land on opposite sides.
   `generate.mjs` embeds a verbatim v0.8 replica (`V08_INVERT_FN`); keep using it.
5. **v0.8 `$colors` pairs**: `white → $black` and `black → $white` are *literal*
   palette colors, everything else is `findColorInvert`. Navbar is-white/is-black
   item colors therefore use `var(--bulma-black)`/`var(--bulma-white)`, not `*-invert`.
6. **Theme-local `$X-invert` definitions win**: e.g. slate's `$link-invert: $grey`.
   The local-invert bridges emit last in `_cssvars.scss` so they override the
   generic composition bridges — preserve that order.
7. **After changing `variable-map.json` or `generate.mjs`**: full regenerate (~6 min,
   run it in the background) → build → battery. Manual edits to `_overrides.scss`
   survive regeneration (the generator only rewrites variable references and
   normalizes invert loops); manual edits to `_variables.scss` survive unless the
   generator re-appends derivations (guarded).
8. **Deprecation noise in generator logs** (`slash-div`, `if-function` from theme
   sources) is silenced for snippets but may still print from builds — values are
   unaffected; don't chase them.

## Reference sources

- Bulma 0.8.1 sources (ground truth for v0.8 behavior):
  `https://unpkg.com/bulma@0.8.1/sass/utilities/{initial-variables,derived-variables,functions}.sass`
  — `$colors` map is in `derived-variables.sass` (~line 103); `findColorInvert`/
  `colorLuminance` in `functions.sass`.
- Pre-upgrade theme sources: `git show 4968d8d:<theme>/_variables.scss` (last v0.8 commit).
- v1 sources: `node_modules/bulma/sass/**` — note `progress.scss` and
  `notification.scss` live under `elements/`, and variants work by re-registering
  `--bulma-*` variables per component selector.
- Old built CSS per theme: the jenil.github.io URLs above (curl + grep works; pages
  are minified single-line).