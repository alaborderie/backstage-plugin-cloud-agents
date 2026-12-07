/**
 * API contract regression tests: each test pins one claim of docs/API.md
 * against the running plugin. A failure here is a suspected bug in the code,
 * not in this file, unless noted otherwise.
 */
import {
  mockCredentials,
  TestDatabases,
  type TestBackend,
} from '@backstage/backend-test-utils';
import type { Knex } from 'knex';
import type { Agent } from '@alaborderie/plugin-cloud-agents-common';
import { FakeKube, recordedStream } from './__testUtils__/fakeKube';
import {
  CapturedLogs,
  startFakeGithub,
  startPluginBackend,
  waitFor,
} from './__testUtils__/harness';

jest.setTimeout(60_000);

const ALICE = mockCredentials.user.header('user:default/alice');
const BOB = mockCredentials.user.header('user:default/bob');
const OPENCODE_KEY = 'sk-opencode-SECRET-0123456789';
const GITHUB_TOKEN = 'ghu_SECRET_github_token_42';

/** The needs-input stream with a second blocking question (as plugin.test.ts). */
function twoQuestionStream(): string[] {
  return recordedStream('opencode-needs-input')
    .flatMap(line => {
      const event = JSON.parse(line);
      if (event.type === 'question' && event.question_id === 'ask-1') {
        return [
          line,
          JSON.stringify({
            ...event,
            question_id: 'ask-2',
            question: 'Which file name?',
          }),
        ];
      }
      if (event.type === 'run.finished') {
        return [
          JSON.stringify({ ...event, open_questions: ['ask-1', 'ask-2'] }),
        ];
      }
      return [line];
    })
    .map((line, seq) => JSON.stringify({ ...JSON.parse(line), seq }));
}

const databases = TestDatabases.create({ ids: ['SQLITE_3'] });

describe.each(databases.eachSupportedId())(
  'cloud-agents API contract on %s',
  databaseId => {
    let knex: Knex;
    let kube: FakeKube;
    let kubeUrl: string;
    let github: Awaited<ReturnType<typeof startFakeGithub>>;
    let logs: CapturedLogs;
    let backend: TestBackend;
    let baseUrl: string;

    async function start() {
      ({ backend, baseUrl } = await startPluginBackend({
        knex,
        kube,
        kubeUrl,
        githubUrl: github.url,
        logs,
        podStartTimeoutMs: 120_000,
      }));
    }

    /** `auth === undefined` sends no Authorization header at all. */
    async function api(
      method: string,
      path: string,
      body?: unknown,
      auth: string | undefined = ALICE,
    ): Promise<{ status: number; body: any }> {
      const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers: {
          ...(auth === undefined ? {} : { Authorization: auth }),
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      return { status: response.status, body: text ? JSON.parse(text) : null };
    }

    /** Posts a body that is not valid JSON, to check the parse error status. */
    async function postRaw(path: string, raw: string) {
      const response = await fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: {
          Authorization: ALICE,
          'Content-Type': 'application/json',
        },
        body: raw,
      });
      const text = await response.text();
      return { status: response.status, body: text ? JSON.parse(text) : null };
    }

    async function setCredentials(auth = ALICE) {
      github.logins.set(GITHUB_TOKEN, 'alice-gh');
      expect(
        (
          await api(
            'PUT',
            '/me/credentials/opencode',
            { value: OPENCODE_KEY },
            auth,
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await api(
            'PUT',
            '/me/credentials/github',
            { value: GITHUB_TOKEN },
            auth,
          )
        ).status,
      ).toBe(200);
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

    async function createAgent(
      overrides: Record<string, unknown> = {},
      auth = ALICE,
    ): Promise<Agent> {
      const { status, body } = await api(
        'POST',
        '/agents',
        { repo: 'acme/app', prompt: 'do it', tier: 'flash', ...overrides },
        auth,
      );
      expect(status).toBe(201);
      return body as Agent;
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
      await start();
    });

    afterEach(async () => {
      await backend.stop();
      await kube.stop();
    });

    afterAll(async () => {
      await github.close();
    });

    it('answers 401 to an unauthenticated GET /agents', async () => {
      // mockServices.httpAuth defaults a request with no Authorization header
      // to user:default/mock, so the harness's "none" principal is as close to
      // unauthenticated as this backend can be probed.
      const { status } = await api(
        'GET',
        '/agents',
        undefined,
        mockCredentials.none.header(),
      );
      expect(status).toBe(401);
    });

    it("hides Alice's agent from Bob on every route", async () => {
      await setCredentials();
      kube.script = () => ({
        lines: recordedStream('opencode'),
        holdAt: 1,
        exitCode: 0,
      });
      const agent = await createAgent();
      await agentWhen(agent.id, a => a.status === 'running');

      const probes: Array<[string, string, unknown]> = [
        ['GET', `/agents/${agent.id}`, undefined],
        ['GET', `/agents/${agent.id}/events`, undefined],
        ['POST', `/agents/${agent.id}/stop`, undefined],
        [
          'POST',
          `/agents/${agent.id}/reply`,
          { questionId: 'ask-1', answer: 'x' },
        ],
        ['POST', `/agents/${agent.id}/messages`, { text: 'x' }],
      ];
      for (const [method, path, body] of probes) {
        const { status } = await api(method, path, body, BOB);
        expect([method, path, status]).toEqual([method, path, 404]);
      }

      const bobList = (await api('GET', '/agents', undefined, BOB))
        .body as Agent[];
      expect(bobList.map(a => a.id)).not.toContain(agent.id);

      // Bob's refused stop left Alice's active run alone.
      expect((await api('GET', `/agents/${agent.id}`)).body.status).toBe(
        'running',
      );
      expect(kube.jobs.size).toBe(1);
    });

    it('rejects an unknown status filter and filters by a real one', async () => {
      await setCredentials();
      const scripts = [
        { lines: recordedStream('opencode'), holdAt: 1, exitCode: 0 },
        { lines: recordedStream('opencode'), exitCode: 0 },
      ];
      kube.script = () => scripts.shift()!;

      const runningAgent = await createAgent({ prompt: 'stays running' });
      await agentWhen(runningAgent.id, a => a.status === 'running');
      const doneAgent = await createAgent({ prompt: 'finishes' });
      await agentWhen(doneAgent.id, a => a.status === 'succeeded');

      expect((await api('GET', '/agents?status=bogus')).status).toBe(400);

      const succeeded = (await api('GET', '/agents?status=succeeded'))
        .body as Agent[];
      expect(succeeded.map(a => a.id)).toContain(doneAgent.id);
      expect(succeeded.map(a => a.id)).not.toContain(runningAgent.id);
      expect(succeeded.every(a => a.status === 'succeeded')).toBe(true);

      const running = (await api('GET', '/agents?status=running'))
        .body as Agent[];
      expect(running.map(a => a.id)).toContain(runningAgent.id);
      expect(running.every(a => a.status === 'running')).toBe(true);
    });

    it('refuses a reply unless the question is open on a needs_input agent', async () => {
      await setCredentials();
      const scripts = [
        { lines: recordedStream('opencode'), holdAt: 1, exitCode: 0 },
        { lines: twoQuestionStream(), exitCode: 0 },
      ];
      kube.script = () => scripts.shift()!;

      const runningAgent = await createAgent({ prompt: 'running' });
      await agentWhen(runningAgent.id, a => a.status === 'running');
      expect(
        (
          await api('POST', `/agents/${runningAgent.id}/reply`, {
            questionId: 'ask-1',
            answer: 'x',
          })
        ).status,
      ).toBe(409);

      const agent = await createAgent({ prompt: 'questions' });
      await agentWhen(agent.id, a => a.status === 'needs_input');

      expect(
        (
          await api('POST', `/agents/${agent.id}/reply`, {
            questionId: 'nope',
            answer: 'x',
          })
        ).status,
      ).toBe(404);

      // A partial answer keeps the agent needs_input, so answering it again
      // is the "already answered" 409 rather than the "not needs_input" one.
      expect(
        (
          await api('POST', `/agents/${agent.id}/reply`, {
            questionId: 'ask-1',
            answer: 'hello',
          })
        ).status,
      ).toBe(202);
      expect((await api('GET', `/agents/${agent.id}`)).body).toMatchObject({
        status: 'needs_input',
        openQuestions: [expect.objectContaining({ questionId: 'ask-2' })],
      });
      expect(
        (
          await api('POST', `/agents/${agent.id}/reply`, {
            questionId: 'ask-1',
            answer: 'again',
          })
        ).status,
      ).toBe(409);
    });

    it('refuses a message while a run is active and starts one on a terminal agent', async () => {
      await setCredentials();
      const scripts = [
        { lines: recordedStream('opencode'), holdAt: 1, exitCode: 0 },
        { lines: recordedStream('opencode'), exitCode: 0 },
      ];
      kube.script = () => scripts.shift()!;

      const agent = await createAgent();
      await agentWhen(agent.id, a => a.status === 'running');
      expect(
        (await api('POST', `/agents/${agent.id}/messages`, { text: 'early' }))
          .status,
      ).toBe(409);

      kube.release(agent.runs[0]!.id);
      await agentWhen(agent.id, a => a.status === 'succeeded');

      const followUp = await api('POST', `/agents/${agent.id}/messages`, {
        text: 'again',
      });
      expect(followUp.status).toBe(202);
      expect(followUp.body).toMatchObject({
        id: agent.id,
        runs: [{ id: agent.runs[0]!.id }, { id: expect.any(String) }],
      });
      const done = await agentWhen(
        agent.id,
        a => a.status === 'succeeded' && a.runs.length === 2,
      );
      expect(done.runs.map(r => r.status)).toEqual(['succeeded', 'succeeded']);
      expect(kube.jobs.size).toBe(2);
    });

    it('stops a running agent but changes nothing for a terminal one', async () => {
      await setCredentials();
      const scripts = [
        { lines: recordedStream('opencode'), holdAt: 1, exitCode: 0 },
        { lines: recordedStream('opencode'), exitCode: 0 },
      ];
      kube.script = () => scripts.shift()!;

      const running = await createAgent({ prompt: 'running' });
      await agentWhen(running.id, a => a.status === 'running');
      expect((await api('POST', `/agents/${running.id}/stop`)).status).toBe(
        202,
      );
      await agentWhen(running.id, a => a.status === 'stopped');
      expect(kube.jobs.size).toBe(0);

      const done = await createAgent({ prompt: 'done' });
      await agentWhen(done.id, a => a.status === 'succeeded');
      const stopDone = await api('POST', `/agents/${done.id}/stop`);
      expect(stopDone.status).toBe(202);
      expect(stopDone.body.status).toBe('succeeded');
      expect((await api('GET', `/agents/${done.id}`)).body.status).toBe(
        'succeeded',
      );
    });

    it('creates, lists, and deletes personal access tokens without leaking them', async () => {
      const created = await api('POST', '/me/tokens', { name: 't3 bridge' });
      expect(created.status).toBe(201);
      expect(Object.keys(created.body).sort()).toEqual(['id', 'token']);
      expect(created.body.token).toMatch(/^cat_/);
      const token = created.body.token as string;
      const id = created.body.id as string;

      const listed = (await api('GET', '/me/tokens')).body as Array<
        Record<string, unknown>
      >;
      const item = listed.find(t => t.id === id)!;
      expect(item).toBeDefined();
      expect(Object.keys(item).sort()).toEqual([
        'createdAt',
        'id',
        'lastUsedAt',
        'name',
      ]);
      expect(JSON.stringify(listed)).not.toContain(token);

      const bobDelete = await api('DELETE', `/me/tokens/${id}`, undefined, BOB);
      expect(bobDelete.status).toBeGreaterThanOrEqual(400);
      expect(bobDelete.status).toBeLessThan(500);

      const bearer = `Bearer ${token}`;
      expect((await api('GET', '/agents', undefined, bearer)).status).toBe(200);

      expect((await api('DELETE', `/me/tokens/${id}`)).status).toBe(204);
      expect((await api('GET', '/agents', undefined, bearer)).status).toBe(401);
    });

    it('authenticates a cat_ token as its owner and forgets it once deleted', async () => {
      await setCredentials();
      const { body: created } = await api('POST', '/me/tokens', {
        name: 'bridge',
      });
      const bearer = `Bearer ${created.token}`;

      const agent = await createAgent({}, bearer);
      const list = (await api('GET', '/agents', undefined, bearer))
        .body as Agent[];
      expect(list.map(a => a.id)).toContain(agent.id);

      await api('DELETE', `/me/tokens/${created.id}`);
      expect((await api('GET', '/agents', undefined, bearer)).status).toBe(401);
      expect(
        (await api('GET', '/agents', undefined, 'Bearer cat_xxx')).status,
      ).toBe(401);
    });

    it('answers credential PUT and DELETE with the credentials summary', async () => {
      const put = await api('PUT', '/me/credentials/claude', {
        value: 'sk-ant-SECRET-claude',
      });
      expect(put.status).toBe(200);
      const got = (await api('GET', '/me/credentials')).body;
      expect(put.body).toEqual(got);
      expect(got.claude.set).toBe(true);

      const deleted = await api('DELETE', '/me/credentials/claude');
      expect(deleted.status).toBe(200);
      expect(deleted.body.claude.set).toBe(false);

      const unknown = await api('PUT', '/me/credentials/unknown', {
        value: 'x',
      });
      expect(unknown.status).toBeGreaterThanOrEqual(400);
      expect(unknown.status).toBeLessThan(500);

      expect(
        (await api('PUT', '/me/credentials/claude', { value: '' })).status,
      ).toBe(400);
    });

    it('uses the documented error body for 404 and 409', async () => {
      const notFound = await api('GET', '/agents/ag_doesnotexist');
      expect(notFound.status).toBe(404);
      expect(notFound.body).toMatchObject({
        error: {
          name: expect.any(String),
          message: expect.any(String),
        },
        response: { statusCode: 404 },
      });

      await setCredentials();
      kube.script = () => ({
        lines: recordedStream('opencode'),
        holdAt: 1,
        exitCode: 0,
      });
      const agent = await createAgent();
      await agentWhen(agent.id, a => a.status === 'running');
      const conflict = await api('POST', `/agents/${agent.id}/messages`, {
        text: 'x',
      });
      expect(conflict.status).toBe(409);
      expect(conflict.body).toMatchObject({
        error: {
          name: expect.any(String),
          message: expect.any(String),
        },
        response: { statusCode: 409 },
      });
    });

    it('validates POST /agents without a 5xx', async () => {
      const noTier = await api('POST', '/agents', {
        repo: 'acme/app',
        prompt: 'p',
      });
      expect(noTier.status).toBe(400);

      const unknownTier = await api('POST', '/agents', {
        repo: 'acme/app',
        prompt: 'p',
        tier: 'bogus',
      });
      expect(unknownTier.status).toBeGreaterThanOrEqual(400);
      expect(unknownTier.status).toBeLessThan(500);

      expect(
        (
          await api('POST', '/agents', {
            repo: 'not-a-repo',
            prompt: 'p',
            tier: 'flash',
          })
        ).status,
      ).toBe(400);

      const invalidJson = await postRaw('/agents', '{"repo":');
      expect(invalidJson.status).toBe(400);
      expect(invalidJson.body).toBeDefined();
    });

    it('refuses a cat_ token on the runner GitHub-token route', async () => {
      const { body: created } = await api('POST', '/me/tokens', {
        name: 'bridge',
      });
      const response = await fetch(`${baseUrl}/runner/github-token`, {
        headers: { Authorization: `Bearer ${created.token}` },
      });
      expect(response.status).toBe(401);
    });
  },
);
