// Bundles the ES-module sources in src/ into a single classic (non-module)
// MV3 content script at <repo-root>/content.js.
//
// Why: Chrome does not execute content_scripts declared with "type": "module"
// as modules (the field is ignored for content scripts), so `import` in
// src/content.js throws "Cannot use import statement outside a module".
// The bundle inlines every module in dependency order with all import/export
// syntax stripped, wrapped in one IIFE. src/ stays the source of truth for
// development and unit tests; the bundle is a build artifact.
//
// Usage: npm run build   (or: node tools/build-content.js)
// Must be re-run after any change under src/.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SRC = path.join(ROOT, 'src');
const OUT = path.join(ROOT, 'content.js');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));

// Dependency order: leaves first. export.js imports selectors; content.js
// imports everything and comes last.
const ORDER = [
  'compat/selectors.js',
  'crypto.js',
  'context-data.js',
  'chatlog.js',
  'export.js',
  'content.js',
];

function stripImports(src) {
  // Removes static `import ... from '...';` statements, including multi-line.
  // Safe here: no bundled line otherwise starts with the `import` keyword
  // followed by whitespace (e.g. "!important" inside CSS strings is mid-line).
  return src.replace(/^\s*import\s[\s\S]*?from\s+['"][^'"]+['"]\s*;?\s*$/gm, '');
}

function stripExports(src) {
  // `export async function f` -> `async function f`, etc. No
  // `export {`, `export default` or `export *` forms exist in src/.
  const out = src.replace(/^(\s*)export\s+(?=(?:async\s+function|function|const|let|var|class)\b)/gm, '$1');
  if (/^\s*export\s/m.test(out)) {
    throw new Error('Unsupported export form left after stripping (only "export <decl>" is handled)');
  }
  return out;
}

const parts = ORDER.map((rel) => {
  const raw = fs.readFileSync(path.join(SRC, rel), 'utf8').replace(/\r\n/g, '\n');
  return { rel, code: stripExports(stripImports(raw)).trim() };
});

// content.js uses `ChatLog.<fn>` (namespace import of chatlog.js). After
// inlining, those functions are top-level, so provide a namespace shim.
// Derived from actual usages so it cannot drift out of sync.
const entry = parts.find((p) => p.rel === 'content.js').code;
const usedNs = [...new Set([...entry.matchAll(/ChatLog\.(\w+)/g)].map((m) => m[1]))];
const shim = usedNs.length
  ? `\n// Namespace shim for the former \`import * as ChatLog\` (see chatlog.js).\nconst ChatLog = { ${usedNs.join(', ')} };\n`
  : '\n';

const bundle = `// ===========================================================================
// ChatGPT Enhanced - content.js  v${manifest.version}  (BUNDLED - do not edit by hand)
// Classic MV3 content script built from src/ by tools/build-content.js.
// Sources: ${ORDER.join(', ')}
// Rebuild: npm run build
// ===========================================================================
(function () {
'use strict';
${parts.map((p) => `\n// ----- src/${p.rel} -----\n${p.code}`).join('\n')}${shim}
})();
`;

fs.writeFileSync(OUT, bundle);

// Self-check: no import/export syntax may survive in a classic script.
const check = fs.readFileSync(OUT, 'utf8');
if (/^\s*(import\s|export\s)/m.test(check)) {
  throw new Error('Bundle still contains import/export statements');
}
console.log(`Bundled ${ORDER.length} modules -> content.js (${Buffer.byteLength(bundle)} bytes)`);
console.log(`ChatLog shim: { ${usedNs.join(', ')} }`);
