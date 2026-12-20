Bulmaswatch
===========

Themes for [Bulma](https://bulma.io), inspired by [Bootswatch](https://bootswatch.com/).

Get started
-----
Read the instructions [here](https://jenil.github.io/bulmaswatch/help/).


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
