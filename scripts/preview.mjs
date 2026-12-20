#!/usr/bin/env node
/**
 * Renders the Jekyll component partials (_includes/**) into a static
 * preview.html — no Ruby/Jekyll needed. The page loads each theme's
 * bulmaswatch.min.css through a switcher (same idea as test.html) so themes
 * can be compared visually side by side with the live site.
 *
 * Usage: node scripts/preview.mjs   -> writes ./preview.html (gitignored)
 *
 * Supports the small Liquid subset the partials actually use:
 *   {% for m in page.modifiers [limit:N] %} ... {% endfor %}
 *   {% if m != '' %} ... {% else %} ... {% endif %}
 *   {% capture name %} ... {% endcapture %}
 *   {{ m }}, {{ m | capitalize }}, {{ forloop.index }}, {{ site.* }}
 */
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

const MODIFIERS = ['', 'primary', 'link', 'info', 'success', 'warning', 'danger', 'white', 'black', 'light', 'dark'];

const THEMES = readdirSync(ROOT)
  .filter((d) => {
    try {
      return readdirSync(join(ROOT, d)).includes('bulmaswatch.scss');
    } catch {
      return false;
    }
  })
  .sort();

const SITE = {
  url: '',
  baseurl: '',
  title: 'Bulmaswatch',
  description: 'Free themes for Bulma - A modern CSS framework based on Flexbox',
  repo_url: '//github.com/jenil/bulmaswatch',
};

// ------------------------------------------------------------ mini liquid

function resolveBase(name, vars) {
  if (name in vars) return vars[name];
  if (name.startsWith('site.')) return SITE[name.slice(5)] ?? '';
  return undefined;
}

function lookup(expr, vars) {
  const parts = expr.trim().split('|').map((s) => s.trim());
  let v = resolveBase(parts[0], vars);
  for (const filter of parts.slice(1)) {
    if (typeof v !== 'string') break;
    if (filter === 'capitalize') v = v.charAt(0).toUpperCase() + v.slice(1);
    else if (filter === 'slugify') v = v.toLowerCase().replace(/\s+/g, '-');
  }
  return v === undefined ? '' : v;
}

function findMatching(src, openTagRe, endTag, from = 0) {
  // returns {start, end, innerStart, innerEnd} for a tag block, nesting-aware
  let depth = 0;
  const re = new RegExp(openTagRe.source + '|' + endTag, 'g');
  re.lastIndex = from;
  let m;
  while ((m = re.exec(src)) !== null) {
    if (m[0] === endTag) {
      depth--;
      if (depth === 0) return { start: m.index, end: m.index + m[0].length, innerEnd: m.index };
    } else {
      depth++;
    }
  }
  throw new Error('unbalanced template tags near: ' + src.slice(from, from + 80));
}

function evalCondition(cond, vars) {
  const m = cond.match(/^(.+?)\s*(!=|==)\s*(.+)$/);
  if (!m) throw new Error('unsupported if condition: ' + cond);
  const [, left, op, right] = m;
  const lv = String(lookup(left, vars));
  const rv = lookup(right, vars).toString().replace(/^['"]|['"]$/g, '');
  return op === '!=' ? lv !== rv : lv === rv;
}

function render(src, vars) {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const tagStart = src.indexOf('{%', i);
    const mustacheStart = src.indexOf('{{', i);
    if (tagStart === -1 && mustacheStart === -1) {
      out += src.slice(i);
      break;
    }
    const nextTag = tagStart === -1 ? Infinity : tagStart;
    const nextMustache = mustacheStart === -1 ? Infinity : mustacheStart;

    if (nextTag <= nextMustache) {
      const tagEnd = src.indexOf('%}', tagStart);
      const tag = src.slice(tagStart + 2, tagEnd).trim();
      out += src.slice(i, tagStart);

      if (tag === 'endfor' || tag === 'endif' || tag === 'endcapture') {
        // handled by callers via findMatching; reaching one here means imbalance
        throw new Error('unexpected closing tag: ' + tag);
      }

      if (/^for\s+\w+\s+in\s+[\w.]+(?:\s+(?:limit|offset):\s*(?:\w+|\d+))*$/.test(tag)) {
        const parsed = tag.match(/^for\s+(\w+)\s+in\s+([\w.]+)((?:\s+(?:limit|offset):\s*(?:\w+|\d+))*)/);
        const [, varName, listExpr, optsStr] = parsed;
        const limitExpr = (optsStr.match(/limit:\s*(\w+|\d+)/) || [])[1];
        const offsetExpr = (optsStr.match(/offset:\s*(\w+|\d+)/) || [])[1];
        const openRe = /\{%\s*for\s/g;
        const block = findMatching(src, new RegExp('\\{%\\s*(?:for|endfor)\\s*[^%]*%\\}'), '{% endfor %}', tagStart);
        const inner = src.slice(tagEnd + 2, block.innerEnd);
        // find where the for tag actually ends to slice inner correctly
        const innerStart = src.indexOf('%}', tagStart) + 2;
        let list = lookup(listExpr, vars);
        if (typeof list === 'string' && list === 'page.modifiers') list = MODIFIERS;
        if (!Array.isArray(list)) list = MODIFIERS;
        if (offsetExpr) {
          const n = parseInt(/^\d+$/.test(offsetExpr) ? offsetExpr : lookup(offsetExpr, vars), 10);
          if (!isNaN(n)) list = list.slice(n);
        }
        if (limitExpr) {
          const n = parseInt(/^\d+$/.test(limitExpr) ? limitExpr : lookup(limitExpr, vars), 10);
          if (!isNaN(n)) list = list.slice(0, n);
        }
        list.forEach((item, idx) => {
          out += render(inner, { ...vars, [varName]: item, 'forloop.index': idx + 1 });
        });
        i = block.end;
        continue;
      }

      if (/^if\s/.test(tag)) {
        const cond = tag.slice(2).trim();
        const block = findMatching(src, /\{%\s*(?:if|endif)\s*[^%]*%\}/, '{% endif %}', tagStart);
        const innerStart = src.indexOf('%}', tagStart) + 2;
        const innerAll = src.slice(innerStart, block.innerEnd);
        // split on {% else %} (nested ifs are re-rendered recursively by render())
        let branches;
        const elseIdx = innerAll.search(/\{%\s*else\s*%\}/);
        if (elseIdx === -1) branches = [innerAll];
        else branches = [innerAll.slice(0, elseIdx), innerAll.slice(elseIdx + '{% else %}'.length)];
        const truthy = evalCondition(cond, vars);
        const pick = truthy ? branches[0] : branches[1] || '';
        out += render(pick, vars);
        i = block.end;
        continue;
      }

      if (/^capture\s+(\w+)$/.test(tag)) {
        const name = tag.match(/^capture\s+(\w+)$/)[1];
        const block = findMatching(src, /\{%\s*(?:capture|endcapture)\s*[^%]*%\}/, '{% endcapture %}', tagStart);
        const innerStart = src.indexOf('%}', tagStart) + 2;
        const inner = src.slice(innerStart, block.innerEnd);
        vars[name] = render(inner, vars).trim();
        i = block.end;
        continue;
      }

      throw new Error('unsupported tag: ' + tag);
    }

    // mustache
    const mustacheEnd = src.indexOf('}}', mustacheStart);
    out += src.slice(i, mustacheStart);
    out += String(lookup(src.slice(mustacheStart + 2, mustacheEnd), vars));
    i = mustacheEnd + 2;
  }
  return out;
}

// ------------------------------------------------------------- page render

const SECTIONS = [
  'elements/typography.html', 'elements/box.html', 'elements/button.html', 'elements/content.html',
  'elements/delete.html', 'elements/form.html', 'elements/icon.html', 'elements/images.html',
  'elements/notifications.html', 'elements/progress.html', 'elements/table.html', 'elements/tag.html',
  'components/breadcrumb.html', 'components/hero.html', 'components/card.html', 'components/dropdown.html',
  'components/level.html', 'components/media.html', 'components/menu.html', 'components/message.html',
  'components/modal.html', 'components/navbar.html', 'components/pagination.html', 'components/panel.html',
  'components/tabs.html',
  'components/grid.html', 'components/skeleton.html',
];

const pageVars = { 'page.modifiers': MODIFIERS, 'page.id': 'preview', 'page.route': 'preview' };
const sections = SECTIONS.map((f) => {
  const src = readFileSync(join(ROOT, '_includes', f), 'utf8');
  return render(src, { ...pageVars });
});
const footer = render(readFileSync(join(ROOT, '_includes/footer.html'), 'utf8'), { ...pageVars });

const options = THEMES.map((t) => `      <option value="${t}">${t.charAt(0).toUpperCase() + t.slice(1)}</option>`).join('\n');

// generation-time cache buster for the initial stylesheet link (the switcher
// busters per load); stale CSS was the cause of "still gray/broken" reports
const GEN_STAMP = Date.now();

const html = `<!DOCTYPE html>
<html lang="en">

<head>
  <meta charset="utf-8">
  <title>Bulmaswatch — static preview</title>
  <meta name="viewport" content="width=device-width, minimum-scale=1.0">
  <meta http-equiv="Cache-Control" content="no-store, must-revalidate">
  <meta http-equiv="Pragma" content="no-cache">
  <link href="https://unpkg.com/@fortawesome/fontawesome-free@5.13.0/css/all.css" rel="stylesheet" />
  <link href="default/bulmaswatch.min.css?v=${GEN_STAMP}" id="stylesheet" rel="stylesheet" type="text/css" />
  <style type="text/css">
  .switcher {
    position: fixed;
    top: 0;
    right: 0;
    z-index: 40;
    background: rgba(255, 255, 255, 0.85);
    padding: 0.25rem;
  }

  .hero .container {
    width: 95%;
  }
  </style>
</head>

<body>
  <section class="hero is-primary">
    <div class="hero-body">
      <div class="container">
        <h1 class="title"> Bulmaswatch </h1>
        <h2 class="subtitle"> Static preview — pick a theme </h2>
      </div>
    </div>
  </section>
  <div class="container">
    <div class="columns">
      <div class="column">
${sections.join('\n')}
      </div>
    </div>
  </div>
${footer}
  <div class="switcher select">
    <select id="theme-switcher">
${options}
    </select>
  </div>
  <script type="text/javascript">
  function switchTheme(theme) {
    // cache-buster: theme CSS is served without versioned URLs, so browsers
    // happily show stale styles after a rebuild
    document.getElementById('stylesheet').href = theme + '/bulmaswatch.min.css?v=' + Date.now();
    var title = theme.charAt(0).toUpperCase() + theme.slice(1);
    window.history.replaceState(theme, title, '?' + theme);
    document.title = title + ' — Bulmaswatch preview';
  }

  var switcher = document.getElementById('theme-switcher');
  switcher.addEventListener('change', function(e) { switchTheme(e.target.value); });
  if (window.location.search) {
    var initial = window.location.search.substring(1);
    if (${JSON.stringify(THEMES)}.includes(initial)) {
      switcher.value = initial;
      switchTheme(initial);
    }
  }

  // modal close
  document.querySelectorAll('.modal-background, .modal-close').forEach(function(el) {
    el.addEventListener('click', function() {
      var modal = el.closest('.modal');
      if (modal) modal.classList.remove('is-active');
    });
  });

  // navbar burger
  document.querySelectorAll('.navbar-burger').forEach(function(burger) {
    burger.addEventListener('click', function() {
      var target = document.getElementById(burger.dataset.target) || burger.nextElementSibling;
      burger.classList.toggle('is-active');
      if (target) target.classList.toggle('is-active');
    });
  });

  // dropdowns (click-to-toggle for non-hoverable)
  document.querySelectorAll('.dropdown').forEach(function(dd) {
    if (dd.classList.contains('is-hoverable')) return;
    dd.addEventListener('click', function(event) {
      event.stopPropagation();
      dd.classList.toggle('is-active');
    });
  });
  document.addEventListener('click', function() {
    document.querySelectorAll('.dropdown.is-active').forEach(function(dd) { dd.classList.remove('is-active'); });
  });
  </script>
</body>

</html>
`;

writeFileSync(join(ROOT, 'preview.html'), html);
console.log(`preview.html written — ${SECTIONS.length} component sections, ${THEMES.length} themes in the switcher`);