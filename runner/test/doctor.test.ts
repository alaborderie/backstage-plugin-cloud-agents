import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULT_SKILLS, doctor } from '../src/doctor.ts';
import { rec } from '../src/json.ts';

const SKILLS = ['backstage-agents', 'poteto-mode', 'full-send'];

const VERSION = `if (process.argv.includes('--version')) { console.log('fake 1.0.0'); process.exit(0); }\n`;

const SCRIPTS: Record<string, string> = {
  claude: `#!/usr/bin/env node\n${VERSION}console.log(JSON.stringify({ type: 'system', subtype: 'init', skills: ${JSON.stringify(SKILLS)}, plugins: [] }));\n`,
  codex: `#!/usr/bin/env node\n${VERSION}for (const s of ${JSON.stringify(SKILLS)}) console.log(\`(file: /x/\${s}/SKILL.md)\`);\n`,
  opencode: `#!/usr/bin/env node\n${VERSION}const cfg = JSON.parse(require('node:fs').readFileSync(process.env.OPENCODE_CONFIG, 'utf8'));\nconst baseURL = cfg.provider.doctor.options.baseURL;\nconst names = ${JSON.stringify(SKILLS)}.map((s) => \`<name>\${s}</name>\`).join('');\nfetch(\`\${baseURL}/chat/completions\`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: names }] }) }).then((r) => r.text()).then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });\n`,
};

function fakeHarnesses(root: string): string {
  const bin = join(root, 'bin');
  mkdirSync(bin);
  for (const [name, script] of Object.entries(SCRIPTS)) {
    const path = join(bin, name);
    writeFileSync(path, script);
    chmodSync(path, 0o755);
  }
  return bin;
}

test('the default skill set is the current plugins', () => {
  assert.deepEqual(DEFAULT_SKILLS, SKILLS);
  assert.ok(!DEFAULT_SKILLS.includes('t3-hub'));
});

test('doctor finds every default skill on every harness', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cloud-agent-doctor-test-'));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const bin = fakeHarnesses(root);
  const env = { ...process.env, HOME: join(root, 'home'), PATH: `${bin}:${process.env.PATH ?? ''}` };
  const { report, ok } = await doctor(DEFAULT_SKILLS, false, env, () => undefined);
  const harnesses = rec(rec(report).harnesses);
  for (const name of ['claude', 'codex', 'opencode']) {
    const harness = rec(harnesses[name]);
    assert.deepEqual(harness.skills, { 'backstage-agents': true, 'poteto-mode': true, 'full-send': true }, name);
    assert.equal(harness.ok, true, name);
  }
  assert.equal(ok, true);
});
