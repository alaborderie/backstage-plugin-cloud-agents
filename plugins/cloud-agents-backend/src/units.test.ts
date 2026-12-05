import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ConfigReader } from '@backstage/config';
import { loadYaml, type V1Role } from '@kubernetes/client-node';
import { DEFAULT_TIERS } from '@alaborderie/plugin-cloud-agents-common';
import { readCloudAgentsConfig } from './config';
import { CredentialCipher } from './crypto';
import { buildJob, buildSecret, jobNameFor, type RunLaunch } from './jobSpec';
import { hubRunPrompt, hubSections } from './prompt';
import { parseRunnerLine } from './runnerEvents';
import {
  hubRunTokenKey,
  signHubRunToken,
  verifyHubRunToken,
} from './runTokens';
import schema from './schema/events.v1.schema.json';
import { outcomeOfExitCode } from './agents';

const key = Buffer.alloc(32, 1);

describe('CredentialCipher', () => {
  const cipher = new CredentialCipher(key);

  it('round-trips a value and never stores it in clear', () => {
    const sealed = cipher.seal('top-secret-value', 'user:default/a\nclaude');
    expect(sealed).not.toContain('top-secret-value');
    expect(cipher.open(sealed, 'user:default/a\nclaude')).toBe(
      'top-secret-value',
    );
  });

  it('refuses a ciphertext moved to another user or credential, or tampered with', () => {
    const sealed = cipher.seal('v', 'user:default/a\nclaude');
    expect(() => cipher.open(sealed, 'user:default/b\nclaude')).toThrow();
    expect(() => cipher.open(sealed, 'user:default/a\ncodex')).toThrow();
    const parts = sealed.split(':');
    parts[3] = Buffer.from('w').toString('base64');
    expect(() =>
      cipher.open(parts.join(':'), 'user:default/a\nclaude'),
    ).toThrow();
    expect(() =>
      new CredentialCipher(Buffer.alloc(32, 2)).open(
        sealed,
        'user:default/a\nclaude',
      ),
    ).toThrow();
  });
});

describe('the bundled event schema', () => {
  it('is the runner schema unchanged', () => {
    const runner = readFileSync(
      resolve(__dirname, '../../../runner/schema/events.v1.schema.json'),
      'utf8',
    );
    expect(schema).toEqual(JSON.parse(runner));
  });

  it('accepts every recorded stream line and rejects unknown fields', () => {
    const dir = resolve(__dirname, '../../../runner/test/streams');
    for (const name of [
      'claude',
      'codex',
      'opencode',
      'opencode-needs-input',
      'opencode-cancelled',
    ]) {
      for (const line of readFileSync(resolve(dir, `${name}.jsonl`), 'utf8')
        .split('\n')
        .filter(Boolean)) {
        expect(parseRunnerLine(line)).toMatchObject({ ok: true, raw: line });
      }
    }
    const extra = JSON.stringify({
      v: 1,
      seq: 0,
      ts: '2026-11-04T00:00:00Z',
      run_id: 'r',
      type: 'log',
      level: 'info',
      source: 'runner',
      message: 'm',
      extra: 1,
    });
    expect(parseRunnerLine(extra).ok).toBe(false);
    expect(parseRunnerLine('not json')).toEqual({
      ok: false,
      error: 'not JSON',
    });
  });
});

describe('readCloudAgentsConfig', () => {
  const base = {
    app: { baseUrl: 'https://bs.example/' },
    backend: { baseUrl: 'https://bs.example' },
  };

  it('reads the deployment env when app-config leaves keys out', () => {
    const cfg = readCloudAgentsConfig(new ConfigReader(base), {
      CLOUD_AGENTS_NAMESPACE: 'agents',
      CLOUD_AGENTS_RUNNER_IMAGE: 'img:1',
      CLOUD_AGENTS_ENCRYPTION_KEY: key.toString('base64'),
      AUTH_GITHUB_CLIENT_ID: 'id',
      AUTH_GITHUB_CLIENT_SECRET: 'secret',
      CLOUD_AGENTS_RUNNER_BACKEND_URL:
        'http://backstage.default.svc.cluster.local/',
    });
    expect(cfg).toMatchObject({
      namespace: 'agents',
      runnerImage: 'img:1',
      githubApp: { clientId: 'id' },
    });
    expect(cfg.job.resources).toEqual({
      requests: { cpu: '500m', memory: '512Mi' },
      limits: { cpu: '1', memory: '2Gi' },
    });
    expect([...cfg.tiers.values()]).toEqual(DEFAULT_TIERS);
    expect(cfg.settingsPageUrl).toBe(
      'https://bs.example/cloud-agents/settings',
    );
    expect(cfg.githubCallbackUrl).toBe(
      'https://bs.example/api/cloud-agents/me/github/callback',
    );
    expect(cfg.runnerGithubTokenUrl).toBe(
      'http://backstage.default.svc.cluster.local/api/cloud-agents/runner/github-token',
    );
  });

  it('keeps resource overrides and replaces each configured map', () => {
    const cfg = readCloudAgentsConfig(
      new ConfigReader({
        ...base,
        cloudAgents: {
          runnerImage: 'img',
          encryptionKey: key.toString('base64'),
          job: {
            resources: {
              requests: { cpu: '250m', memory: '256Mi' },
              limits: { memory: '1Gi' },
            },
          },
        },
      }),
      {},
    );
    expect(cfg.job.resources).toEqual({
      requests: { cpu: '250m', memory: '256Mi' },
      limits: { memory: '1Gi' },
    });
    expect(cfg.runnerGithubTokenUrl).toBeUndefined();
  });

  it('takes tiers from app-config and rejects a bad key or harness', () => {
    const env = {
      CLOUD_AGENTS_RUNNER_IMAGE: 'img',
      CLOUD_AGENTS_ENCRYPTION_KEY: key.toString('base64'),
    };
    const cfg = readCloudAgentsConfig(
      new ConfigReader({
        ...base,
        cloudAgents: { tiers: { fast: { harness: 'claude', model: 'm' } } },
      }),
      env,
    );
    expect([...cfg.tiers.values()]).toEqual([
      { name: 'fast', harness: 'claude', model: 'm', effort: 'high' },
    ]);
    expect(() =>
      readCloudAgentsConfig(
        new ConfigReader({
          ...base,
          cloudAgents: { tiers: { x: { harness: 'vim', model: 'm' } } },
        }),
        env,
      ),
    ).toThrow(/harness/);
    expect(() =>
      readCloudAgentsConfig(new ConfigReader(base), {
        ...env,
        CLOUD_AGENTS_ENCRYPTION_KEY: 'c2hvcnQ=',
      }),
    ).toThrow(/32 bytes/);
    expect(() =>
      readCloudAgentsConfig(new ConfigReader(base), {
        CLOUD_AGENTS_ENCRYPTION_KEY: key.toString('base64'),
      }),
    ).toThrow(/runnerImage/);
  });
});

describe('job spec', () => {
  const spec = {
    namespace: 'ns',
    runnerImage: 'img',
    job: {
      activeDeadlineSeconds: 60,
      ttlSecondsAfterFinished: 30,
      serviceAccountName: undefined,
      imagePullSecrets: [],
      nodeSelector: undefined,
      resources: { requests: {}, limits: {} },
    },
    runnerGithubTokenUrl: 'http://bs.svc/api/cloud-agents/runner/github-token',
    runnerApiUrl: 'http://bs.svc/api/cloud-agents',
  };
  const launch: RunLaunch = {
    agentId: 'ag_0123456789ab',
    kind: 'task',
    runId: 'run-1',
    jobName: jobNameFor('ag_0123456789ab', 2),
    harness: 'codex',
    model: 'gpt-6.1-sol',
    effort: 'high',
    repo: 'a/b',
    base: 'main',
    branch: 'cloud-agent/x',
    prompt: 'brief',
    credentials: { env: { GH_TOKEN: 'gh' }, codexAuthJson: '{"tokens":{}}' },
  };

  it('mounts a ChatGPT auth.json as a file and passes only Secret refs as env', () => {
    expect(launch.jobName).toBe('cloud-agent-0123456789ab-2');
    const job = buildJob(spec, launch);
    const container = job.spec!.template.spec!.containers[0]!;
    expect(job.spec!.suspend).toBe(true);
    expect(container.env).toEqual([
      { name: 'CLOUD_AGENT_RUN_ID', value: 'run-1' },
      {
        name: 'CLOUD_AGENT_GH_TOKEN_URL',
        value: 'http://bs.svc/api/cloud-agents/runner/github-token',
      },
      {
        name: 'GH_TOKEN',
        valueFrom: { secretKeyRef: { name: launch.jobName, key: 'GH_TOKEN' } },
      },
      {
        name: 'CODEX_AUTH_JSON',
        value: '/var/run/cloud-agent/codex/auth.json',
      },
    ]);
    expect(JSON.stringify(job)).not.toContain('tokens');
    const secret = buildSecret(spec, launch, {
      name: launch.jobName,
      uid: 'u',
    });
    expect(Object.keys(secret.stringData!).sort()).toEqual([
      'GH_TOKEN',
      'codex-auth.json',
      'prompt.md',
    ]);
  });

  it('tells only a hub run where the hub tools are', () => {
    const env = (kind: 'task' | 'hub') =>
      buildJob(spec, { ...launch, kind }).spec!.template.spec!.containers[0]!
        .env!;
    expect(env('task').map(e => e.name)).not.toContain('CLOUD_AGENT_KIND');
    expect(env('hub')).toEqual(
      expect.arrayContaining([
        { name: 'CLOUD_AGENT_KIND', value: 'hub' },
        {
          name: 'CLOUD_AGENT_API_URL',
          value: 'http://bs.svc/api/cloud-agents',
        },
      ]),
    );
  });
});

describe('outcomeOfExitCode', () => {
  it('maps the runner exit codes', () => {
    expect(
      [0, 1, 3, 130, 137].map(c => outcomeOfExitCode(c, false).status),
    ).toEqual(['succeeded', 'failed', 'needs_input', 'stopped', 'failed']);
    expect(outcomeOfExitCode(1, true).status).toBe('stopped');
  });
});

describe('documented Kubernetes permissions', () => {
  it('grants exactly the operations used by the Kubernetes adapter', () => {
    const readme = readFileSync(
      resolve(__dirname, '../../../README.md'),
      'utf8',
    );
    const requirements = readme.split('## Kubernetes requirements')[1]!;
    const manifest = requirements.split('```yaml\n')[1]!.split('```')[0]!;
    const role = loadYaml<V1Role>(manifest.split('\n---\n')[0]!);
    const documented = role.rules!.flatMap(rule =>
      rule.apiGroups!.flatMap(group =>
        rule.resources!.flatMap(resource =>
          rule.verbs.map(verb => `${group}/${resource}/${verb}`),
        ),
      ),
    );
    const source = readFileSync(resolve(__dirname, 'kube.ts'), 'utf8');
    const permissions: Record<string, string> = {
      createNamespacedJob: 'batch/jobs/create',
      readNamespacedJob: 'batch/jobs/get',
      patchNamespacedJob: 'batch/jobs/patch',
      deleteNamespacedJob: 'batch/jobs/delete',
      createNamespacedSecret: '/secrets/create',
      listNamespacedPod: '/pods/list',
      listNamespacedEvent: '/events/list',
      log: '/pods/log/get',
    };
    const calls = [
      ...source.matchAll(/this\.(?:batch|core|log)\.(\w+)\(/g),
    ].map(match => match[1]!);
    for (const call of calls) expect(permissions).toHaveProperty(call);
    expect(documented.sort()).toEqual(
      [...new Set(calls.map(call => permissions[call]))].sort(),
    );
  });
});

describe('hub run tokens', () => {
  const tokenKey = hubRunTokenKey(Buffer.alloc(32, 7));
  const inAnHour = new Date(Date.now() + 3_600_000);

  it('names the run of a valid token and refuses tampered, foreign, and expired ones', () => {
    const token = signHubRunToken(tokenKey, 'run-1', inAnHour);
    expect(verifyHubRunToken(tokenKey, token)).toBe('run-1');
    const [prefix, , expiry, sig] = token.split('.');
    expect(
      verifyHubRunToken(tokenKey, [prefix, 'run-2', expiry, sig].join('.')),
    ).toBe(undefined);
    expect(
      verifyHubRunToken(hubRunTokenKey(Buffer.alloc(32, 8)), token),
    ).toBeUndefined();
    expect(
      verifyHubRunToken(
        key,
        signHubRunToken(tokenKey, 'run-1', new Date(Date.now() - 1000)),
      ),
    ).toBeUndefined();
    expect(verifyHubRunToken(tokenKey, 'random-task-token')).toBeUndefined();
  });
});

describe('hub run prompt', () => {
  it('lists the objective and only the news of this run', () => {
    const news = hubSections({
      wakes: [
        {
          childId: 'ag_x',
          title: 'Add a',
          status: 'succeeded',
          branch: 'cloud-agent/x',
          prUrl: 'https://github.com/o/r/pull/1',
          questions: [],
        },
        {
          childId: 'ag_y',
          title: 'Add b',
          status: 'needs_input',
          branch: 'cloud-agent/y',
          prUrl: null,
          questions: [
            {
              questionId: 'ask-1',
              question: 'Which name?',
              options: ['a', 'b'],
            },
          ],
        },
      ],
      messages: [],
      answers: [{ questionId: 'ask-1', question: 'Go on?', answer: 'yes' }],
    });
    expect(hubRunPrompt('Ship a and b', news)).toBe(
      [
        'Use the backstage-agents skill.',
        '',
        'Objective:',
        'Ship a and b',
        '',
        'Wake events:',
        '- child ag_x "Add a" is succeeded (branch cloud-agent/x, PR https://github.com/o/r/pull/1)',
        '- child ag_y "Add b" is needs_input: question ask-1 "Which name?" options [a, b]',
        '',
        'Answers from the user:',
        '- ask-1 "Go on?": yes',
      ].join('\n'),
    );
    expect(hubRunPrompt('Ship a and b', null)).toBe(
      'Use the backstage-agents skill.\n\nObjective:\nShip a and b',
    );
  });
});
