import { readFileSync } from 'fs';
import { resolve } from 'path';
import ts from 'typescript';

type Route = { method: string; path: string };

const METHODS = ['get', 'post', 'put', 'delete', 'patch'];
const MENTION = /\b(GET|POST|PUT|DELETE|PATCH)\b[`\s]+(\/[\w:{}|.\-/]*)/g;

const read = (path: string) => readFileSync(resolve(__dirname, path), 'utf8');
const label = ({ method, path }: Route) => `${method} ${path}`;

function codeRoutes(source: string) {
  const routes: Route[] = [];
  const unreadable: string[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === 'router' &&
      node.expression.name.text !== 'use'
    ) {
      const method = node.expression.name.text;
      const path = node.arguments[0];
      if (METHODS.includes(method) && path && ts.isStringLiteralLike(path)) {
        routes.push({ method: method.toUpperCase(), path: path.text });
      } else {
        unreadable.push(node.getText().split('\n')[0]!);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile('router.ts', source, ts.ScriptTarget.Latest, true));
  return { routes, unreadable };
}

function mentions(text: string): Route[] {
  return [...text.matchAll(MENTION)].map(m => ({
    method: m[1]!,
    path: m[2]!,
  }));
}

function matches(code: Route, doc: Route) {
  const codeSegments = code.path.split('/');
  const docSegments = doc.path.split('/');
  return (
    code.method === doc.method &&
    codeSegments.length === docSegments.length &&
    codeSegments.every((s, i) => s.startsWith(':') || s === docSegments[i])
  );
}

const backends = [
  {
    router: 'plugins/cloud-agents-backend/src/router.ts',
    doc: 'docs/API.md',
  },
  {
    router: 'plugins/assistant-backend/src/router.ts',
    doc: 'docs/ASSISTANT.md',
  },
];

describe.each(backends)('$doc', ({ router, doc }) => {
  const { routes, unreadable } = codeRoutes(read(`../../../${router}`));
  const text = read(`../../../${doc}`);

  it('can read every route the router registers', () => {
    expect(
      unreadable.map(
        call =>
          `${router} registers a route this test cannot read: ${call}. Write it as router.<get|post|put|delete|patch>('/literal/path', ...).`,
      ),
    ).toEqual([]);
  });

  it('documents every route the router registers', () => {
    const all = mentions(text);
    const undocumented = routes
      .filter(route => !all.some(m => matches(route, m)))
      .map(
        route =>
          `${label(
            route,
          )} is registered in ${router} but ${doc} never mentions it. Document it in ${doc}.`,
      );
    expect(routes).not.toEqual([]);
    expect(undocumented).toEqual([]);
  });

  it('has no route heading the router does not register', () => {
    const headings = text
      .split('\n')
      .filter(line => line.startsWith('### '))
      .flatMap(mentions);
    const unknown = headings
      .filter(h => !routes.some(route => matches(route, h)))
      .map(
        h =>
          `${doc} has a heading for ${label(
            h,
          )} but ${router} registers no such route. Remove the heading or register the route.`,
      );
    expect(unknown).toEqual([]);
  });
});
