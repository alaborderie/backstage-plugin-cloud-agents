import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Emitter, EXIT_CODES, HARNESSES } from '../src/events.ts';
import type { HarnessName, RunEvent } from '../src/events.ts';
import { harnesses } from '../src/harnesses/index.ts';
import { clipInput, MAX_TEXT } from '../src/json.ts';
import { check } from '../src/proc.ts';
import { collectSecrets, redactDeep, redactString, REDACTED } from '../src/redact.ts';
import { run } from '../src/run.ts';
import { makeValidator, validateStream } from '../scripts/validate-events.ts';

/** EVENTS.md, `tool.call.input`: strings longer than 4,000 characters are cut. */
const MAX_INPUT = 4_000;

/** The runner's `log` event keeps the first 2,000 characters of a non-JSON harness line. */
const MAX_LOG = 2_000;

/** A made-up 40-character credential. No real token appears in this file. */
const SECRET = 'Qz7Kp2Mv4Rt8Ws6Yb3Nc5Hd9Jf1Lg0Te2Ua4Io6P';

/** A made-up 40-character GitHub-format credential that no variable holds. */
const GITHUB_SECRET = 'ghu_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';

/** A made-up token for the stub run itself. No real token appears in this file. */
const STUB_GH_TOKEN = 'ghu_stubRunToken0123456789abcdefghijkl';

const streamsDir = fileURLToPath(new URL('./streams/', import.meta.url));
const fixturesDir = fileURLToPath(new URL('./fixtures/', import.meta.url));
const validate = makeValidator();

function translate(harness: HarnessName, lines: unknown[], secrets: readonly string[]): RunEvent[] {
  const translator = harnesses[harness].createTranslator();
  const emitter = new Emitter('audit-run', secrets, () => undefined, () => new Date(0));
  for (const line of lines) {
    for (const body of translator.translate(line)) emitter.emit(body);
  }
  return emitter.emitted;
}

/** True when `text` holds any substring of `secret` at least `min` characters long. */
function hasFragment(text: string, secret: string, min = 4): boolean {
  if (secret.length < min) return false;
  const grams = new Set<string>();
  for (let i = 0; i + min <= secret.length; i++) grams.add(secret.slice(i, i + min));
  for (let i = 0; i + min <= text.length; i++) if (grams.has(text.slice(i, i + min))) return true;
  return false;
}

/** A local bare repo as origin, a clone of it as the workdir, and a stub opencode and gh on PATH. */
async function stubWorld(lines: readonly string[]): Promise<{ root: string; workdir: string; env: Record<string, string> }> {
  const root = mkdtempSync(join(tmpdir(), 'cloud-agent-redaction-'));
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const origin = join(root, 'origin.git');
  const workdir = join(root, 'work');
  mkdirSync(home);
  mkdirSync(bin);
  writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = Agent\n\temail = agent@example.com\n[init]\n\tdefaultBranch = main\n');

  const opencode = `#!/usr/bin/env node
const lines = ${JSON.stringify(lines)};
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('opencode 0.0.0-stub');
  process.exit(0);
}
for (const line of lines) console.log(line);
`;
  const gh = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('gh version 0.0.0-stub');
  process.exit(0);
}
if (args[0] === 'pr' && args[1] === 'list') {
  console.log('[]');
  process.exit(0);
}
process.exit(1);
`;
  for (const [name, body] of [
    ['opencode', opencode],
    ['gh', gh],
  ] as const) {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  }

  const env = { PATH: `${bin}:${process.env.PATH ?? ''}`, HOME: home };
  const git = (cwd: string, ...args: string[]) => check('git', args, { env, cwd });
  await git(root, 'init', '--quiet', '--bare', origin);
  await git(root, 'clone', '--quiet', origin, join(root, 'seed'));
  await git(join(root, 'seed'), 'commit', '--quiet', '--allow-empty', '-m', 'base');
  await git(join(root, 'seed'), 'push', '--quiet', 'origin', 'HEAD:refs/heads/main');
  await git(root, 'clone', '--quiet', origin, workdir);
  return { root, workdir, env };
}

/** Runs the real `run()` with a stub opencode that prints `lines`, and returns the emitted events. */
async function runStub(lines: readonly string[]): Promise<RunEvent[]> {
  const world = await stubWorld(lines);
  try {
    const promptFile = join(world.root, 'prompt.md');
    writeFileSync(promptFile, 'stub harness redaction probe');
    const events: RunEvent[] = [];
    const code = await run(
      {
        harness: 'opencode',
        model: 'stub/model',
        effort: 'high',
        repo: 'acme/app',
        base: 'main',
        branch: 'cloud-agent/test',
        promptFile,
        workdir: world.workdir,
        runId: 'run-redaction',
        rawOut: null,
        installSkills: false,
      },
      {
        PATH: world.env.PATH,
        HOME: world.env.HOME,
        GH_TOKEN: STUB_GH_TOKEN,
        OPENCODE_API_KEY: SECRET,
        CLAUDE_PLUGINS_DIR: join(world.root, 'no-skills'),
      },
      (line) => events.push(JSON.parse(line) as RunEvent),
      () => undefined,
      new AbortController().signal,
    );
    assert.equal(code, 0, 'the stub harness run must succeed');
    return events;
  } finally {
    rmSync(world.root, { recursive: true, force: true });
  }
}

test('every recorded stream is a valid, gap-free v1 run that ends with one run.finished', () => {
  const files = readdirSync(streamsDir)
    .filter((f) => f.endsWith('.jsonl'))
    .sort();
  assert.ok(files.length > 0, 'test/streams must hold at least one recorded run');
  for (const file of files) {
    const text = readFileSync(join(streamsDir, file), 'utf8');
    assert.deepEqual(validateStream(text), [], file);

    const events = text
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as RunEvent);
    events.forEach((event, i) => {
      assert.equal(event.seq, i, `${file}: line ${String(i + 1)}`);
    });

    assert.equal(events[0]?.type, 'run.started', `${file}: first event`);
    assert.equal(events.at(-1)?.type, 'run.finished', `${file}: last event`);

    const finished = events.filter((event) => event.type === 'run.finished');
    assert.equal(finished.length, 1, `${file}: run.finished count`);
    const last = finished[0];
    if (last?.type !== 'run.finished') throw new Error(`${file}: no run.finished event`);

    assert.equal(last.exit_code, EXIT_CODES[last.status], `${file}: exit code for ${last.status}`);
    const blocking = events.flatMap((event) => (event.type === 'question' && event.blocking ? [event.question_id] : []));
    assert.deepEqual(last.open_questions, blocking, `${file}: open_questions must list blocking question ids`);
  }
});

test('every recorded harness fixture translates to schema-valid v1 events', () => {
  for (const harness of HARNESSES) {
    const files = readdirSync(join(fixturesDir, harness))
      .filter((f) => f.endsWith('.jsonl'))
      .sort();
    assert.ok(files.length > 0, `${harness}: fixtures missing`);
    for (const file of files) {
      const translator = harnesses[harness].createTranslator();
      const emitter = new Emitter('fixture', [], () => undefined, () => new Date(0));
      for (const line of readFileSync(join(fixturesDir, harness, file), 'utf8').split('\n')) {
        if (line.trim() === '') continue;
        for (const body of translator.translate(JSON.parse(line))) emitter.emit(body);
      }
      assert.ok(emitter.emitted.length > 0, `${harness}/${file}: translator emitted nothing`);
      for (const event of emitter.emitted) {
        assert.deepEqual(validate(event), [], `${harness}/${file}: invalid ${event.type}`);
      }
    }
  }
});

test('A1: a credential cut by the tool.result or tool.call clip is fully redacted through run()', async () => {
  const probe = clipInput('-'.repeat(MAX_INPUT + 100));
  assert.ok(
    typeof probe === 'string' && probe.startsWith('-'.repeat(MAX_INPUT)),
    `clipInput no longer cuts strings at ${String(MAX_INPUT)} characters`,
  );
  const lines: string[] = [];
  const probes: { callId: string; kind: 'tool.result' | 'tool.call'; secret: string; label: string }[] = [];
  for (const [name, secret] of [
    ['env', SECRET],
    ['github-format', GITHUB_SECRET],
  ] as const) {
    for (const retain of [secret.length - 1, 10]) {
      const tag = `${name}-${String(retain)}`;
      const resultId = `result-${tag}`;
      const output = `${'-'.repeat(MAX_TEXT - retain)}${secret}`;
      lines.push(
        JSON.stringify({
          sessionID: 'ses_probe',
          type: 'tool_use',
          part: { id: resultId, tool: 'shell', state: { status: 'completed', input: {}, output } },
        }),
      );
      probes.push({ callId: resultId, kind: 'tool.result', secret, label: `tool.result ${tag}` });

      const inputId = `input-${tag}`;
      const input = `${'-'.repeat(MAX_INPUT - retain)}${secret}`;
      lines.push(
        JSON.stringify({
          sessionID: 'ses_probe',
          type: 'tool_use',
          part: { id: inputId, tool: 'shell', state: { status: 'completed', input: { command: input }, output: '' } },
        }),
      );
      probes.push({ callId: inputId, kind: 'tool.call', secret, label: `tool.call ${tag}` });
    }
  }

  const events = await runStub(lines);
  for (const probe of probes) {
    const event = events.find((candidate) => candidate.type === probe.kind && candidate.call_id === probe.callId);
    assert.ok(event, `${probe.label}: no ${probe.kind} event for ${probe.callId}`);
    assert.ok(!hasFragment(JSON.stringify(event), probe.secret), `${probe.label}: a credential fragment survived clipping`);
  }
  for (const secret of [SECRET, GITHUB_SECRET]) {
    assert.ok(!hasFragment(JSON.stringify(events), secret), 'a credential fragment survived somewhere in the emitted events');
  }
});

test('A2: a credential across the 2,000-character log slice is fully redacted through run()', async () => {
  const lines: string[] = [];
  const probes: { marker: string; secret: string; label: string }[] = [];
  for (const [name, secret] of [
    ['env', SECRET],
    ['github-format', GITHUB_SECRET],
  ] as const) {
    for (const retain of [secret.length - 1, 10]) {
      const tag = `${name}-${String(retain)}`;
      const marker = `probe-${tag} `;
      const start = MAX_LOG - retain;
      lines.push(`${marker}${'-'.repeat(start - marker.length)}${secret}`);
      probes.push({ marker, secret, label: `log ${tag}` });
    }
  }

  const events = await runStub(lines);
  for (const probe of probes) {
    const event = events.find((candidate): candidate is RunEvent & { type: 'log' } =>
      candidate.type === 'log' && candidate.message.startsWith(probe.marker),
    );
    assert.ok(event, `${probe.label}: no log event starting with ${probe.marker}`);
    assert.ok(!hasFragment(event.message, probe.secret), `${probe.label}: a credential fragment survived the log slice`);
  }
});

test('assistant.message text is not clipped, so a long message still redacts the credential', () => {
  const secrets = collectSecrets({ OPENCODE_API_KEY: SECRET });
  const text = `${'x'.repeat(MAX_TEXT + 20)}${SECRET}`;
  const events = translate('opencode', [{ sessionID: 'ses-audit', type: 'text', part: { text } }], secrets);
  const message = events.find((event) => event.type === 'assistant.message');
  if (message?.type !== 'assistant.message') throw new Error('opencode translator did not emit assistant.message');
  assert.ok(message.text.length > MAX_TEXT, 'assistant.message text is kept whole');
  assert.ok(message.text.includes(REDACTED), 'the credential is replaced');
  assert.ok(!hasFragment(message.text, SECRET), 'no part of the credential survives');
});

test('the redaction table covers regex metacharacters, quotes, backslashes, newlines and unicode', () => {
  const cases: readonly (readonly [name: string, secret: string])[] = [
    ['regex metacharacters', 'a.*b+[c]($)^|?{2}'],
    ['quotes', 'he said "hi" and \'bye\''],
    ['backslashes', 'C:\\Users\\audit\\token.txt'],
    ['newlines and tabs', 'line one\nline two\tend'],
    ['unicode', 'pässwörd-日本語-🔑-secret'],
  ];
  for (const [name, secret] of cases) {
    const secrets = collectSecrets({ GH_TOKEN: secret });
    assert.deepEqual(secrets, [secret], `${name}: collectSecrets must keep the value`);
    const emitter = new Emitter('audit-run', secrets, () => undefined, () => new Date(0));
    emitter.emit({ type: 'log', level: 'info', source: 'runner', message: `before ${secret} after` });
    const json = JSON.stringify(emitter.emitted);
    // JSON.stringify escapes quotes, backslashes and newlines, so search for the escaped form.
    const needle = JSON.stringify(secret).slice(1, -1);
    assert.ok(!json.includes(needle), `${name}: credential survived in emitted JSON`);
    assert.ok(json.includes(REDACTED), `${name}: emitted JSON has no redaction marker`);
  }
});

test('a secret that is a substring of another secret is fully redacted', () => {
  const longer = 'Qz7Kp2Mv4Rt8Ws6Yb3Nc5Hd9';
  const shorter = longer.slice(4, 20);
  assert.ok(shorter.length >= 8 && longer.includes(shorter));
  const secrets = collectSecrets({ GH_TOKEN: longer, GITHUB_TOKEN: shorter });
  assert.deepEqual(secrets, [longer, shorter], 'longer secrets are tried first');
  const emitter = new Emitter('audit-run', secrets, () => undefined, () => new Date(0));
  emitter.emit({ type: 'log', level: 'info', source: 'runner', message: `a ${longer} b ${shorter} c` });
  const json = JSON.stringify(emitter.emitted);
  assert.ok(!json.includes(longer), 'the longer secret survived');
  assert.ok(!json.includes(shorter), 'the shorter secret survived');
});

test('A3: a credential used as an object key is redacted from emitted JSON', () => {
  const key = 'Zq7Kp2Mv4Rt8Ws6Yb3Nc5Hd9Jf1';
  const emitter = new Emitter('audit-run', [key], () => undefined, () => new Date(0));
  emitter.emit({
    type: 'tool.call',
    call_id: 'call-1',
    name: 'mcp__cloud_agent__write_state',
    kind: 'mcp',
    input: { state: { [key]: 'value' } },
    parent_call_id: null,
  });
  const json = JSON.stringify(emitter.emitted);
  assert.ok(!json.includes(key), 'EVENTS.md says every occurrence is replaced, object keys included');
  const redacted = redactDeep({ [key]: 'value' }, [key]);
  assert.ok(!JSON.stringify(redacted).includes(key), 'redactDeep left the key untouched');
  assert.ok(JSON.stringify(redacted).includes(REDACTED), 'the key is replaced by the marker');
});

test('a credential value shorter than eight characters is not redacted, while one of eight is', () => {
  const short = 'ab12cd7';
  const long = 'zw98yx65';
  assert.equal(short.length, 7);
  assert.equal(long.length, 8);
  const secrets = collectSecrets({ GH_TOKEN: short, GITHUB_TOKEN: long });
  assert.deepEqual(secrets, [long], 'only values of eight or more characters are collected');
  const emitter = new Emitter('audit-run', secrets, () => undefined, () => new Date(0));
  emitter.emit({ type: 'log', level: 'info', source: 'runner', message: `short=${short} long=${long}` });
  const json = JSON.stringify(emitter.emitted);
  assert.ok(json.includes(short), 'a value shorter than eight characters is not redacted');
  assert.ok(!json.includes(long), 'a value of eight characters is redacted');
});

test('credential strings in the CODEX_AUTH_JSON file are redacted', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-agent-audit-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const token = 'codex-oauth-Zq7Kp2Mv4Rt8Ws';
  const file = join(dir, 'auth.json');
  writeFileSync(file, JSON.stringify({ tokens: { access_token: token, nested: [token] }, account: token }));
  const secrets = collectSecrets({ CODEX_AUTH_JSON: file });
  assert.ok(secrets.includes(token), 'the auth file values are collected');
  const emitter = new Emitter('audit-run', secrets, () => undefined, () => new Date(0));
  emitter.emit({ type: 'log', level: 'info', source: 'runner', message: `auth ${token}` });
  assert.ok(!JSON.stringify(emitter.emitted).includes(token), 'an auth-file credential survived in the event');
});

test('a made-up GitHub token format is redacted even when no variable holds it', () => {
  const token = 'ghp_A1b2C3d4E5f6G7h8I9j0K1l2';
  const text = `token ${token} here`;
  assert.ok(!redactString(text, []).includes(token), 'a ghp_ token is replaced');
});

test('a made-up GitHub token glued to a preceding word character is redacted', () => {
  for (const glued of [`token=x${GITHUB_SECRET}`, `prefix${GITHUB_SECRET}`, `_${GITHUB_SECRET}`]) {
    const out = redactString(glued, []);
    assert.ok(!out.includes(GITHUB_SECRET.slice(4)), out);
    assert.ok(out.endsWith(REDACTED), out);
  }
});

test('the two schema copies are semantically identical', () => {
  const runnerSchema: unknown = JSON.parse(readFileSync(new URL('../schema/events.v1.schema.json', import.meta.url), 'utf8'));
  const pluginSchema: unknown = JSON.parse(
    readFileSync(new URL('../../plugins/cloud-agents-backend/src/schema/events.v1.schema.json', import.meta.url), 'utf8'),
  );
  assert.deepEqual(runnerSchema, pluginSchema);
});
