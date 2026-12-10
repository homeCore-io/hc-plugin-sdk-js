// A plugin written as an ES module (hc-matter) imports the SDK by name:
// `import { Action, PluginBase } from 'homecore-plugin-sdk'`. Node finds a
// CommonJS module's names by reading its `module.exports = { … }` literal,
// and stops at the first entry that is not a plain name, so 0.4.12 offered
// only PluginBase and instanceOf. Every export must reach an ES module.
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

test('every export can be imported by name from an ES module', () => {
  const cjs = Object.keys(require('..')).sort();
  const url = pathToFileURL(path.join(__dirname, '..', 'index.js')).href;
  const out = execFileSync(process.execPath, [
    '--input-type=module',
    '-e',
    `import * as sdk from ${JSON.stringify(url)};
     console.log(JSON.stringify(Object.keys(sdk).filter((k) => k !== 'default' && k !== 'module.exports')))`,
  ], { encoding: 'utf8' });
  expect(JSON.parse(out).sort()).toEqual(cjs);
});
