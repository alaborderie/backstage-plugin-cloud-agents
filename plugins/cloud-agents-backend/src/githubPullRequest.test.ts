import { GithubClient } from './github';
import { startFakeGithub, type FakeGithub } from './__testUtils__/harness';

const TOKEN = 'ghu_test_token';
const PR = 'https://github.com/acme/widget/pull/7';
const SHA = '3f2a1b';

describe('GithubClient.pullRequest', () => {
  let fake: FakeGithub;
  let github: GithubClient;

  beforeAll(async () => {
    fake = await startFakeGithub();
  });

  beforeEach(() => {
    fake.reset();
    fake.logins.set(TOKEN, 'alice-gh');
    github = new GithubClient(fake.url, undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await fake.close();
  });

  function setPull(entry: {
    state: 'open' | 'closed';
    merged: boolean;
    headSha: string;
  }) {
    fake.pulls.set('acme/widget#7', entry);
  }

  function setChecks(
    ...runs: Array<{ status: string; conclusion: string | null }>
  ) {
    fake.checkRuns.set(SHA, runs);
  }

  it('reads a merged PR whose checks all passed', async () => {
    setPull({ state: 'closed', merged: true, headSha: SHA });
    setChecks(
      { status: 'completed', conclusion: 'success' },
      { status: 'completed', conclusion: 'skipped' },
    );

    await expect(github.pullRequest(TOKEN, PR)).resolves.toEqual({
      url: PR,
      state: 'merged',
      checks: 'passing',
    });
  });

  it('reports failing when one run failed among passing ones', async () => {
    setPull({ state: 'open', merged: false, headSha: SHA });
    setChecks(
      { status: 'completed', conclusion: 'success' },
      { status: 'completed', conclusion: 'failure' },
      { status: 'completed', conclusion: 'success' },
    );

    await expect(github.pullRequest(TOKEN, PR)).resolves.toEqual({
      url: PR,
      state: 'open',
      checks: 'failing',
    });
  });

  it('reports pending while a run is still in progress', async () => {
    setPull({ state: 'open', merged: false, headSha: SHA });
    setChecks(
      { status: 'completed', conclusion: 'success' },
      { status: 'in_progress', conclusion: null },
    );

    await expect(github.pullRequest(TOKEN, PR)).resolves.toEqual({
      url: PR,
      state: 'open',
      checks: 'pending',
    });
  });

  it('reports none when the head has no check runs', async () => {
    setPull({ state: 'open', merged: false, headSha: SHA });

    await expect(github.pullRequest(TOKEN, PR)).resolves.toEqual({
      url: PR,
      state: 'open',
      checks: 'none',
    });
  });

  it('reads an unknown PR as unknown on both parts', async () => {
    await expect(github.pullRequest(TOKEN, PR)).resolves.toEqual({
      url: PR,
      state: 'unknown',
      checks: 'unknown',
    });
  });

  it('reads a non-GitHub URL as unknown without a request', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    const url = 'https://gitlab.com/acme/widget/-/merge_requests/7';

    await expect(github.pullRequest(TOKEN, url)).resolves.toEqual({
      url,
      state: 'unknown',
      checks: 'unknown',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('reads a token GitHub rejects as unknown on both parts', async () => {
    setPull({ state: 'open', merged: false, headSha: SHA });
    setChecks({ status: 'completed', conclusion: 'success' });

    await expect(github.pullRequest('ghu_revoked', PR)).resolves.toEqual({
      url: PR,
      state: 'unknown',
      checks: 'unknown',
    });
  });
});
