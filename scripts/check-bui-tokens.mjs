// Fails when plugin CSS hard-codes a color or reads a custom property nothing defines.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const stylesPath = createRequire(join(root, 'plugins/cloud-agents/package.json')).resolve(
  '@backstage/ui/css/styles.css',
);
const buiVersion = JSON.parse(
  readFileSync(join(dirname(stylesPath), '../../package.json'), 'utf8'),
).version;
const defined = css => new Set([...css.matchAll(/(--[\w-]+)\s*:/g)].map(m => m[1]));
const buiTokens = defined(readFileSync(stylesPath, 'utf8'));

const files = execFileSync('git', ['ls-files', 'plugins/*/src/**/*.css'], { cwd: root, encoding: 'utf8' })
  .split('\n')
  .filter(Boolean)
  .map(file => ({
    file,
    pkg: file.split('/')[1],
    css: readFileSync(join(root, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, c => c.replace(/[^\n]/g, ' ')),
  }));
const local = {};
for (const { pkg, css } of files) local[pkg] = new Set([...(local[pkg] ?? []), ...defined(css)]);
const inline = execFileSync('git', ['ls-files', 'plugins/*/src/**/*.tsx'], { cwd: root, encoding: 'utf8' });
for (const file of inline.split('\n').filter(Boolean)) {
  const names = readFileSync(join(root, file), 'utf8').matchAll(/['"](--[\w-]+)['"]\s*:/g);
  for (const [, name] of names) local[file.split('/')[1]]?.add(name);
}

const color = /#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\(/gi;
const errors = [];
let vars = 0;
for (const { file, pkg, css } of files) {
  css.split('\n').forEach((text, i) => {
    const at = `${file}:${i + 1}`;
    for (const [hit] of text.matchAll(color)) {
      errors.push(
        `${at}: ${hit} is a hard-coded color. The UI reads only Backstage UI tokens so it follows the app theme. Use a --bui-* variable from @backstage/ui/css/styles.css, or a local alias of one.`,
      );
    }
    for (const [, name, fallback] of text.matchAll(/var\(\s*(--[\w-]+)\s*(,)?/g)) {
      vars++;
      if (fallback) continue;
      if (name.startsWith('--bui-')) {
        if (!buiTokens.has(name)) {
          errors.push(
            `${at}: ${name} is not a Backstage UI token (@backstage/ui ${buiVersion} defines no such variable). Fix the name, or give var() a fallback if BUI sets it at runtime.`,
          );
        }
      } else if (!local[pkg].has(name)) {
        errors.push(
          `${at}: ${name} is defined in no CSS file or inline style of plugins/${pkg}. Define it as a local alias of a --bui-* variable, fix the name, or give var() a fallback.`,
        );
      }
    }
  });
}

if (errors.length > 0) {
  for (const error of errors) console.error(error);
  process.exit(1);
}
console.log(`bui:check ok: ${files.length} CSS files, ${vars} var() uses, @backstage/ui ${buiVersion}`);
