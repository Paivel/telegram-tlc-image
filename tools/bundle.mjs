// Minimal CommonJS bundler for the plugins of this repository (no npm dependencies).
// bundle(entry, { banner, root, ids }) puts every file reached through a relative require() into one main.js:
//   <banner>"use strict"; + a tiny module loader + __modules["<path from root>"] = function (module, exports) { <file> };
// Relative requires become __require("<path from root>"); requires of other modules (obsidian, electron, fs…) stay.
// Modules are written in the order they finish loading (a file after the files it requires).
// ids (optional) maps a path from root to the module name written in main.js; a plugin's own repository uses it to
// build the same main.js as this repository (its src/ is named <plugin>/src/ here).
import { readFileSync } from 'node:fs';
import { dirname, resolve, relative, sep } from 'node:path';

const RUNTIME = `"use strict";
const __modules = {};
const __cache = {};
function __require(id) {
  if (__cache[id]) return __cache[id].exports;
  const module = { exports: {} };
  __cache[id] = module;
  __modules[id](module, module.exports);
  return module.exports;
}
`;
const REL_REQUIRE = /\brequire\((['"])(\.\.?\/[^'"]+)\1\)/g;

export function bundle(entry, { banner = '', root, ids = (p) => p }) {
  const idOf = (abs) => ids(relative(root, abs).split(sep).join('/'));
  const order = []; const code = new Map(); const seen = new Set();
  const visit = (abs) => {
    const id = idOf(abs);
    if (seen.has(id)) return id;
    seen.add(id);
    const src = readFileSync(abs, 'utf8').replace(REL_REQUIRE, (m, q, p) => {
      const dep = resolve(dirname(abs), /\.(c?js|json)$/.test(p) ? p : `${p}.js`);
      return `__require("${visit(dep)}")`;
    });
    code.set(id, src); order.push(id);
    return id;
  };
  const main = visit(resolve(entry));
  let out = banner + RUNTIME;
  for (const id of order) out += `__modules["${id}"] = function (module, exports) {\n${code.get(id)}\n};\n`;
  return `${out}\nmodule.exports = __require("${main}");\n`;
}
