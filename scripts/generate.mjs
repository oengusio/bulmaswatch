#!/usr/bin/env node
/**
 * bulmaswatch theme generator — migrates theme sources from Bulma 0.8.x to
 * Bulma 1.x conventions and regenerates each theme's entry point.
 *
 * Per theme it:
 *   1. classifies every variable defined in _variables.scss (and top-level
 *      definitions in _overrides.scss) against Bulma v1's configurable set
 *      and the curated map in scripts/variable-map.json
 *   2. rewrites _variables.scss: applies renames (incl. cross-references to
 *      renamed vars), drops dead vars with a comment trail, keeps theme-local
 *      and removed-but-referenced vars, and auto-defines v0.8 globals that
 *      the theme's overrides reference (values resolved with dart-sass)
 *   3. rewrites variable references in _overrides.scss to namespaced access
 *      (vars.$x for theme vars, bulma.$x for Bulma internals, loop vars
 *      untouched), repairs the v0.8 `nth($pair, 2)` invert loop, and inserts
 *      the @use header
 *   4. emits CSS-variable overrides for removed vars into _cssvars.scss
 *   5. emits raw-CSS fidelity rules for removed vars Bulma 0.8 applied in its
 *      base CSS into _compat.scss (templates in variable-map.json → compatRules)
 *   6. regenerates bulmaswatch.scss:
 *        @use "variables" as vars;
 *        @use "bulma/versions/bulma-no-dark-mode" with (...);
 *        @use "overrides";
 *        @use "cssvars";   (when needed)
 *        @use "compat";    (when needed)
 *   7. prints a per-theme report (passthrough / renamed / local / dead /
 *      auto-defined / cssvar emits / compat / manual TODOs / breakers)
 *
 * Usage: node scripts/generate.mjs [--theme <name>]... [--dry-run]
 * Idempotent: re-running on migrated themes is a no-op except reporting.
 */
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as sass from 'sass';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const NODE_MODULES = join(ROOT, 'node_modules');
const MAP = JSON.parse(readFileSync(join(ROOT, 'scripts/variable-map.json'), 'utf8'));
const PKG = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const BULMA_ENTRY = 'bulma/versions/bulma-no-dark-mode';

const OVERRIDES_HEADER = `@use "variables" as vars;
@use "${BULMA_ENTRY}" as bulma;
@use "bulma/sass/utilities/functions" as fn;
@use "bulma/sass/utilities/mixins" as mx;
`;

const SASS_SNIPPET_OPTIONS = {
  loadPaths: [NODE_MODULES],
  quietDeps: true,
  silenceDeprecations: ['import', 'global-builtin', 'color-functions'],
};

// ---------------------------------------------------------------- utilities

function findThemes() {
  return readdirSync(ROOT)
    .filter((d) => {
      if (!statSync(join(ROOT, d)).isDirectory()) return false;
      if (d.startsWith('.') || d === 'node_modules' || d === 'scripts') return false;
      return existsSync(join(ROOT, d, 'bulmaswatch.scss')) || existsSync(join(ROOT, d, '_variables.scss'));
    })
    .sort();
}

/** Parse top-level `$name: ...;` declarations, multi-line aware. Returns spans. */
function parseDeclarations(src) {
  const decls = [];
  const re = /^\$([a-z0-9-]+)\s*:/gm;
  let m;
  while ((m = re.exec(src)) !== null) {
    let i = m.index;
    let depth = 0;
    let quote = null;
    let end = -1;
    for (; i < src.length; i++) {
      const ch = src[i];
      if (quote) {
        if (ch === quote && src[i - 1] !== '\\') quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '(') depth++;
      else if (ch === ')') depth--;
      else if (ch === ';' && depth === 0) { end = i; break; }
    }
    if (end === -1) continue;
    decls.push({
      name: '$' + m[1],
      start: m.index,
      end: end + 1,
      value: src.slice(m.index + m[0].length, end).trim(),
    });
    re.lastIndex = end;
  }
  return decls;
}

/** Scan bulma's sass sources: every declared var + the configurable (!default) subset. */
function scanBulma() {
  const all = new Set();
  const configurable = new Set();
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const p = join(dir, entry);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith('.scss')) {
        for (const d of parseDeclarations(readFileSync(p, 'utf8'))) {
          all.add(d.name);
          if (d.value.includes('!default')) configurable.add(d.name);
        }
      }
    }
  };
  walk(join(NODE_MODULES, 'bulma', 'sass'));
  return { all, configurable };
}

const COLOR_TOKEN_RE = /#[0-9a-fA-F]{3,8}\b|(?:rgba?|hsla?)\([^)]*\)|\$[a-z0-9-]+/gi;
function extractColorToken(value) {
  const cleaned = value.replace(/!default\b/, '');
  const matches = [...cleaned.matchAll(COLOR_TOKEN_RE)];
  if (!matches.length) return null;
  return matches[matches.length - 1][0];
}

/** Replace bare `$name` tokens (skipping already-namespaced and loop vars). */
function rewriteCodeOnce(code, ctx, warns) {
  return code.replace(/\$([a-z0-9-]+)/g, (whole, name, offset, str) => {
    const varName = '$' + name;
    const prev = str[offset - 1];
    // only a preceding "." means already namespaced (vars.$x / bulma.$x)
    if (prev === '.') return whole;
    const verdict = ctx(varName);
    if (verdict === null) return whole;
    if (verdict && verdict.warn) warns.push(varName);
    const replacement = verdict ? verdict.replacement : whole;
    // unary minus: "-$x" would parse as namespace "-vars"; "- vars.$x" is safe
    return prev === '-' ? ' ' + replacement : replacement;
  });
}

/** Walk a full SCSS file: skip comments/strings, rewrite $refs inside #{} interpolations too. */
function rewriteFileRefs(src, ctx, warns) {
  let out = '';
  let i = 0;
  const n = src.length;
  let codeBuf = '';
  const flushCode = () => {
    if (codeBuf) {
      out += rewriteCodeOnce(codeBuf, ctx, warns);
      codeBuf = '';
    }
  };
  while (i < n) {
    const ch = src[i];
    if (ch === '/' && src[i + 1] === '/') {
      const end = src.indexOf('\n', i);
      const stop = end === -1 ? n : end;
      flushCode();
      out += src.slice(i, stop);
      i = stop;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      flushCode();
      out += src.slice(i, stop);
      i = stop;
      continue;
    }
    if (ch === '"' || ch === "'") {
      flushCode();
      const quote = ch;
      let j = i + 1;
      out += quote;
      while (j < n) {
        if (src[j] === '\\') { out += src.slice(j, j + 2); j += 2; continue; }
        if (src[j] === quote) { out += quote; j++; break; }
        if (src[j] === '#' && src[j + 1] === '{') {
          let depth = 1;
          let k = j + 2;
          let inner = '';
          while (k < n && depth > 0) {
            if (src[k] === '{') depth++;
            else if (src[k] === '}') { depth--; if (depth === 0) break; }
            inner += src[k];
            k++;
          }
          out += '#{' + rewriteCodeOnce(inner, ctx, warns) + '}';
          j = k + 1;
          continue;
        }
        out += src[j];
        j++;
      }
      i = j;
      continue;
    }
    codeBuf += ch;
    i++;
  }
  flushCode();
  return out;
}

/**
 * Normalize v0.8 invert loops to the canonical v1-safe form:
 *   $color-invert: fn.bulmaFindColorInvert($color);
 *   @if length($pair) > 1 {
 *     $color-invert: nth($pair, 2);
 *   }
 * Handles the original one-liner and collapses any nesting depth from
 * repeated runs. Returns the fixed source + number of loops normalized.
 */
function normalizeInvertLoops(src) {
  const lines = src.split('\n');
  const out = [];
  let i = 0;
  let fixes = 0;
  const isFn = (l) => /\$color-invert: fn\.bulmaFindColorInvert\(\$color\);/.test(l);
  const isNth = (l) => /\$color-invert: nth\(\$pair, 2\);/.test(l);
  const canonical = (indent) => [
    `${indent}$color-invert: fn.bulmaFindColorInvert($color);`,
    `${indent}@if length($pair) > 1 {`,
    `${indent}  $color-invert: nth($pair, 2);`,
    `${indent}}`,
  ];
  while (i < lines.length) {
    const line = lines[i];
    const indent = line.match(/^[\t ]*/)[0];
    if (isFn(line)) {
      // walk the (possibly nested) block that follows: @if / fn / nth / } lines
      let j = i + 1;
      let depth = 0;
      let sawNth = false;
      while (j < lines.length) {
        const l = lines[j];
        if (/@if length\(\$pair\) > 1 \{/.test(l)) { depth++; j++; continue; }
        if (isNth(l)) { sawNth = true; j++; continue; }
        if (isFn(l)) { j++; continue; }
        if (/^\s*\}\s*$/.test(l) && depth > 0) { depth--; j++; continue; }
        break;
      }
      if (sawNth) {
        const canon = canonical(indent);
        if (lines.slice(i, j).join('\n') !== canon.join('\n')) fixes++;
        out.push(...canon);
        i = j;
        continue;
      }
      out.push(line);
      i++;
      continue;
    }
    if (isNth(line)) {
      out.push(...canonical(indent));
      fixes++;
      i++;
      continue;
    }
    out.push(line);
    i++;
  }
  return { src: out.join('\n'), fixes };
}

// ------------------------------------------------------- value resolution

/** Build a sass snippet that evaluates `expr` against the theme's variables + Bulma v1. */
function buildSnippet(expr, varsSrcBase, renameLookup, withHsl) {
  const warnSink = [];
  const themeDefined = new Set(parseDeclarations(varsSrcBase).map((d) => d.name));
  const ctx = (varName) => {
    if (themeDefined.has(varName)) return null;
    if (renameLookup.has(varName)) return { replacement: renameLookup.get(varName) };
    if (bulma.all.has(varName)) return { replacement: `bulma.${varName}` };
    return null;
  };
  let e = expr.replace(/!default\b/, '').trim();
  e = rewriteCodeOnce(e, ctx, warnSink);
  const varsForSnippet = rewriteCodeOnce(varsSrcBase, ctx, warnSink);
  const hslLines = withHsl ? `\n  v-h: hue(${e});\n  v-s: saturation(${e});\n  v-l: lightness(${e});` : '';
  return `@use "${BULMA_ENTRY}" as bulma;\n${varsForSnippet}\n.eval {\n  v-raw: ${e};${hslLines}\n}\n`;
}

function compileEvalSnippet(snippet, props) {
  try {
    const result = sass.compileString(snippet, SASS_SNIPPET_OPTIONS);
    const out = {};
    for (const p of props) {
      const m = result.css.match(new RegExp(`v-${p}:\\s*([^;}]+)`));
      out[p] = m ? m[1].trim() : null;
    }
    return out;
  } catch (e) {
    return null;
  }
}

/** Resolve any theme value (color or not) to its computed literal. */
function resolveRawOnly(expr, varsSrcBase, renameLookup) {
  const out = compileEvalSnippet(buildSnippet(expr, varsSrcBase, renameLookup, false), ['raw']);
  if (!out || !out.raw) return null;
  return { raw: out.raw };
}

/** Resolve a theme value to a literal + its hue/saturation/lightness components. */
function resolveValue(expr, varsSrcBase, renameLookup) {
  const rawRes = resolveRawOnly(expr, varsSrcBase, renameLookup);
  if (!rawRes) return null;
  const hsl = compileEvalSnippet(buildSnippet(expr, varsSrcBase, renameLookup, true), ['h', 's', 'l']) || {};
  // match Bulma's registered formats: hue "<n>deg", saturation/lightness "<n>%",
  // at most 2 decimals (resolved colors can carry long float tails)
  const round = (v, suffix) => {
    if (v === null || v === undefined) return null;
    const m = String(v).match(/^(-?\d+(?:\.\d+)?)/);
    if (!m) return v;
    return `${parseFloat(m[1]).toFixed(2).replace(/\.?0+$/, '')}${suffix}`;
  };
  return { raw: rawRes.raw, h: round(hsl.h, 'deg'), s: round(hsl.s, '%'), l: round(hsl.l, '%') };
}

// ------------------------------------------------------------------- main

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const themeArgs = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--theme') themeArgs.push(args[++i]);
}

const bulma = scanBulma();
const allThemes = findThemes();
const themes = themeArgs.length ? themeArgs : allThemes;

const renameLookup = new Map(Object.entries(MAP.rename).map(([k, v]) => [k, typeof v === 'string' ? v : v.to]));

let grandTotal = { themes: 0, passed: 0, renamed: 0, manual: 0, dead: 0, unresolved: 0, autoDefined: 0 };

for (const theme of themes) {
  const dir = join(ROOT, theme);
  const varsPath = join(dir, '_variables.scss');
  const overridesPath = join(dir, '_overrides.scss');
  const entryPath = join(dir, 'bulmaswatch.scss');
  const cssvarsPath = join(dir, '_cssvars.scss');
  const compatPath = join(dir, '_compat.scss');

  const varsSrc = existsSync(varsPath) ? readFileSync(varsPath, 'utf8') : '';
  const overridesSrc = existsSync(overridesPath) ? readFileSync(overridesPath, 'utf8') : '';

  const report = { passthrough: [], renamed: [], local: [], dead: [], removedEmit: [], unknown: [], breakers: [], unresolvedRefs: [] };

  // 1. collect definitions
  const overrideDecls = parseDeclarations(overridesSrc); // top-level locals defined in overrides
  // rule-scoped locals ($x defined inside a { } block) — same-file scope, always left bare
  const ruleLocals = new Set();
  for (const m of overridesSrc.matchAll(/^[ \t]+\$([a-z0-9-]+)\s*:/gm)) ruleLocals.add('$' + m[1]);

  // loop vars: global list + @each bindings in the overrides file
  const loopVars = new Set(MAP.loopVars);
  for (const m of overridesSrc.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '').matchAll(/@each\s+([^{]+?)\s+in\b/g)) {
    for (const b of m[1].matchAll(/\$([a-z0-9-]+)/g)) loopVars.add('$' + b[1]);
  }

  let varDecls = parseDeclarations(varsSrc);
  let definedNames = new Set([...varDecls, ...overrideDecls].map((d) => d.name));

  // 2. classify (last definition wins for duplicates)
  const classification = new Map(); // name -> {kind, ...}
  for (const d of [...varDecls, ...overrideDecls]) {
    let entry;
    if (MAP.rename[d.name]) {
      const r = MAP.rename[d.name];
      entry = typeof r === 'string' ? { kind: 'rename', to: r, value: d.value } : { kind: 'rename', to: r.to, value: d.value, valueMode: r.value };
    } else if (MAP.dead[d.name]) {
      entry = { kind: 'dead', note: MAP.dead[d.name] };
    } else if (MAP.local.includes(d.name)) {
      entry = { kind: 'local' };
    } else if (MAP.removed[d.name]) {
      entry = { kind: 'removed', ...MAP.removed[d.name] };
    } else if (bulma.configurable.has(d.name)) {
      entry = { kind: 'passthrough' };
    } else {
      entry = { kind: 'unknown' };
    }
    const prev = classification.get(d.name);
    classification.set(d.name, entry);
    if (prev) report.unknown.push(`duplicate definition of ${d.name} (later wins)`);
  }

  // 3. rewrite _variables.scss (spans, reverse order): renames + dead drops
  let newVarsSrc = varsSrc;
  const edits = [];
  for (const d of varDecls) {
    const c = classification.get(d.name);
    if (!c) continue;
    if (c.kind === 'rename') {
      let value = d.value;
      if (c.valueMode === 'color') {
        const token = extractColorToken(d.value);
        if (!token) { report.unresolvedRefs.push(`${d.name}: value "${d.value}" has no color token`); continue; }
        value = token + (d.value.includes('!default') ? ' !default' : '');
      }
      edits.push({ start: d.start, end: d.end, text: `${c.to}: ${value};` });
      report.renamed.push(`${d.name} -> ${c.to}`);
    } else if (c.kind === 'dead') {
      edits.push({ start: d.start, end: d.end, text: `/* bulmaswatch v1: dropped ${d.name} — ${c.note} */` });
      report.dead.push(`${d.name}: ${c.note}`);
    }
  }
  for (const e of edits.sort((a, b) => b.start - a.start)) {
    newVarsSrc = newVarsSrc.slice(0, e.start) + e.text + newVarsSrc.slice(e.end);
  }

  // 3.5 fix cross-references to renamed variables in remaining values
  for (const [oldName, newName] of renameLookup) {
    newVarsSrc = newVarsSrc.replace(new RegExp(oldName.replace(/\$/g, '\\$') + '(?![a-z0-9-])', 'g'), newName);
  }
  varDecls = parseDeclarations(newVarsSrc);
  definedNames = new Set([...varDecls, ...overrideDecls].map((d) => d.name));

  // 4. autoDefine: v0.8 Bulma globals referenced by this theme's overrides but
  // never defined locally — resolve the v0.8.1 default and append a local def.
  const autoDefined = [];
  const autoDefinedNames = new Set();
  for (const [name, cfg] of Object.entries(MAP.autoDefine || {})) {
    const refRe = new RegExp(name.replace(/\$/g, '\\$') + '(?![a-z0-9-])');
    if (!refRe.test(overridesSrc)) continue;
    if (definedNames.has(name) || ruleLocals.has(name) || loopVars.has(name)) continue;
    const resolved = resolveRawOnly(cfg.default, newVarsSrc, renameLookup);
    if (!resolved) {
      report.unresolvedRefs.push(`${name}: autoDefine could not resolve v0.8 default "${cfg.default}" — define it by hand`);
      continue;
    }
    newVarsSrc += `\n\n/* auto-defined by scripts/generate.mjs — ${name} was a Bulma 0.8 global\n   referenced by this theme's overrides; value = resolved 0.8.1 default ("${cfg.default}") */\n${name}: ${resolved.raw};\n`;
    autoDefined.push(`${name}: ${resolved.raw}`);
    autoDefinedNames.add(name);
    definedNames = new Set([...definedNames, name]);
    if (!classification.has(name)) {
      classification.set(name, MAP.removed[name] ? { kind: 'removed', ...MAP.removed[name] } : { kind: 'local', auto: true });
    }
  }
  grandTotal.autoDefined += autoDefined.length;

  // 5. rewrite _overrides.scss references
  const warns = [];
  const varsDefined = new Set(parseDeclarations(newVarsSrc).map((d) => d.name));
  const overrideLocals = new Set(overrideDecls.map((d) => d.name)); // defined in _overrides.scss itself -> same-module, stays bare
  const ctxFor = (varName) => {
    if (loopVars.has(varName)) return null;
    if (overrideLocals.has(varName) || ruleLocals.has(varName)) return null; // local to this file
    if (varsDefined.has(varName)) return { replacement: `vars.${varName}` };
    if (renameLookup.has(varName) && bulma.configurable.has(renameLookup.get(varName))) {
      return { replacement: `vars.${renameLookup.get(varName)}` };
    }
    if (bulma.all.has(varName)) return { replacement: `bulma.${varName}` };
    if (MAP.removed[varName]) {
      report.unresolvedRefs.push(`${varName}: removed in Bulma v1 — ${MAP.removed[varName].note || 'see variable-map.json'}. Define it in _variables.scss (it will be kept local + TODO'd) or replace the usage inline.`);
      return null;
    }
    if (MAP.removedRefs[varName]) { report.unresolvedRefs.push(`${varName}: ${MAP.removedRefs[varName]}`); return null; }
    return { replacement: varName, warn: true };
  };

  // v1 $colors entries are single colors — normalize the classic v0.8 invert
  // loop ($color-invert: nth($pair, 2)) to the bulmaFindColorInvert form.
  // Idempotent at any nesting depth (repeated runs collapse to one block).
  const { src: preRefs, fixes: invertFixes } = normalizeInvertLoops(overridesSrc);
  let newOverridesSrc = rewriteFileRefs(preRefs, ctxFor, warns);
  for (const w of new Set(warns)) report.unresolvedRefs.push(`${w}: referenced but not theme-defined and not a Bulma v1 variable — left as-is (will fail compile until resolved)`);

  // namespace bulma mixin includes: @include until(...) / from(...) -> mx.until / mx.from
  newOverridesSrc = newOverridesSrc
    .replace(/@include\s+until\(/g, '@include mx.until(')
    .replace(/@include\s+from\(/g, '@include mx.from(');
  newOverridesSrc = newOverridesSrc.replace(/@include\s+mx\.mx\./g, '@include mx.'); // idempotency guard

  // v0.8's colorLuminance() doesn't exist in dart-sass; v1 ships the same
  // algorithm as bulmaColorLuminance() (idempotent via lookbehind)
  newOverridesSrc = newOverridesSrc.replace(/(?<!bulma)\bcolorLuminance\(/g, 'fn.bulmaColorLuminance(');

  // header insertion (idempotent)
  if (!newOverridesSrc.includes('@use "variables" as vars;')) {
    const lines = newOverridesSrc.split('\n');
    let insertAt = 0;
    while (insertAt < lines.length && (lines[insertAt].trim() === '' || lines[insertAt].trimStart().startsWith('//') || lines[insertAt].trimStart().startsWith('/*') || lines[insertAt].trimStart().startsWith('*'))) insertAt++;
    lines.splice(insertAt, 0, OVERRIDES_HEADER.trimEnd(), '');
    newOverridesSrc = lines.join('\n');
  }

  // breakers scan (nth($pair, 1) is fine in v1 — scalars behave as 1-item lists;
  // only nth($pair, 2) breaks, and the auto-repair above guards it with @if length)
  const srcLines = newOverridesSrc.split('\n');
  for (const [idx, line] of srcLines.entries()) {
    if (/nth\(\$pair, 2\)/.test(line)) {
      let prev = '';
      for (let k = idx - 1; k >= 0; k--) { if (srcLines[k].trim()) { prev = srcLines[k]; break; } }
      if (!prev.includes('@if length($pair) > 1')) {
        report.breakers.push(`line ${idx + 1}: ${line.trim()}  (v1 $colors entries are single colors — use bulmaFindColorInvert or theme-local inverts)`);
      }
    }
    if (/@import\s+["']bulma/.test(line)) report.breakers.push(`line ${idx + 1}: ${line.trim()}  (@import "bulma" is gone — entry file handles the Bulma import)`);
  }

  // 6a. compat rules → _compat.scss: recreate v0.8 base-CSS behaviors for
  // removed variables, using the theme's own values (raw CSS, cascade-safe).
  // Rules with "always": true fire for every theme (v1 quirks, not v0.8 ports);
  // "unlessVar" skips a rule when the theme defines that variable (its own
  // passthrough registration then wins).
  const compatRulesFired = (MAP.compatRules || []).filter((rule) => {
    if (rule.unlessVar && classification.has(rule.unlessVar)) return false;
    return rule.always === true || (rule.when || []).some((v) => classification.has(v));
  });
  const compatCovered = new Set();
  for (const rule of compatRulesFired) {
    for (const v of rule.when || []) if (classification.has(v)) compatCovered.add(v);
  }
  let compatSrc = null;
  if (compatRulesFired.length) {
    const header = [
      '// Generated by scripts/generate.mjs — restores Bulma 0.8 base-CSS behaviors for',
      "// variables removed in v1. Values come from this theme's _variables.scss.",
      '@use "variables" as vars;',
    ];
    let needsMedia = false;
    const body = [];
    for (const rule of compatRulesFired) {
      // declaration forms: {"literal": "..."} | {"var", "prop"} | {"var", "prop", "fallback": "..."}
      // (fallback is used when the theme doesn't define the variable)
      const decls = rule.declarations.filter((d) => d.literal || classification.has(d.var) || d.fallback !== undefined);
      if (!decls.length) continue;
      if (rule.media) needsMedia = true;
      const declLines = decls.map((d) => {
        if (d.literal) return d.literal;
        if (classification.has(d.var)) return `${d.prop}: vars.${d.var};`;
        return `${d.prop}: ${d.fallback};`;
      });
      body.push(`// ${rule.id} (Bulma 0.8 behavior)`);
      if (rule.media === 'navbar-desktop') {
        body.push(`@include mx.from(bulma.$navbar-breakpoint) {`, `  ${rule.selector} {`);
        for (const l of declLines) body.push(`    ${l}`);
        body.push('  }', '}');
      } else {
        body.push(`${rule.selector} {`);
        for (const l of declLines) body.push(`  ${l}`);
        body.push('}');
      }
      body.push('');
    }
    if (needsMedia) header.push('@use "bulma/sass/utilities/mixins" as mx;', '@use "bulma/versions/bulma-no-dark-mode" as bulma;');
    compatSrc = [...header, '', ...body].join('\n');
  }

  // 6b. resolve + emit _cssvars.scss
  const emitItems = [];
  const manualItems = [];
  const portedItems = [];
  for (const [name, c] of classification) {
    if (c.kind !== 'removed') continue;
    if (c.emit) emitItems.push({ name, ...c });
    else if (compatCovered.has(name) || newOverridesSrc.includes(`vars.${name}`) || overridesSrc.includes(`vars.${name}`)) portedItems.push(name);
    else manualItems.push({ name, note: c.note || '' });
  }

  // bridges: re-register v1's composed color variables (which come from
  // light-theme lightness constants) from the theme's own resolved values
  const bridgeItems = [];
  for (const bridge of MAP.bridges || []) {
    let decl = varDecls.find((d) => d.name === bridge.var) || overrideDecls.find((d) => d.name === bridge.var);
    if (!decl) {
      const renamed = [...classification].find(([n, c]) => c.kind === 'rename' && c.to === bridge.var);
      if (renamed) decl = varDecls.find((d) => d.name === renamed[0]);
    }
    if (!decl) continue;
    const resolved = resolveValue(decl.value, newVarsSrc, renameLookup);
    if (!resolved) {
      report.unresolvedRefs.push(`${bridge.var}: bridge could not resolve "${decl.value}"`);
      continue;
    }
    bridgeItems.push({ bridge, decl, resolved });
  }

  let cssvarsSrc = null;
  if (emitItems.length || manualItems.length || bridgeItems.length) {
    const lines = ['// Generated by scripts/generate.mjs — CSS-variable overrides for Bulma v0.8', '// variables removed in v1. Values resolved at generation time.', ''];
    // Component vars are registered ON the component selector (e.g. .button), so
    // :root-level emits would be overridden — group emits by their target selector.
    const blocks = new Map(); // selector -> [declaration lines]
    const ruleBlocks = [];    // raw property rules ({selector, declarations})
    const addLine = (selector, line) => {
      if (!blocks.has(selector)) blocks.set(selector, []);
      blocks.get(selector).push(line);
    };
    for (const item of emitItems) {
      const decl = parseDeclarations(newVarsSrc).find((d) => d.name === item.name) || parseDeclarations(overridesSrc).find((d) => d.name === item.name);
      if (!decl) { report.unresolvedRefs.push(`${item.name}: removed var emitted but no definition found`); continue; }
      if (item.emit.raw) {
        // raw property rules (e.g. v0.8's independent input color/background) —
        // no value resolution needed; the theme variable flows through as vars.$x
        const cfg = item.emit.raw;
        ruleBlocks.push({
          selector: cfg.selector,
          declarations: cfg.declarations.map((d) =>
            d.literal ? d.literal
              : classification.has(d.var) ? `${d.prop}: vars.${d.var};`
              : d.fallback !== undefined ? `${d.prop}: ${d.fallback};`
              : null).filter(Boolean),
        });
        report.removedEmit.push(`${item.name} -> raw rule ${cfg.selector} { ${cfg.declarations.map((d) => d.prop).join(', ')} }`);
        continue;
      }
      const resolved = resolveValue(decl.value, newVarsSrc, renameLookup);
      if (!resolved) { report.unresolvedRefs.push(`${item.name}: could not resolve value "${decl.value}" — handle manually`); continue; }
      if (item.emit.cssvar) {
        const cfg = Array.isArray(item.emit.cssvar) ? { selector: ':root', items: item.emit.cssvar } : item.emit.cssvar;
        for (const target of cfg.items) addLine(cfg.selector, `  ${target}: ${resolved.raw}; /* was ${item.name}: ${decl.value} */`);
        report.removedEmit.push(`${item.name} -> ${cfg.selector} { ${cfg.items.join(', ')} } = ${resolved.raw}`);
      } else if (item.emit.cssvarHsl) {
        const cfg = item.emit.cssvarHsl;
        const selector = cfg.selector || ':root';
        const items = cfg.items || cfg;
        for (const [target, comp] of Object.entries(items)) {
          addLine(selector, `  ${target}: ${resolved[comp]}; /* was ${item.name}: ${decl.value} */`);
        }
        report.removedEmit.push(`${item.name} -> ${selector} { ${Object.keys(items).join(', ')} } (from ${resolved.raw})`);
      }
    }
    for (const { bridge, decl, resolved } of bridgeItems) {
      for (const [target, kind] of Object.entries(bridge.cssvars)) {
        const value = kind === 'raw' ? resolved.raw : resolved[kind];
        addLine(':root', `  ${target}: ${value}; /* bridge: theme ${decl.name}: ${decl.value} */`);
      }
      report.removedEmit.push(`${decl.name} -> :root { ${Object.keys(bridge.cssvars).join(', ')} } (bridge)`);
    }
    const ordered = [...blocks.entries()].sort(([a], [b]) => (a === ':root' ? -1 : b === ':root' ? 1 : 0));
    for (const [selector, blockLines] of ordered) {
      lines.push(`${selector} {`, ...blockLines, '}');
    }
    for (const rb of ruleBlocks) {
      if (!rb.declarations.length) continue;
      lines.push('', `${rb.selector} {`);
      for (const d of rb.declarations) lines.push(`  ${d}`);
      lines.push('}');
    }
    // raw rules reference theme variables — the rest of this file is literal values
    if (ruleBlocks.some((rb) => rb.declarations.length)) lines.splice(2, 0, '@use "variables" as vars;');
    for (const item of manualItems) {
      lines.push('');
      lines.push(`// TODO (manual): ${item.name} — ${item.note}`);
    }
    cssvarsSrc = lines.join('\n') + '\n';
  }

  // 7. entry file
  const withEntries = [];
  const seenWith = new Set();
  for (const [name, c] of classification) {
    if (c.kind === 'rename' && !seenWith.has(c.to)) {
      seenWith.add(c.to);
      withEntries.push(`  ${c.to}: vars.${c.to},`);
    }
  }
  for (const d of parseDeclarations(newVarsSrc)) {
    const c = classification.get(d.name);
    if (!c || c.kind !== 'passthrough') continue;
    if (seenWith.has(d.name)) continue;
    seenWith.add(d.name);
    withEntries.push(`  ${d.name}: vars.${d.name},`);
  }
  const needsCssvars = cssvarsSrc !== null;
  const entryLines = [
    `/*! bulmaswatch v${PKG.version} | MIT License */`,
    `@use "variables" as vars;`,
  ];
  if (withEntries.length) {
    entryLines.push(`@use "${BULMA_ENTRY}" with (`);
    entryLines.push(...withEntries);
    entryLines.push(');');
  } else {
    entryLines.push(`@use "${BULMA_ENTRY}";`);
  }
  entryLines.push(`@use "overrides";`);
  if (needsCssvars) entryLines.push(`@use "cssvars";`);
  if (compatSrc !== null) entryLines.push(`@use "compat";`);
  const entrySrc = entryLines.join('\n') + '\n';

  // 8. write
  if (!dryRun) {
    if (newVarsSrc !== varsSrc) writeFileSync(varsPath, newVarsSrc);
    if (newOverridesSrc !== overridesSrc) writeFileSync(overridesPath, newOverridesSrc);
    writeFileSync(entryPath, entrySrc);
    if (needsCssvars) writeFileSync(cssvarsPath, cssvarsSrc);
    else if (existsSync(cssvarsPath)) rmSync(cssvarsPath);
    if (compatSrc !== null) writeFileSync(compatPath, compatSrc);
    else if (existsSync(compatPath)) rmSync(compatPath);
  }

  // 9. report
  const counts = { passthrough: 0, renamed: 0, local: 0, dead: 0 };
  for (const c of classification.values()) {
    if (c.kind === 'passthrough') counts.passthrough++;
    else if (c.kind === 'rename') counts.renamed++;
    else if (c.kind === 'local' || c.kind === 'unknown') counts.local++;
    else if (c.kind === 'dead') counts.dead++;
  }
  grandTotal.themes++;
  grandTotal.passed += counts.passthrough;
  grandTotal.renamed += counts.renamed;
  grandTotal.dead += counts.dead;
  grandTotal.manual += manualItems.length;
  grandTotal.unresolved += report.unresolvedRefs.length;

  console.log(`\n=== ${theme}${dryRun ? ' (dry run)' : ''} ===`);
  console.log(`passthrough: ${counts.passthrough} | renamed: ${counts.renamed} | local: ${counts.local} | dead: ${counts.dead} | manual TODO: ${manualItems.length} | ported: ${portedItems.length} | cssvar emits: ${report.removedEmit.length} | compat: ${compatRulesFired.length} | auto-defined: ${autoDefined.length} | invert fixes: ${invertFixes}`);
  if (portedItems.length) console.log(`ported: ${portedItems.join(', ')}`);
  if (report.renamed.length) console.log('renamed:\n  ' + report.renamed.join('\n  '));
  if (report.dead.length) console.log('dead (dropped):\n  ' + report.dead.join('\n  '));
  if (autoDefined.length) console.log('auto-defined (v0.8 defaults):\n  ' + autoDefined.join('\n  '));
  if (report.removedEmit.length) console.log('cssvar emits:\n  ' + report.removedEmit.join('\n  '));
  if (manualItems.length) console.log('MANUAL TODOs:\n  ' + manualItems.map((m) => `${m.name}: ${m.note}`).join('\n  '));
  if (report.unresolvedRefs.length) console.log('UNRESOLVED (fix by hand):\n  ' + [...new Set(report.unresolvedRefs)].join('\n  '));
  if (report.breakers.length) console.log('BREAKERS (fix by hand):\n  ' + report.breakers.join('\n  '));
  for (const u of classification) if (u[1].kind === 'unknown' && !autoDefinedNames.has(u[0])) console.log(`unknown var kept local: ${u[0]}`);
}

console.log(`\n=== summary: ${grandTotal.themes} themes | ${grandTotal.passed} passthrough | ${grandTotal.renamed} renamed | ${grandTotal.dead} dead | ${grandTotal.manual} manual | ${grandTotal.autoDefined} auto-defined | ${grandTotal.unresolved} unresolved ===`);