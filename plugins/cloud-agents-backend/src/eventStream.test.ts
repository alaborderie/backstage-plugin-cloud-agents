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
  readSse,
  startFakeGithub,
  startPluginBackend,
  waitFor,
  type SseMessage,
} from './__testUtils__/harness';

jest.setTimeout(60_000);

const ALICE = mockCredentials.user.header('user:default/alice');
const OPENCODE_KEY = 'sk-opencode-SECRET-0123456789';
const GITHUB_TOKEN = 'ghu_SECRET_github_token_42';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/**
 * An SSE client that keeps its connection open so a test can inspect the
 * messages the server has already sent, then observe the server closing it.
 */
class OpenSse {
  readonly messages: SseMessage[] = [];
  raw = '';
  closed = false;
  private buffer = '';
  private readonly controller: AbortController;

  private constructor(response: Response, controller: AbortController) {
    this.controller = controller;
    this.pump(response).catch(() => undefined);
  }

  static async open(
    url: string,
    headers: Record<string, string>,
  ): Promise<OpenSse> {
    const controller = new AbortController();
    const response = await fetch(url, { headers, signal: controller.signal });
    if (response.status !== 200) {
      controller.abort();
      throw new Error(
        `SSE ${url}: HTTP ${response.status} ${await response.text()}`,
      );
    }
    return new OpenSse(response, controller);
  }

  close(): void {
    this.controller.abort();
  }

  private async pump(response: Response): Promise<void> {
    const decoder = new TextDecoder();
    try {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        const text = decoder.decode(chunk, { stream: true });
        this.raw += text;
        this.buffer += text;
        for (
          let index = this.buffer.indexOf('\n\n');
          index >= 0;
          index = this.buffer.indexOf('\n\n')
        ) {
          const block = this.buffer.slice(0, index);
          this.buffer = this.buffer.slice(index + 2);
          const fields = Object.fromEntries(
            block
              .split('\n')
              .filter(l => !l.startsWith(':'))
              .map(l => [
                l.slice(0, l.indexOf(':')),
                l.slice(l.indexOf(':') + 2),
              ]),
          );
          if (fields.data) {
            this.messages.push({
              id: Number(fields.id),
              event: fields.event ?? '',
              data: JSON.parse(fields.data),
            });
          }
        }
      }
      this.closed = true;
    } catch (error) {
      if (!this.controller.signal.aborted) throw error;
    }
  }
}

const databases = TestDatabases.create({ ids: ['SQLITE_3'] });

describe.each(databases.eachSupportedId())(
  'cloud-agents event stream on %s',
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
      }));
    }

    async function api(
      method: string,
      path: string,
      body?: unknown,
      auth = ALICE,
    ): Promise<{ status: number; body: unknown }> {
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

    async function setCredentials() {
      github.logins.set(GITHUB_TOKEN, 'alice-gh');
      expect(
        (
          await api('PUT', '/me/credentials/opencode', {
            value: OPENCODE_KEY,
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await api('PUT', '/me/credentials/github', {
            value: GITHUB_TOKEN,
          })
        ).status,
      ).toBe(200);
    }

    async function agentWhen(
      id: string,
      predicate: (a: Agent) => boolean,
    ): Promise<Agent> {
      return waitFor(async () => {
        const { body } = await api('GET', `/agents/${id}`);
        const agent = body as Agent;
        return predicate(agent) ? agent : undefined;
      });
    }

    async function createAgent(): Promise<Agent> {
      const created = await api('POST', '/agents', {
        repo: 'acme/app',
        prompt: 'p',
        tier: 'flash',
      });
      expect(created.status).toBe(201);
      return created.body as Agent;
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

    it('starts the stream with the comment : connected', async () => {
      await setCredentials();
      const agent = await createAgent();
      await agentWhen(agent.id, a => a.status === 'succeeded');

      const stream = await readSse(`${baseUrl}/agents/${agent.id}/events`, {
        Authorization: ALICE,
      });
      expect(stream.closedByServer).toBe(true);
      expect(stream.raw.startsWith(': connected\n\n')).toBe(true);
    });

    it('numbers SSE ids from 1 with no gap or duplicate across two runs', async () => {
      await setCredentials();
      const scripts = [
        recordedStream('opencode-needs-input'),
        recordedStream('opencode'),
      ];
      kube.script = () => ({ lines: scripts.shift()!, exitCode: 0 });
      const agent = await createAgent();

      const waiting = await agentWhen(
        agent.id,
        a => a.status === 'needs_input',
      );
      expect(
        (
          await api('POST', `/agents/${agent.id}/reply`, {
            questionId: waiting.openQuestions[0]!.questionId,
            answer: 'yes',
          })
        ).status,
      ).toBe(202);
      await agentWhen(
        agent.id,
        a => a.status === 'succeeded' && a.runs.length === 2,
      );

      const stream = await readSse(`${baseUrl}/agents/${agent.id}/events`, {
        Authorization: ALICE,
      });
      expect(stream.closedByServer).toBe(true);
      const ids = stream.messages.map(m => m.id);
      expect(ids[0]).toBe(1);
      expect(ids).toEqual(ids.map((_, index) => index + 1));
      expect(new Set(ids).size).toBe(ids.length);
      expect(
        stream.messages.every(
          m => Number.isInteger(m.id) && m.data.seq === m.id,
        ),
      ).toBe(true);
      expect(
        stream.messages
          .filter(m => m.data.event.type === 'agent.run_started')
          .map(m => m.data.event.reason),
      ).toEqual(['initial', 'reply']);
    });

    it('replays after Last-Event-ID or after, and Last-Event-ID wins when both are given', async () => {
      await setCredentials();
      const agent = await createAgent();
      await agentWhen(agent.id, a => a.status === 'succeeded');

      const url = `${baseUrl}/agents/${agent.id}/events`;
      const full = await readSse(url, { Authorization: ALICE });
      expect(full.closedByServer).toBe(true);
      const ids = full.messages.map(m => m.id);
      const cut = ids[Math.floor(ids.length / 2)]!;
      expect(cut).toBeGreaterThan(1);
      const expected = full.messages.filter(m => m.id > cut);

      const byHeader = await readSse(url, {
        Authorization: ALICE,
        'Last-Event-ID': String(cut),
      });
      expect(byHeader.messages).toEqual(expected);

      const byQuery = await readSse(`${url}?after=${cut}`, {
        Authorization: ALICE,
      });
      expect(byQuery.messages).toEqual(expected);

      const both = await readSse(`${url}?after=${ids[0]}`, {
        Authorization: ALICE,
        'Last-Event-ID': String(cut),
      });
      expect(both.messages).toEqual(expected);

      const fromZero = await readSse(url, {
        Authorization: ALICE,
        'Last-Event-ID': '0',
      });
      expect(fromZero.messages).toEqual(full.messages);
    });

    it('answers a Last-Event-ID or after past the latest seq with 400, and resumes one equal to it', async () => {
      await setCredentials();
      kube.script = () => ({
        lines: recordedStream('opencode'),
        exitCode: 0,
        holdAt: 3,
      });
      const agent = await createAgent();
      const runId = agent.runs[0]!.id;
      await waitFor(async () => {
        const row = await knex('runs').where({ id: runId }).first();
        return row?.runner_seq === 2 ? true : undefined;
      });

      const latest = (
        await knex('events')
          .where({ agent_id: agent.id })
          .orderBy('seq', 'desc')
      )[0]!.seq as number;
      const url = `${baseUrl}/agents/${agent.id}/events`;
      for (const [query, header] of [
        ['', String(latest + 1)],
        ['', String(latest + 100)],
        [`?after=${latest + 1}`, undefined],
      ] as const) {
        const response = await fetch(`${url}${query}`, {
          headers: {
            Authorization: ALICE,
            ...(header === undefined ? {} : { 'Last-Event-ID': header }),
          },
        });
        const contentType = response.headers.get('content-type') ?? '';
        const body = await response.text();
        expect({ query, header, status: response.status }).toEqual({
          query,
          header,
          status: 400,
        });
        expect(contentType).not.toContain('event-stream');
        expect(body).toContain(`latest seq ${latest}`);
      }

      const atLatest = await OpenSse.open(url, {
        Authorization: ALICE,
        'Last-Event-ID': String(latest),
      });
      kube.release(runId);
      await agentWhen(agent.id, a => a.status === 'succeeded');
      await waitFor(async () => (atLatest.closed ? true : undefined));
      expect(atLatest.messages.length).toBeGreaterThan(0);
      expect(atLatest.messages[0]!.id).toBe(latest + 1);
      expect(atLatest.messages.at(-1)?.data.event).toMatchObject({
        type: 'agent.status',
        status: 'succeeded',
      });
      atLatest.close();
    });

    it('answers a non-integer or negative Last-Event-ID with 400', async () => {
      await setCredentials();
      const agent = await createAgent();
      await agentWhen(agent.id, a => a.status === 'succeeded');
      for (const value of ['abc', '-1']) {
        const response = await fetch(`${baseUrl}/agents/${agent.id}/events`, {
          headers: { Authorization: ALICE, 'Last-Event-ID': value },
        });
        const contentType = response.headers.get('content-type') ?? '';
        expect({ value, status: response.status }).toEqual({
          value,
          status: 400,
        });
        expect({ value, contentType }).toEqual({
          value,
          contentType: expect.not.stringContaining('event-stream'),
        });
        await response.text();
      }
    });

    it('keeps a needs_input stream open and delivers the reply run on it', async () => {
      await setCredentials();
      const scripts = [
        recordedStream('opencode-needs-input'),
        recordedStream('opencode'),
      ];
      kube.script = () => ({ lines: scripts.shift()!, exitCode: 0 });
      const agent = await createAgent();
      const waiting = await agentWhen(
        agent.id,
        a => a.status === 'needs_input',
      );

      const stream = await OpenSse.open(
        `${baseUrl}/agents/${agent.id}/events`,
        { Authorization: ALICE },
      );
      await waitFor(async () =>
        stream.messages.some(
          m =>
            m.data.event.type === 'agent.status' &&
            m.data.event.status === 'needs_input',
        )
          ? true
          : undefined,
      );
      expect(stream.closed).toBe(false);

      expect(
        (
          await api('POST', `/agents/${agent.id}/reply`, {
            questionId: waiting.openQuestions[0]!.questionId,
            answer: 'yes',
          })
        ).status,
      ).toBe(202);

      await waitFor(async () =>
        stream.messages.some(
          m =>
            m.data.event.type === 'agent.status' &&
            m.data.event.status === 'succeeded',
        )
          ? true
          : undefined,
      );
      await waitFor(async () => (stream.closed ? true : undefined));

      const statuses = stream.messages
        .filter(m => m.data.event.type === 'agent.status')
        .map(m => m.data.event.status);
      expect(statuses).toContain('needs_input');
      expect(statuses.at(-1)).toBe('succeeded');
      expect(statuses.indexOf('needs_input')).toBeLessThan(
        statuses.indexOf('succeeded'),
      );
      expect(
        stream.messages
          .filter(m => m.data.event.type === 'agent.run_started')
          .map(m => m.data.event.reason),
      ).toEqual(['initial', 'reply']);
      expect(stream.messages.at(-1)?.data.event).toMatchObject({
        type: 'agent.status',
        status: 'succeeded',
      });
      stream.close();
    });

    it('fails a run whose pod vanishes, but stops one when stop came first', async () => {
      await setCredentials();

      kube.script = () => ({
        lines: recordedStream('opencode').slice(0, 3),
        exitCode: 0,
        holdAt: 3,
      });
      const vanished = await createAgent();
      const vanishedRun = vanished.runs[0]!.id;
      await waitFor(async () => {
        const row = await knex('runs').where({ id: vanishedRun }).first();
        return row?.runner_seq === 2 ? true : undefined;
      });
      kube.vanish(vanishedRun);

      const failed = await agentWhen(vanished.id, a => a.status === 'failed');
      expect(failed.runs[0]).toMatchObject({
        status: 'failed',
        exitCode: null,
      });
      const failureStream = await readSse(
        `${baseUrl}/agents/${vanished.id}/events`,
        { Authorization: ALICE },
      );
      expect(failureStream.closedByServer).toBe(true);
      const last = failureStream.messages.at(-1)!.data.event;
      expect(last).toMatchObject({ type: 'agent.status', status: 'failed' });
      expect(typeof last.error).toBe('string');
      expect((last.error as string).length).toBeGreaterThan(0);

      const stoppedAgent = await createAgent();
      const stoppedRun = stoppedAgent.runs[0]!.id;
      await waitFor(async () => {
        const row = await knex('runs').where({ id: stoppedRun }).first();
        return row?.runner_seq === 2 ? true : undefined;
      });
      expect(
        (await api('POST', `/agents/${stoppedAgent.id}/stop`)).status,
      ).toBe(202);
      try {
        kube.vanish(stoppedRun);
      } catch {
        // The stop may already have removed the pod; either path is a stop.
      }

      const stopped = await agentWhen(
        stoppedAgent.id,
        a => a.status === 'stopped',
      );
      expect(stopped.status).toBe('stopped');
      expect(stopped.runs[0]!.status).toBe('stopped');
      const stoppedStream = await readSse(
        `${baseUrl}/agents/${stoppedAgent.id}/events`,
        { Authorization: ALICE },
      );
      expect(stoppedStream.closedByServer).toBe(true);
      expect(stoppedStream.messages.at(-1)?.data.event).toMatchObject({
        type: 'agent.status',
        status: 'stopped',
      });
    });

    it('skips non-event lines without consuming an agent seq', async () => {
      await setCredentials();
      const lines = recordedStream('opencode');
      kube.script = () => ({
        lines,
        exitCode: 0,
        holdAt: 4,
      });
      const agent = await createAgent();
      const runId = agent.runs[0]!.id;
      await waitFor(async () => {
        const row = await knex('runs').where({ id: runId }).first();
        return row?.runner_seq === 3 ? true : undefined;
      });

      const pod = kube.podOfRun(runId);
      if (!pod) throw new Error('no pod to script');
      // Script lines cannot carry these: FakeKube rewrites each through
      // JSON.parse to stamp the run id. Emit them on the live pod log instead.
      pod.events.emit('line', 'npm WARN this is stderr, not an event');
      pod.events.emit('line', '{"v":1,"seq":4}');
      await sleep(100);
      kube.release(runId);

      await agentWhen(agent.id, a => a.status === 'succeeded');
      const stream = await readSse(`${baseUrl}/agents/${agent.id}/events`, {
        Authorization: ALICE,
      });
      const ids = stream.messages.map(m => m.id);
      expect(ids).toEqual(ids.map((_, index) => index + 1));
      expect(stream.messages).toHaveLength(32);

      const runnerMessages = stream.messages.filter(
        m => !m.data.event.type.startsWith('agent.'),
      );
      expect(runnerMessages.map(m => m.data.event.seq)).toEqual([
        ...Array(29).keys(),
      ]);
    });

    it('skips an event stamped with another run id and keeps the genuine one with that seq', async () => {
      await setCredentials();
      const lines = recordedStream('opencode');
      kube.script = () => ({ lines, exitCode: 0, holdAt: 4 });
      const agent = await createAgent();
      const runId = agent.runs[0]!.id;
      await waitFor(async () => {
        const row = await knex('runs').where({ id: runId }).first();
        return row?.runner_seq === 3 ? true : undefined;
      });

      const pod = kube.podOfRun(runId);
      if (!pod) throw new Error('no pod to script');
      const genuine = JSON.parse(lines[4]!) as Record<string, unknown>;
      expect(genuine.seq).toBe(4);
      pod.events.emit(
        'line',
        JSON.stringify({
          ...genuine,
          run_id: 'run-from-another-pod',
          call_id: 'call_foreign',
        }),
      );
      await sleep(100);
      kube.release(runId);

      await agentWhen(agent.id, a => a.status === 'succeeded');
      const stream = await readSse(`${baseUrl}/agents/${agent.id}/events`, {
        Authorization: ALICE,
      });
      const runnerEvents = stream.messages
        .map(m => m.data.event)
        .filter(e => !e.type.startsWith('agent.'));
      expect(runnerEvents.map(e => e.seq)).toEqual([...Array(29).keys()]);
      expect(runnerEvents.every(e => e.run_id === runId)).toBe(true);
      expect(runnerEvents[4]).toMatchObject({
        type: 'tool.call',
        call_id: genuine.call_id,
      });
      expect(logs.lines.join('\n')).toContain('another run');
    });

    it('stops an agent whose pod never started and starts no pod later', async () => {
      await setCredentials();
      kube.podStartup = 'missing';
      const agent = await createAgent();
      await waitFor(async () => (kube.jobs.size > 0 ? true : undefined));

      expect((await api('POST', `/agents/${agent.id}/stop`)).status).toBe(202);
      const stopped = await agentWhen(agent.id, a => a.status === 'stopped');
      expect(stopped.runs[0]!.status).toBe('stopped');
      expect(kube.jobs.size).toBe(0);
      expect(kube.pods.size).toBe(0);

      kube.podStartup = 'running';
      await sleep(300);
      expect(kube.pods.size).toBe(0);

      const stream = await readSse(`${baseUrl}/agents/${agent.id}/events`, {
        Authorization: ALICE,
      });
      expect(stream.closedByServer).toBe(true);
      expect(stream.messages.at(-1)?.data.event).toMatchObject({
        type: 'agent.status',
        status: 'stopped',
      });
    });

    it('gives two concurrent clients identical sequences', async () => {
      await setCredentials();
      kube.script = () => ({
        lines: recordedStream('opencode'),
        exitCode: 0,
        holdAt: 8,
      });
      const agent = await createAgent();
      const runId = agent.runs[0]!.id;
      await waitFor(async () => {
        const row = await knex('runs').where({ id: runId }).first();
        return row?.runner_seq === 7 ? true : undefined;
      });

      const url = `${baseUrl}/agents/${agent.id}/events`;
      const first = await OpenSse.open(url, { Authorization: ALICE });
      const second = await OpenSse.open(url, { Authorization: ALICE });
      kube.release(runId);
      await waitFor(async () =>
        first.closed && second.closed ? true : undefined,
      );

      expect(first.messages.length).toBeGreaterThan(0);
      expect(second.messages).toEqual(first.messages);
      expect(first.messages.map(m => m.id)).toEqual(
        first.messages.map((_, index) => index + 1),
      );
      first.close();
      second.close();
    });
  },
);
