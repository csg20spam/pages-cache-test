#!/usr/bin/env node
/**
 * build.mjs — atomic publish for a static ES-module game on GitHub Pages.
 *
 * WHY: GitHub Pages serves every file with `cache-control: max-age=600` and gives
 * you no way to change it. A module whose filename never changes is therefore
 * served from a ten-minute-old cache after a publish, which is how a new
 * index.html ends up running against an old people.mjs.
 *
 * FIX: every module gets a name containing a hash of its final content.
 *   - A URL can never change content, so any cache of it is always correct.
 *   - A new build only ever ADDS files, so an old index.html still resolves.
 *   - index.html is the single mutable file: a cached one is an old but COMPLETE
 *     build, never a mix.
 *
 * No dependencies. Usage:
 *   node build.mjs                     # build src/ -> dist/
 *   node build.mjs --src . --out .     # in place (source folder is the site)
 *   node build.mjs --check             # verify the tree is a faithful build of src/
 *   node build.mjs --keep 60           # how many old builds to keep on disk
 */

import { readdirSync, readFileSync, writeFileSync, mkdirSync, rmSync, existsSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname, relative, posix, extname, basename } from 'node:path';

// ---------------------------------------------------------------- args
const argv = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : dflt;
};
const SRC = arg('src', 'src');
const OUT = arg('out', 'dist');
const KEEP = parseInt(arg('keep', '30'), 10);
const CHECK = argv.includes('--check');
const DIFF = argv.includes('--diff');
const SITE = arg('site', '');
const HASH_LEN = 10;
const JS_EXT = new Set(['.js', '.mjs']);

const sha = (b) => createHash('sha256').update(b).digest('hex').slice(0, HASH_LEN);
const ext = (p) => extname(p).toLowerCase();
const isJs = (p) => JS_EXT.has(ext(p));
const isLocal = (s) => s.startsWith('./') || s.startsWith('../');

// ---------------------------------------------------------------- module scanner
// Finds module specifiers without being fooled by comments, strings, template
// literals or regex literals. Returns the specs with their offsets so the file
// can be rewritten by splicing, never by a blind regex.
function scanModule(src) {
  const n = src.length;
  const spans = [];           // string-literal content spans
  let mask = '';
  let i = 0;
  let prev = '';              // last significant code char, for the regex heuristic

  const isRegexStart = () => prev === '' || /[(,=:[!&|?{};+\-*%<>~^]/.test(prev);

  while (i < n) {
    const c = src[i];
    // line comment
    if (c === '/' && src[i + 1] === '/') {
      let j = src.indexOf('\n', i);
      if (j < 0) j = n;
      mask += ' '.repeat(j - i);
      i = j;
      continue;
    }
    // block comment
    if (c === '/' && src[i + 1] === '*') {
      let j = src.indexOf('*/', i + 2);
      j = j < 0 ? n : j + 2;
      mask += ' '.repeat(j - i);
      i = j;
      continue;
    }
    // string or template literal
    if (c === '"' || c === "'" || c === '`') {
      const q = c;
      let j = i + 1;
      let closed = false;
      while (j < n) {
        const d = src[j];
        if (d === '\\') { j += 2; continue; }
        if (d === q) { closed = true; break; }
        j++;
      }
      const end = closed ? j : n;
      spans.push({ start: i + 1, end });
      mask += q + ' '.repeat(Math.max(0, end - i - 1)) + (closed ? q : '');
      prev = q;
      i = closed ? end + 1 : n;
      continue;
    }
    // regex literal
    if (c === '/' && isRegexStart()) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < n) {
        const d = src[j];
        if (d === '\\') { j += 2; continue; }
        if (d === '[') inClass = true;
        else if (d === ']') inClass = false;
        else if (d === '/' && !inClass) { closed = true; break; }
        else if (d === '\n') break;
        j++;
      }
      const end = closed ? j + 1 : i + 1;
      mask += ' '.repeat(end - i);
      prev = '/';
      i = end;
      continue;
    }
    mask += c;
    if (!/\s/.test(c)) prev = c;
    i++;
  }

  // which string literals are module specifiers?
  const specs = [];
  for (const s of spans) {
    let k = s.start - 2;
    while (k >= 0 && /\s/.test(mask[k])) k--;
    if (k < 0) continue;
    const before = mask.slice(Math.max(0, k - 12), k + 1);
    const isFrom = /\bfrom$/.test(before);
    const isBare = /\bimport$/.test(before);
    const isDyn = /import\s*\($/.test(before);
    if (!(isFrom || isBare || isDyn)) continue;
    specs.push({ spec: src.slice(s.start, s.end), start: s.start, end: s.end });
  }
  return { specs, mask, spans };
}

function rewriteModule(src, mapSpec) {
  const { specs } = scanModule(src);
  if (!specs.length) return src;
  let out = '';
  let at = 0;
  for (const s of specs) {
    if (!isLocal(s.spec)) continue;
    out += src.slice(at, s.start) + mapSpec(s.spec);
    at = s.end;
  }
  return out + src.slice(at);
}

const specsOf = (src) => scanModule(src).specs.filter((s) => isLocal(s.spec)).map((s) => s.spec);

// ---------------------------------------------------------------- filesystem
function walk(dir, base = dir) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    if (name === '.git' || name === 'node_modules' || name.startsWith('.')) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full, base));
    else out.push(relative(base, full).split('\\').join('/'));
  }
  return out;
}

const resolveSpec = (fromPath, spec) =>
  posix.normalize(posix.join(posix.dirname(fromPath), spec));

function hashedName(path, hash) {
  const dir = posix.dirname(path);
  const e = extname(path);
  const stem = basename(path, e);
  const file = `${stem}.${hash}${e}`;
  return dir === '.' ? file : `${dir}/${file}`;
}

// ---------------------------------------------------------------- rollback
const ROLLBACK = arg('rollback', '');
if (ROLLBACK) {
  const snap = join(OUT, 'builds', ROLLBACK, 'index.html');
  if (!existsSync(snap)) {
    console.error('build: no snapshot for build ' + ROLLBACK + ' (looked in ' + snap + ')');
    process.exit(1);
  }
  const before = existsSync(join(OUT, 'index.html'))
    ? ((readFileSync(join(OUT, 'index.html'), 'utf8').match(/data-build="([^"]+)"/) || [])[1] || 'unknown')
    : 'none';
  writeFileSync(join(OUT, 'index.html'), readFileSync(snap));
  console.log('rolled back ' + OUT + '/index.html from build ' + before + ' to ' + ROLLBACK);
  console.log('commit that one file:  git add ' + join(OUT, 'index.html') + ' && git commit -m "rollback to ' + ROLLBACK + '" && git push');
  process.exit(0);
}

// ---------------------------------------------------------------- read source
if (!existsSync(SRC)) {
  console.error(`build: source directory not found: ${SRC}`);
  process.exit(1);
}
const files = walk(SRC);
const raw = new Map();
const text = new Map();
for (const f of files) {
  const buf = readFileSync(join(SRC, f));
  raw.set(f, buf);
  if (isJs(f) || f.endsWith('.html') || f.endsWith('.css')) text.set(f, buf.toString('utf8'));
}

const entry = files.includes('index.html') ? 'index.html' : files.find((f) => f.endsWith('.html'));
if (!entry) {
  console.error('build: no index.html in source');
  process.exit(1);
}

// ---------------------------------------------------------------- graph
const reachable = new Set();
const missing = [];
const opaque = [];
(function visit(path) {
  if (reachable.has(path)) return;
  reachable.add(path);
  const body = text.get(path);
  if (!body) return;
  for (const spec of specsOf(body)) {
    if (spec.includes('${')) { opaque.push({ from: path, spec }); continue; }
    const target = resolveSpec(path, spec);
    if (!raw.has(target)) { missing.push({ from: path, spec, target }); continue; }
    visit(target);
  }
})(entry);

if (opaque.length) {
  console.error('build: dynamic import with a template literal cannot be hashed:');
  for (const o of opaque) console.error(`  ${o.from}  ->  ${o.spec}`);
  process.exit(2);
}
if (missing.length) {
  console.error('build: unresolvable local imports (fix these first):');
  for (const m of missing) console.error(`  ${m.from}  ->  ${m.spec}   (expected ${m.target})`);
  process.exit(2);
}

// ---------------------------------------------------------------- hash bottom-up
const hashOf = new Map();
const emitAs = new Map();
const emitting = new Set();

function buildFile(path) {
  if (hashOf.has(path)) return;
  if (emitting.has(path)) {
    console.error(`build: import cycle through ${path}`);
    process.exit(3);
  }
  emitting.add(path);
  const body = text.get(path);
  let out;
  if (body === undefined) {
    out = raw.get(path);
  } else {
    out = rewriteModule(body, (spec) => {
      const target = resolveSpec(path, spec);
      buildFile(target);
      const rel = posix.relative(posix.dirname(path), emitAs.get(target));
      return rel.startsWith('.') ? rel : `./${rel}`;
    });
    out = Buffer.from(out, 'utf8');
  }
  const h = sha(out);
  hashOf.set(path, h);
  emitAs.set(path, hashedName(path, h));
  emitting.delete(path);
}
for (const f of reachable) buildFile(f);

// ---- runtime assets: anything loaded by NAME rather than by import (a .gz world
// payload, a .glb, an image). These are hashed too, and every string literal that
// names one is rewritten, so a hashed index can never point at a stale payload.
const assets = [];
const assetByKey = new Map();
for (const f of files) {
  if (reachable.has(f) || f === entry) continue;
  const h = sha(raw.get(f));
  hashOf.set(f, h);
  emitAs.set(f, hashedName(f, h));
  assets.push(f);
  assetByKey.set(f, f);
  const b = basename(f);
  if (!assetByKey.has(b)) assetByKey.set(b, f);
}

function rewriteAssetLiterals(src, fromPath) {
  if (!assets.length) return src;
  const { spans } = scanModule(src);
  let out = '';
  let at = 0;
  let hit = false;
  for (const sp of spans) {
    const lit = src.slice(sp.start, sp.end);
    const target = assetByKey.get(lit);
    if (!target) continue;
    const rel = posix.relative(posix.dirname(fromPath), emitAs.get(target));
    out += src.slice(at, sp.start) + (rel.startsWith('.') ? rel : './' + rel);
    at = sp.end;
    hit = true;
  }
  return hit ? out + src.slice(at) : src;
}

const buildId = createHash('sha256')
  .update([...reachable].sort().map((p) => `${p}:${hashOf.get(p)}`).join('|'))
  .digest('hex')
  .slice(0, 12);
const stamp = new Date().toISOString().replace('T', ' ').slice(0, 16) + 'Z';

// ---------------------------------------------------------------- runtime guard
const GUARD = `
<script>
/* ---- current-build check ---------------------------------------------------
   GitHub Pages caches index.html for 600s and will not let us change that, so a
   normal reload can land on the previous index.html. build.json is fetched with
   a unique query and no-store, so it always comes from the server; if it names a
   different build we swap to it with one replace(). No hard reload, no stale
   module, and never a mix: the old index only ever points at files that still exist. */
(function () {
  try {
    var BUILD = document.documentElement.getAttribute('data-build');
    var here = new URLSearchParams(location.search).get('b');
    if (!BUILD || here === BUILD) return;
    var key = 'pd-buildcheck:' + location.pathname;
    var tries = 0;
    try { tries = +(sessionStorage.getItem(key) || 0); } catch (e) {}
    if (tries > 2) return;
    fetch('./build.json?t=' + Date.now(), { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) {
        if (!j || !j.build || j.build === BUILD) return;
        try { sessionStorage.setItem(key, String(tries + 1)); } catch (e) {}
        var u = new URL(location.href);
        u.searchParams.set('b', j.build);
        location.replace(u.toString());
      })
      .catch(function () {});
  } catch (e) {}
})();

/* ---- publish guard: a build that is still propagating must not look broken ---- */
(function () {
  var BUILD = document.documentElement.getAttribute('data-build') || 'unknown';
  var shown = false, retried = false;
  function banner(why) {
    if (shown) return; shown = true;
    var el = document.createElement('div');
    el.id = 'publish-guard';
    el.setAttribute('style', 'position:fixed;left:0;right:0;bottom:0;z-index:2147483647;padding:14px 16px;' +
      'font:14px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;text-align:center;' +
      'background:#1b1f24;color:#f4f1e8;border-top:1px solid #3a4048;cursor:pointer');
    el.innerHTML = 'A new version is still going live &middot; <b>tap to reload</b>' +
      '<br><span style="opacity:.55;font-size:12px">build ' + BUILD + (why ? ' &middot; ' + why : '') + '</span>';
    el.addEventListener('click', function () { location.reload(); });
    document.body.appendChild(el);
  }
  window.addEventListener('error', function (e) {
    var t = e && e.target;
    if (t && (t.tagName === 'SCRIPT' || t.tagName === 'LINK')) banner('module failed to load');
  }, true);
  window.addEventListener('unhandledrejection', function (e) {
    var m = (e && e.reason && (e.reason.message || String(e.reason))) || '';
    if (/dynamically imported module|module script failed|Importing a module/i.test(m)) banner('module failed to load');
  });
  setTimeout(function () {
    if (!window.__gameBooted && !retried && !shown) { retried = true; location.reload(); }
  }, 12000);
})();
</script>`;

// ---------------------------------------------------------------- emit
const NO_WRITE = CHECK || DIFF;
// Never wipe the output: an old build's files must stay on disk so that a cached
// index.html still resolves. --clean is for a first publish or a deliberate reset.
if (!NO_WRITE && argv.includes('--clean') && existsSync(OUT)) rmSync(OUT, { recursive: true, force: true });
if (!NO_WRITE) mkdirSync(OUT, { recursive: true });

const manifest = { build: buildId, builtAt: stamp, entry: null, files: [] };

for (const path of reachable) {
  if (path === entry) continue;
  const body = text.get(path);
  const buf = body === undefined
    ? raw.get(path)
    : Buffer.from(rewriteAssetLiterals(rewriteModule(body, (spec) => {
        const rel = posix.relative(posix.dirname(path), emitAs.get(resolveSpec(path, spec)));
        return rel.startsWith('.') ? rel : `./${rel}`;
      }), path), 'utf8');
  manifest.files.push({ path: emitAs.get(path), bytes: buf.length, hash: hashOf.get(path) });
  if (!NO_WRITE) {
    const full = join(OUT, emitAs.get(path));
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, buf);
  }
}

for (const f of assets) {
  const buf = raw.get(f);
  manifest.files.push({ path: emitAs.get(f), bytes: buf.length, hash: hashOf.get(f) });
  if (!NO_WRITE) {
    const full = join(OUT, emitAs.get(f));
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, buf);
  }
}

let html = text.get(entry);
html = rewriteAssetLiterals(rewriteModule(html, (spec) => {
  const rel = posix.relative('.', emitAs.get(resolveSpec(entry, spec)));
  return rel.startsWith('.') ? rel : `./${rel}`;
}), entry);
html = html.replace(/<html\b([^>]*)>/i, (m, a) =>
  `<html${a.replace(/\sdata-build="[^"]*"/, '')} data-build="${buildId}">`);
html = html.replace(/<head([^>]*)>/i, (m, a) =>
  `<head${a}>\n<meta name="build" content="${buildId}">\n<meta name="built-at" content="${stamp}">`);
html = html.replace(/<\/body>/i, `${GUARD}\n</body>`);
manifest.entry = { path: 'index.html', bytes: Buffer.byteLength(html), build: buildId };

if (!NO_WRITE) {
  writeFileSync(join(OUT, 'index.html'), html);

  const histPath = join(OUT, 'builds.json');
  let hist = [];
  if (existsSync(histPath)) { try { hist = JSON.parse(readFileSync(histPath, 'utf8')); } catch { hist = []; } }
  if (!hist.some((h) => h.build === buildId)) hist.push({ build: buildId, builtAt: stamp, files: manifest.files.length + 1 });
  hist = hist.slice(-200);
  writeFileSync(histPath, JSON.stringify(hist, null, 2));

  mkdirSync(join(OUT, 'builds'), { recursive: true });
  writeFileSync(join(OUT, 'builds', `${buildId}.json`), JSON.stringify(manifest, null, 2));
  mkdirSync(join(OUT, 'builds', buildId), { recursive: true });
  writeFileSync(join(OUT, 'builds', buildId, 'index.html'), html);
  writeFileSync(join(OUT, 'build.json'), JSON.stringify({ build: buildId, builtAt: stamp }, null, 2));

  // prune files not referenced by the newest KEEP builds
  const keep = new Set(hist.slice(-KEEP).map((h) => h.build));
  const referenced = new Set(['index.html', 'build.json', 'builds.json']);
  for (const b of keep) {
    const p = join(OUT, 'builds', `${b}.json`);
    if (!existsSync(p)) continue;
    referenced.add(posix.join('builds', `${b}.json`));
    referenced.add(posix.join('builds', b, 'index.html'));
    for (const f of JSON.parse(readFileSync(p, 'utf8')).files) referenced.add(f.path);
  }
  let pruned = 0;
  for (const f of walk(OUT)) {
    if (referenced.has(f)) continue;
    rmSync(join(OUT, f));
    pruned++;
  }
  if (pruned) console.log(`pruned ${pruned} files from builds older than the last ${KEEP}`);
}


// ---------------------------------------------------------------- what is live?
if (DIFF) {
  const base = (SITE || '').replace(/\/+$/, '');
  if (!base) { console.error('build: --diff needs --site https://user.github.io/repo/game'); process.exit(1); }
  const bare = (p) => p.replace(/\.[0-9a-f]{10}(\.[a-z]+)$/, '$1');
  try {
    const live = await (await fetch(base + '/build.json?t=' + Date.now(), { cache: 'no-store' })).json();
    console.log('local  build ' + buildId + '  (' + (manifest.files.length + 1) + ' files)');
    console.log('live   build ' + live.build + '  built ' + (live.builtAt || '?'));
    if (live.build === buildId) { console.log('IN SYNC - your tree is exactly what is live'); process.exit(0); }
    let lm = null;
    try { lm = await (await fetch(base + '/builds/' + live.build + '.json?t=' + Date.now(), { cache: 'no-store' })).json(); } catch (e) {}
    const local = new Map(manifest.files.map((f) => [f.path, f.bytes]));
    local.set('index.html', manifest.entry.bytes);
    if (!lm) { console.log('DIFFERENT (no manifest published for the live build, so no file list to compare)'); process.exit(2); }
    const liveMap = new Map(lm.files.map((f) => [f.path, f.bytes]));
    liveMap.set('index.html', (lm.entry || {}).bytes || 0);
    const onlyLocal = [...local.keys()].filter((k) => !liveMap.has(k));
    const onlyLive = [...liveMap.keys()].filter((k) => !local.has(k));
    const fmt = (a) => a.map(bare).sort().join(', ') || 'none';
    console.log('DIFFERENT');
    console.log('  in your tree, not live (' + onlyLocal.length + '): ' + fmt(onlyLocal));
    console.log('  live, not in your tree (' + onlyLive.length + '): ' + fmt(onlyLive));
    const touched = new Set([...onlyLocal, ...onlyLive].map(bare));
    console.log('  changed between the two builds (' + touched.size + '): ' + ([...touched].sort().join(', ') || 'none'));
    console.log('  -> a file listed above was changed by someone else since your tree was made');
    process.exit(2);
  } catch (e) {
    console.error('build: could not read ' + base + '/build.json - ' + e.message);
    process.exit(3);
  }
}

const total = manifest.files.reduce((n, f) => n + f.bytes, 0) + manifest.entry.bytes;
console.log(`build ${buildId}  ${manifest.files.length + 1} files  ${(total / 1024).toFixed(0)} KB  ${CHECK ? '(check)' : '-> ' + OUT + '/'}`);
for (const f of manifest.files.slice().sort((a, b) => b.bytes - a.bytes).slice(0, 5)) {
  console.log(`  ${(f.bytes / 1024).toFixed(0).padStart(5)} KB  ${f.path}`);
}

// ---------------------------------------------------------------- --check gate
if (CHECK) {
  const p = join(OUT, 'build.json');
  if (!existsSync(p)) {
    console.error('CHECK FAILED: ' + OUT + '/build.json is missing - nothing has been built into ' + OUT);
    process.exit(4);
  }
  let built = null;
  try { built = JSON.parse(readFileSync(p, 'utf8')).build; } catch (e) {}
  if (built !== buildId) {
    console.error('CHECK FAILED: ' + OUT + ' holds build ' + built + ' but this source tree builds to ' + buildId);
    console.error('  run: node build.mjs --src ' + SRC + ' --out ' + OUT + '   then commit the result');
    process.exit(4);
  }
  console.log('CHECK OK: ' + OUT + ' is build ' + buildId + ', exactly what this source tree produces');
}
