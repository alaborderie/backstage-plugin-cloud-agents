import {
  mockCredentials,
  TestDatabases,
  type TestBackend,
} from '@backstage/backend-test-utils';
import type { Knex } from 'knex';
import type {
  Agent,
  Digest,
  DigestPullRequest,
} from '@alaborderie/plugin-cloud-agents-common';
import { FakeKube } from './__testUtils__/fakeKube';
import {
  CapturedLogs,
  startFakeGithub,
  startPluginBackend,
  waitFor,
} from './__testUtils__/harness';
import { buildDigest } from './digest';

const SINCE = new Date('2026-12-07T00:00:00.000Z');
const NOW = new Date('2026-12-07T08:00:00.000Z');

let counter = 0;

/** One agent with just what a digest reads, overridable field by field. */
function agent(overrides: Partial<Agent> = {}): Agent {
  counter += 1;
  const id = overrides.id ?? `ag_${String(counter).padStart(12, '0')}`;
  return {
    id,
    kind: 'task',
    title: `Agent ${counter}`,
    repo: 'acme/app',
    base: 'main',
    branch: `cloud-agent/${id.slice(3)}`,
    harness: 'opencode',
    model: 'opencode-go/deepseek-v4.1-flash',
    effort: 'high',
    status: 'succeeded',
    createdAt: '2026-12-07T00:00:00.000Z',
    updatedAt: '2026-12-07T01:00:00.000Z',
    runs: [],
    openQuestions: [],
    prUrl: null,
    parent: null,
    parentId: null,
    children: [],
    activity: null,
    ...overrides,
  };
}

function at(hour: number): string {
  return `2026-12-07T${String(hour).padStart(2, '0')}:00:00.000Z`;
}

describe('buildDigest', () => {
  it('groups agents by status, newest first, and counts every group', () => {
    const digest = buildDigest(
      [
        agent({ id: 'queued', status: 'queued', updatedAt: at(3) }),
        agent({ id: 'running', status: 'running', updatedAt: at(5) }),
        agent({ id: 'waiting', status: 'waiting', updatedAt: at(4) }),
        agent({ id: 'ask', status: 'needs_input', updatedAt: at(2) }),
        agent({ id: 'ok', status: 'succeeded', updatedAt: at(1) }),
        agent({ id: 'bad', status: 'failed', updatedAt: at(6) }),
        agent({ id: 'stop', status: 'stopped', updatedAt: at(7) }),
      ],
      new Map(),
      SINCE,
      NOW,
    );

    expect(digest.running.map(a => a.id)).toEqual([
      'running',
      'waiting',
      'queued',
    ]);
    expect(digest.needsInput.map(a => a.id)).toEqual(['ask']);
    expect(digest.succeeded.map(a => a.id)).toEqual(['ok']);
    expect(digest.failed.map(a => a.id)).toEqual(['bad']);
    expect(digest.stopped.map(a => a.id)).toEqual(['stop']);
    expect(digest.counts).toEqual({
      needsInput: 1,
      failed: 1,
      succeeded: 1,
      running: 3,
      stopped: 1,
      pullRequests: 0,
      failingChecks: 0,
    });
    expect(digest.since).toBe(SINCE.toISOString());
    expect(digest.generatedAt).toBe(NOW.toISOString());
  });

  it('keeps a needs_input agent older than since and drops older others', () => {
    const digest = buildDigest(
      [
        agent({
          id: 'old-ok',
          status: 'succeeded',
          updatedAt: '2026-12-06T00:00:00.000Z',
        }),
        agent({
          id: 'old-ask',
          status: 'needs_input',
          updatedAt: '2026-12-06T00:00:00.000Z',
        }),
        agent({ id: 'fresh', status: 'failed', updatedAt: at(7) }),
      ],
      new Map(),
      SINCE,
      NOW,
    );

    expect(digest.succeeded).toEqual([]);
    expect(digest.needsInput.map(a => a.id)).toEqual(['old-ask']);
    expect(digest.failed.map(a => a.id)).toEqual(['fresh']);
    expect(digest.counts).toMatchObject({
      needsInput: 1,
      failed: 1,
      succeeded: 0,
    });
  });

  it('attaches each PR read, counts them, and reads missing ones as unknown', () => {
    const failing = 'https://github.com/acme/app/pull/1';
    const merged = 'https://github.com/acme/app/pull/2';
    const unread = 'https://github.com/acme/app/pull/3';
    const prs = new Map<string, DigestPullRequest>([
      [failing, { url: failing, state: 'open', checks: 'failing' }],
      [merged, { url: merged, state: 'merged', checks: 'passing' }],
    ]);
    const digest = buildDigest(
      [
        agent({ id: 'ok', status: 'succeeded', prUrl: failing }),
        agent({ id: 'bad', status: 'failed', prUrl: merged }),
        agent({ id: 'running', status: 'running', prUrl: unread }),
        agent({ id: 'stop', status: 'stopped' }),
      ],
      prs,
      SINCE,
      NOW,
    );

    expect(digest.succeeded[0]).toMatchObject({
      prUrl: failing,
      pr: { url: failing, state: 'open', checks: 'failing' },
    });
    expect(digest.failed[0]).toMatchObject({
      pr: { url: merged, state: 'merged', checks: 'passing' },
    });
    expect(digest.running[0]).toMatchObject({
      pr: { url: unread, state: 'unknown', checks: 'unknown' },
    });
    expect(digest.stopped[0]).toMatchObject({ pr: null });
    expect(digest.counts).toMatchObject({ pullRequests: 3, failingChecks: 1 });
  });

  it('reports open questions whether the agent carries them or their count', () => {
    const question = {
      questionId: 'ask-1',
      runId: 'run-1',
      question: 'Which name?',
      options: [],
    };
    const digest = buildDigest(
      [
        agent({ id: 'two', openQuestions: [question, question] }),
        agent({
          id: 'four',
          openQuestions: 4 as unknown as Agent['openQuestions'],
        }),
      ],
      new Map(),
      SINCE,
      NOW,
    );

    expect(
      digest.succeeded.map(entry => [entry.id, entry.openQuestions]),
    ).toEqual([
      ['two', 2],
      ['four', 4],
    ]);
  });
});

const ALICE = mockCredentials.user.header('user:default/alice');
const OPENCODE_KEY = 'sk-opencode-SECRET-0123456789';
const GITHUB_TOKEN = 'ghu_SECRET_github_token_42';
const REPO = 'alaborderie/cloud-agent-runner-sandbox';
const PR = 'https://github.com/alaborderie/cloud-agent-runner-sandbox/pull/3';
const SHA = 'c14098dde4b3cf5e45c8a83e00bc449e4c8e9edd';

const databases = TestDatabases.create({ ids: ['SQLITE_3', 'POSTGRES_16'] });

describe.each(databases.eachSupportedId())('digest on %s', databaseId => {
  let knex: Knex;
  let kube: FakeKube;
  let kubeUrl: string;
  let github: Awaited<ReturnType<typeof startFakeGithub>>;
  let logs: CapturedLogs;
  let backend: TestBackend;
  let baseUrl: string;

  async function api(
    method: string,
    path: string,
    body?: unknown,
    auth = ALICE,
  ): Promise<{ status: number; body: any }> {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        Authorization: auth,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }

  async function agentWhen(
    id: string,
    predicate: (a: Agent) => boolean,
  ): Promise<Agent> {
    return waitFor(async () => {
      const { body } = await api('GET', `/agents/${id}`);
      return predicate(body) ? (body as Agent) : undefined;
    });
  }

  /** Stores the harness and GitHub credentials a run needs. */
  async function setCredentials() {
    github.logins.set(GITHUB_TOKEN, 'alice-gh');
    expect(
      (await api('PUT', '/me/credentials/opencode', { value: OPENCODE_KEY }))
        .status,
    ).toBe(200);
    expect(
      (await api('PUT', '/me/credentials/github', { value: GITHUB_TOKEN }))
        .status,
    ).toBe(200);
  }

  beforeAll(async () => {
    knex = await databases.init(databaseId);
    github = await startFakeGithub();
  });

  beforeEach(async () => {
    github.reset();
    kube = new FakeKube();
    kubeUrl = await kube.start();
    logs = new CapturedLogs();
    ({ backend, baseUrl } = await startPluginBackend({
      knex,
      kube,
      kubeUrl,
      githubUrl: github.url,
      logs,
    }));
  });

  afterEach(async () => {
    await backend.stop();
    await kube.stop();
  });

  afterAll(async () => {
    await github.close();
  });

  it('serves the overnight digest with the CI of the PR an agent opened', async () => {
    github.pulls.set(`${REPO}#3`, {
      state: 'open',
      merged: false,
      headSha: SHA,
    });
    github.checkRuns.set(SHA, [
      { status: 'completed', conclusion: 'success' },
      { status: 'completed', conclusion: 'failure' },
    ]);
    await setCredentials();
    const created = await api('POST', '/agents', {
      repo: REPO,
      prompt: 'Write hello.txt\nand open a PR',
      tier: 'flash',
    });
    expect(created.status).toBe(201);
    const { id } = created.body as Agent;
    const done = await agentWhen(id, a => a.status === 'succeeded');
    expect(done.prUrl).toBe(PR);

    const { status, body } = await api('GET', '/digest');
    expect(status).toBe(200);
    const digest = body as Digest;
    expect(
      Math.abs(
        Date.parse(digest.generatedAt) -
          Date.parse(digest.since) -
          16 * 60 * 60 * 1000,
      ),
    ).toBeLessThan(5_000);
    expect(digest.counts).toMatchObject({
      needsInput: 0,
      failed: 0,
      succeeded: 1,
      running: 0,
      stopped: 0,
      pullRequests: 1,
      failingChecks: 1,
    });
    expect(digest.succeeded).toEqual([
      expect.objectContaining({
        id,
        title: 'Write hello.txt',
        status: 'succeeded',
        prUrl: PR,
        pr: { url: PR, state: 'open', checks: 'failing' },
        openQuestions: 0,
      }),
    ]);

    // A since after the run drops it, while the route still accepts the date.
    await waitFor(async () => Date.now() > Date.parse(done.updatedAt) + 5);
    const after = new Date(Date.parse(done.updatedAt) + 1);
    const empty = await api(
      'GET',
      `/digest?since=${encodeURIComponent(after.toISOString())}`,
    );
    expect(empty.status).toBe(200);
    expect((empty.body as Digest).counts).toMatchObject({
      succeeded: 0,
      pullRequests: 0,
      failingChecks: 0,
    });
    expect((empty.body as Digest).succeeded).toEqual([]);

    expect((await api('GET', '/digest?since=nope')).status).toBe(400);
    expect(
      (
        await api(
          'GET',
          `/digest?since=${encodeURIComponent(
            new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
          )}`,
        )
      ).status,
    ).toBe(400);

    const invoked = await api(
      'POST',
      '/.backstage/actions/v1/actions/cloud-agents:get-digest/invoke',
      { since: digest.since },
    );
    expect(invoked.status).toBe(200);
    expect(invoked.body.output).toEqual({
      ...digest,
      generatedAt: expect.any(String),
    });

    // Without a stored GitHub token the PR is not read at all.
    expect((await api('DELETE', '/me/credentials/github')).status).toBe(200);
    const unread = (await api('GET', '/digest')).body as Digest;
    expect(unread.succeeded[0]).toMatchObject({
      pr: { url: PR, state: 'unknown', checks: 'unknown' },
    });
    expect(unread.counts).toMatchObject({
      pullRequests: 1,
      failingChecks: 0,
    });
  });
});
