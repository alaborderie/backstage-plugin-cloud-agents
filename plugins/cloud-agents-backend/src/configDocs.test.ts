import { readdirSync, readFileSync } from 'fs';
import { join, resolve } from 'path';
import ts from 'typescript';

type Read = { key: string; leaf: boolean; file: string };
type Pair = { key: string; env: string; file: string };

const root = resolve(__dirname, '../../..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');

const OR_OPERATORS = [
  ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.BarBarToken,
];
const literal = (node?: ts.Node) =>
  node && ts.isStringLiteralLike(node) ? node.text : undefined;
const related = (a: string, b: string) =>
  a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`);

/**
 * The config keys and env vars one source file reads. A key is read by a
 * `config.get*('x.y')` call, by one on a sub-config bound earlier with
 * `getOptionalConfig('x')`, or by `readString(config, 'x.y', env, 'ENV')`. An
 * env var counts when it is paired with a key: readString's 4th argument, or
 * `env.ENV` / `process.env.ENV` next to a key call in a `??` / `||` chain.
 */
function codeFacts(source: string, file: string) {
  const reads: Read[] = [];
  const pairs: Pair[] = [];
  const bound = new Map<string, string>();

  const prefixOf = (node: ts.Expression): string | undefined => {
    if (!ts.isIdentifier(node)) return undefined;
    return node.text === 'config' ? '' : bound.get(node.text);
  };
  const keyCall = (node: ts.Node) => {
    if (
      !ts.isCallExpression(node) ||
      !ts.isPropertyAccessExpression(node.expression) ||
      !node.expression.name.text.startsWith('get')
    ) {
      return undefined;
    }
    const arg = literal(node.arguments[0]);
    const prefix = prefixOf(node.expression.expression);
    if (arg === undefined || prefix === undefined) return undefined;
    const method = node.expression.name.text;
    return {
      key: prefix ? `${prefix}.${arg}` : arg,
      leaf: !/Config(Array)?$/.test(method),
    };
  };
  const envName = (node: ts.Node) => {
    if (
      !ts.isPropertyAccessExpression(node) &&
      !ts.isElementAccessExpression(node)
    ) {
      return undefined;
    }
    const target = node.expression;
    const isEnv =
      (ts.isIdentifier(target) && target.text === 'env') ||
      (ts.isPropertyAccessExpression(target) &&
        target.name.text === 'env' &&
        target.expression.getText() === 'process');
    if (!isEnv) return undefined;
    return ts.isPropertyAccessExpression(node)
      ? node.name.text
      : literal(node.argumentExpression);
  };
  const chainKeys = (node: ts.Node) => {
    const keys: string[] = [];
    const walk = (n: ts.Node) => {
      const call = keyCall(n);
      if (call?.leaf) keys.push(call.key);
      ts.forEachChild(n, walk);
    };
    walk(node);
    return keys;
  };

  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer
    ) {
      const call = keyCall(node.initializer);
      if (call && !call.leaf) bound.set(node.name.text, call.key);
    }
    const call = keyCall(node);
    if (call) reads.push({ ...call, file });
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'readString'
    ) {
      const key = literal(node.arguments[1]);
      const env = literal(node.arguments[3]);
      if (key !== undefined) reads.push({ key, leaf: true, file });
      if (key !== undefined && env !== undefined) {
        pairs.push({ key, env, file });
      }
    }
    const env = envName(node);
    if (env) {
      let top: ts.Node = node;
      while (
        ts.isBinaryExpression(top.parent) &&
        OR_OPERATORS.includes(top.parent.operatorToken.kind)
      ) {
        top = top.parent;
      }
      for (const key of chainKeys(top)) pairs.push({ key, env, file });
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true));
  return { reads, pairs };
}

function sourceFiles(dir: string): string[] {
  return (readdirSync(join(root, dir), { recursive: true }) as string[])
    .filter(f => f.endsWith('.ts') && !/\.test\.ts$|__testUtils__/.test(f))
    .map(f => `${dir}/${f}`);
}

/** The rows of the first table under `## heading`: key and env var cells. */
function docRows(text: string, heading: string) {
  const lines = text.split('\n');
  const start = lines.findIndex(line => line === `## ${heading}`);
  const rows: { key: string; env: string }[] = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.startsWith('|')) {
      if (rows.length) break;
      continue;
    }
    const [keys = '', env = ''] = line.split('|').slice(1);
    for (const [, key] of keys.matchAll(/`([^`]+)`/g)) {
      rows.push({ key: key!, env: env.trim().replace(/`/g, '') });
    }
  }
  return rows;
}

const backends = [
  {
    src: 'plugins/cloud-agents-backend/src',
    doc: 'README.md',
    heading: 'Configure it',
    prefix: 'cloudAgents.',
  },
  {
    src: 'plugins/assistant-backend/src',
    doc: 'docs/ASSISTANT.md',
    heading: 'Configuration',
    prefix: 'assistant.',
  },
];

describe.each(backends)('$doc "$heading" table', backend => {
  const { src, doc, heading, prefix } = backend;
  const facts = sourceFiles(src).map(file => codeFacts(read(file), file));
  const all = [...facts.flatMap(f => f.reads)].filter(r =>
    r.key.startsWith(prefix),
  );
  // A sub-config read (`cloudAgents.job`) is covered by the keys read under it.
  const reads = all.filter(
    r => r.leaf || !all.some(o => o.key.startsWith(`${r.key}.`)),
  );
  const pairs = facts
    .flatMap(f => f.pairs)
    .filter(p => p.key.startsWith(prefix));
  const rows = docRows(read(doc), heading);

  it('lists every key the code reads', () => {
    expect(rows).not.toEqual([]);
    expect(reads).not.toEqual([]);
    const missing = reads
      .filter(r => !rows.some(row => related(row.key, r.key)))
      .map(
        r =>
          `${r.key} is read in ${r.file} but the ${doc} "${heading}" table has no row for it. Add a row.`,
      );
    expect(missing).toEqual([]);
  });

  it('lists only keys the code reads', () => {
    const unknown = rows
      .filter(row => !reads.some(r => related(row.key, r.key)))
      .map(
        row =>
          `${doc} documents ${row.key} but nothing in ${src} reads it. Remove the row or read the key.`,
      );
    expect(unknown).toEqual([]);
  });

  it('pairs each key with the env var the code falls back to', () => {
    const inCode = pairs.map(p => `${p.key} = ${p.env}`);
    const inDoc = rows.filter(row => row.env).map(r => `${r.key} = ${r.env}`);
    const drift = [
      ...pairs
        .filter(p => !inDoc.includes(`${p.key} = ${p.env}`))
        .map(
          p =>
            `${p.file} reads env ${p.env} for ${p.key} but the ${doc} row for ${p.key} lists no, or a different, Environment variable. Set it to ${p.env}.`,
        ),
      ...rows
        .filter(row => row.env && !inCode.includes(`${row.key} = ${row.env}`))
        .map(
          row =>
            `${doc} lists env ${row.env} for ${row.key} but ${src} reads no such pair. Fix or empty the Environment variable cell.`,
        ),
    ];
    expect(drift).toEqual([]);
  });
});
