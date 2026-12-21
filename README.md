Bulmaswatch
===========

Themes for [Bulma](https://bulma.io), inspired by [Bootswatch](https://bootswatch.com/).

> [!WARNING]
> This update to bulma v1 has been made fully with Qwen 4. I've not quality checked everything but there's def a lot of fixing to do.
> Use this at your own discretion, I will not provide support. Just wanted to see if an LLM could do something like this. (it can, ish)

Get started
-----
Read the instructions [here](https://jenil.github.io/bulmaswatch/help/).

Using themes
-----
Every theme ships as a compiled stylesheet and as Sass sources (npm / unpkg):

```html
<!-- Prebuilt CSS — no toolchain needed -->
<link rel="stylesheet" href="https://unpkg.com/bulmaswatch@latest/darkly/bulmaswatch.min.css">
```

```scss
// Sass entry — recommended; it is what enables the customization below
@use "bulmaswatch/darkly/bulmaswatch";
```

Customizing themes
-----
Theme values live in each theme's `_variables.scss`. Override them with Sass module
configuration — configure the theme's variables module *before* importing the theme:

```scss
@use "bulmaswatch/darkly/variables" with (
  $bulmaswatch-import-font: false, // skip the theme's Google-Fonts @import
  $primary: #375a7f                // any theme variable works
);
@use "bulmaswatch/darkly/bulmaswatch";
```

- The config **must come first** — importing the theme before configuring it fails with
  "This module was already loaded, so it can't be configured using `with`".
- Configured values are forwarded into Bulma v1's own configuration by the generated
  entry, so every variable in `_variables.scss` (colors, fonts, radii, sizes, …)
  customizes the theme this way.
- 18 themes define `$bulmaswatch-import-font`; the prebuilt `bulmaswatch.min.css` has
  the font `@import` baked in, so use the Sass entry when you need to toggle it.
- The legacy `@import` of a theme's entry `.scss` still compiles, but module
  configuration is the only way to customize.

Development
-----
Requires Node.js (v18+), [Yarn](https://yarnpkg.com/) or npm. The Jekyll preview site additionally needs [Bundler](https://bundler.io/) (Ruby).

```
yarn install # or npm install
bundler install # optional — only for the Jekyll preview site

npm run build    # build all themes (dart-sass) + assets/styles.min.css + api/themes.json
npm start        # watch themes + preview site (Jekyll + browser-sync)
npm run generate # regenerate theme sources for Bulma upgrades (scripts/generate.mjs)
node scripts/preview.mjs # static component preview (no Ruby) — writes preview.html
```

Themes build on Bulma v1's `@use "bulma/versions/bulma-no-dark-mode"` entry,
configured with `with (...)` from each theme's `_variables.scss`. Per theme:

- `bulmaswatch.scss` — generated entry (`scripts/generate.mjs`)
- `_variables.scss` — theme palette, the source of truth
- `_overrides.scss` — theme-specific CSS (namespaced `vars.$x` / `bulma.$x` refs)
- `_cssvars.scss` / `_compat.scss` — generated ports of Bulma 0.8 variables
  removed in v1 (CSS-variable overrides + raw-CSS fidelity rules)

The variable rename/removal knowledge lives in `scripts/variable-map.json`.

Credits
-----
- @jgthms for [Bulma](https://bulma.io)
- @thomaspark for [Bootswatch](https://bootswatch.com/)

## Copyright and License

Copyright 2017 - Present [Jenil Gogari](https://jgog.in).

Code released under the MIT License.
