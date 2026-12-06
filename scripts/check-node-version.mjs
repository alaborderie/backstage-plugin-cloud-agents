import { readFileSync } from 'node:fs';

const root = new URL('..', import.meta.url);
const read = rel => readFileSync(new URL(rel, root), 'utf8');

const expected = read('.node-version').trim();
const checks = [
  {
    file: 'package.json',
    pattern: /"node"\s*:\s*"[^"]*>=(24\.\d+\.\d+)/,
  },
  {
    file: 'runner/package.json',
    pattern: /"node"\s*:\s*">=(24\.\d+\.\d+)/,
  },
  {
    file: 'runner/Dockerfile',
    pattern: /^FROM node:(24\.\d+\.\d+)-/m,
  },
  {
    file: 'runner/README.md',
    pattern: /`node:(24\.\d+\.\d+)-bookworm-slim`/,
  },
];

const errors = [];
for (const { file, pattern } of checks) {
  const match = read(file).match(pattern);
  const actual = match?.[1];
  if (actual !== expected) {
    errors.push(
      `${file}: expected Node ${expected} (from .node-version), found ${actual ?? 'no match'}. Update ${file} or .node-version so they match.`,
    );
  }
}

if (errors.length > 0) {
  for (const error of errors) console.error(error);
  process.exit(1);
}
