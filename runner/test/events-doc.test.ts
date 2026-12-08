import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const DOC = 'runner/EVENTS.md';
const SCHEMA = 'runner/schema/events.v1.schema.json';

interface SchemaNode {
  properties?: Record<string, unknown>;
  allOf?: SchemaNode[];
  $ref?: string;
  oneOf?: SchemaNode[];
}

const schema = JSON.parse(readFileSync(new URL('../schema/events.v1.schema.json', import.meta.url), 'utf8')) as SchemaNode & {
  $defs: Record<string, SchemaNode>;
};
const doc = readFileSync(new URL('../EVENTS.md', import.meta.url), 'utf8');

function def(ref: string): SchemaNode {
  const node = schema.$defs[ref.replace('#/$defs/', '')];
  assert.ok(node, `${SCHEMA} has no ${ref}.`);
  return node;
}

function propertyNames(node: SchemaNode): Set<string> {
  const names = new Set(Object.keys(node.properties ?? {}));
  for (const part of node.allOf ?? []) {
    for (const name of propertyNames(part.$ref ? def(part.$ref) : part)) names.add(name);
  }
  return names;
}

function section(heading: RegExp, text: string): string {
  const start = text.search(heading);
  assert.ok(start >= 0, `${DOC} has no section matching ${String(heading)}.`);
  const rest = text.slice(start).replace(/^.*\n/, '');
  const end = rest.search(/^#{1,2} /m);
  return end < 0 ? rest : rest.slice(0, end);
}

function firstTableFields(body: string): Set<string> {
  const fields = new Set<string>();
  let inTable = false;
  for (const line of body.split('\n')) {
    if (!line.startsWith('|')) {
      if (inTable) break;
      continue;
    }
    inTable = true;
    const firstCell = line.split('|')[1] ?? '';
    for (const match of firstCell.matchAll(/`([^`]+)`/g)) fields.add(match[1] ?? '');
  }
  return fields;
}

function compare(label: string, scope: string, documented: Set<string>, defined: Set<string>): string[] {
  const problems: string[] = [];
  for (const name of documented) {
    if (!defined.has(name)) {
      problems.push(`${DOC} documents ${label} \`${name}\`${scope}, but ${SCHEMA} defines no such ${label}${scope}. Remove the row or add it to the schema.`);
    }
  }
  for (const name of defined) {
    if (!documented.has(name)) {
      problems.push(`${SCHEMA} defines ${label} \`${name}\`${scope}, but ${DOC} does not document it. Add a row for it.`);
    }
  }
  return problems;
}

const eventSection = section(/^## Event types$/m, doc);
const documentedTypes = new Map<string, string>();
for (const part of eventSection.split(/^### /m).slice(1)) {
  const heading = /^`([^`]+)`\n/.exec(part);
  if (heading?.[1]) documentedTypes.set(heading[1], part.slice(heading[0].length));
}
const schemaTypes = new Map<string, SchemaNode>();
for (const option of schema.oneOf ?? []) {
  assert.ok(option.$ref, `${SCHEMA} has a oneOf entry without $ref.`);
  schemaTypes.set(option.$ref.replace('#/$defs/', ''), def(option.$ref));
}

test('EVENTS.md documents exactly the event types in the schema', () => {
  const problems = compare('event type', '', new Set(documentedTypes.keys()), new Set(schemaTypes.keys()));
  assert.equal(problems.length, 0, problems.join('\n'));
});

test('EVENTS.md envelope table lists exactly the schema envelope fields', () => {
  const problems = compare('envelope field', '', firstTableFields(section(/^## Envelope$/m, doc)), propertyNames(schema));
  assert.equal(problems.length, 0, problems.join('\n'));
});

test('EVENTS.md documents exactly the fields each event type has in the schema', () => {
  const problems: string[] = [];
  for (const [type, node] of schemaTypes) {
    const body = documentedTypes.get(type);
    if (body === undefined) continue;
    const defined = propertyNames(node);
    defined.delete('type');
    problems.push(...compare('field', ` on \`${type}\``, firstTableFields(body), defined));
  }
  assert.equal(problems.length, 0, problems.join('\n'));
});
