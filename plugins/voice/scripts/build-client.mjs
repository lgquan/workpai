import { readFileSync, writeFileSync } from 'node:fs';
import ts from 'typescript';

const output = new URL('../lib/client.js', import.meta.url);
const sources = ['call-text', 'client'];
const lines = ['(() => {'];
const sections = [];

for (const name of sources) {
  const source = readFileSync(new URL(`../src/${name}.ts`, import.meta.url), 'utf8');
  const { outputText, sourceMapText } = ts.transpileModule(source, {
    fileName: `${name}.ts`,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, sourceMap: true },
  });
  if (name === 'call-text') lines.push('const callText = (() => {', 'const exports = {};');
  else lines.push('const exports = {};', 'const require = () => callText;');
  const map = JSON.parse(sourceMapText);
  map.sources = [`../src/${name}.ts`];
  sections.push({ offset: { line: lines.length, column: 0 }, map });
  lines.push(...outputText.replace(/\r?\n\/\/# sourceMappingURL=[^\r\n]+\s*$/, '').trimEnd().split(/\r?\n/));
  if (name === 'call-text') lines.push('return exports;', '})();');
}

lines.push('})();', '//# sourceMappingURL=client.js.map', '');
writeFileSync(output, lines.join('\n'));
writeFileSync(new URL('../lib/client.js.map', import.meta.url), JSON.stringify({ version: 3, file: 'client.js', sections }));
