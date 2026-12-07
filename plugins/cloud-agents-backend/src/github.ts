import type {
  DigestChecks,
  DigestPullRequest,
} from '@alaborderie/plugin-cloud-agents-common';
import type { GithubAppConfig } from './config';

export interface GithubTokens {
  accessToken: string;
  accessTokenExpiresAt: string | null;
  refreshToken: string | null;
  refreshTokenExpiresAt: string | null;
}

interface TokenResponse {
  access_token?: string;
  expires_in?: number;
  refresh_token?: string;
  refresh_token_expires_in?: number;
  error?: string;
  error_description?: string;
}

function expiresAt(seconds: number | undefined, now: number): string | null {
  return seconds ? new Date(now + seconds * 1000).toISOString() : null;
}

/** A GitHub PR page, the only URL shape the digest reads. */
const PR_URL = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)\/?$/;

/** Conclusions that make a PR's CI `failing`, whatever else it holds. */
const FAILED_CONCLUSIONS = new Set([
  'failure',
  'cancelled',
  'timed_out',
  'action_required',
  'startup_failure',
]);

interface CheckRun {
  status?: string;
  conclusion?: string | null;
}

/** GitHub's PR state, narrowed to the values the digest reports. */
function openOrClosed(state: string | undefined): DigestPullRequest['state'] {
  return state === 'open' || state === 'closed' ? state : 'unknown';
}

/** GitHub check runs of a PR head, rolled up as the digest reports them. */
function rollupChecks(runs: CheckRun[]): DigestChecks {
  if (runs.length === 0) return 'none';
  if (
    runs.some(run => run.conclusion && FAILED_CONCLUSIONS.has(run.conclusion))
  ) {
    return 'failing';
  }
  if (runs.some(run => run.status !== 'completed')) return 'pending';
  return 'passing';
}

/**
 * The GitHub calls the plugin makes: the GitHub App user authorization web
 * flow, its token refresh, and reading the login of a token.
 */
export class GithubClient {
  constructor(
    private readonly apiBaseUrl: string,
    readonly app: GithubAppConfig | undefined,
  ) {}

  private requireApp(): GithubAppConfig {
    if (!this.app) {
      throw new Error('No GitHub App is configured for cloud agents');
    }
    return this.app;
  }

  authorizeUrl(state: string, redirectUri: string): string {
    const app = this.requireApp();
    const url = new URL('/login/oauth/authorize', app.webBaseUrl);
    url.searchParams.set('client_id', app.clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('state', state);
    return url.toString();
  }

  private async tokenRequest(
    params: Record<string, string>,
  ): Promise<GithubTokens> {
    const app = this.requireApp();
    const now = Date.now();
    const response = await fetch(
      new URL('/login/oauth/access_token', app.webBaseUrl),
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          client_id: app.clientId,
          client_secret: app.clientSecret,
          ...params,
        }),
      },
    );
    const body = (await response.json()) as TokenResponse;
    if (!response.ok || body.error || !body.access_token) {
      throw new Error(
        `GitHub token request failed: ${
          body.error_description ?? body.error ?? response.status
        }`,
      );
    }
    return {
      accessToken: body.access_token,
      accessTokenExpiresAt: expiresAt(body.expires_in, now),
      refreshToken: body.refresh_token ?? null,
      refreshTokenExpiresAt: expiresAt(body.refresh_token_expires_in, now),
    };
  }

  exchangeCode(code: string, redirectUri: string): Promise<GithubTokens> {
    return this.tokenRequest({ code, redirect_uri: redirectUri });
  }

  refresh(refreshToken: string): Promise<GithubTokens> {
    return this.tokenRequest({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    });
  }

  /**
   * One PR and the rolled-up CI of its head, for the digest. Any part GitHub
   * does not answer for, within 5 s, reads as `unknown`; this never throws.
   */
  async pullRequest(token: string, url: string): Promise<DigestPullRequest> {
    const match = PR_URL.exec(url);
    if (!match) return { url, state: 'unknown', checks: 'unknown' };
    const owner = match[1];
    const name = match[2];
    const number = match[3];
    if (!owner || !name || !number) {
      return { url, state: 'unknown', checks: 'unknown' };
    }
    const repository = `${owner}/${name}`;
    const pull = await this.read<{
      state?: string;
      merged?: boolean;
      head?: { sha?: string };
    }>(token, `repos/${repository}/pulls/${number}`);
    if (!pull) return { url, state: 'unknown', checks: 'unknown' };
    const state = pull.merged === true ? 'merged' : openOrClosed(pull.state);
    const sha = pull.head?.sha;
    if (!sha) return { url, state, checks: 'unknown' };
    const runs = await this.read<{ check_runs?: CheckRun[] }>(
      token,
      `repos/${repository}/commits/${sha}/check-runs?per_page=100`,
    );
    return {
      url,
      state,
      checks: runs ? rollupChecks(runs.check_runs ?? []) : 'unknown',
    };
  }

  /** A GitHub API GET's JSON body, or `undefined` if it did not answer in time. */
  private async read<T>(token: string, path: string): Promise<T | undefined> {
    try {
      const response = await fetch(new URL(path, `${this.apiBaseUrl}/`), {
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'User-Agent': 'backstage-plugin-cloud-agents',
        },
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) return undefined;
      return (await response.json()) as T;
    } catch {
      return undefined;
    }
  }

  private getUser(token: string): Promise<Response> {
    return fetch(new URL('user', `${this.apiBaseUrl}/`), {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'User-Agent': 'backstage-plugin-cloud-agents',
      },
    });
  }

  /** Whether GitHub answers 401 to the token: revoked, expired, or replaced. */
  async rejects(token: string): Promise<boolean> {
    return (await this.getUser(token)).status === 401;
  }

  async getLogin(token: string): Promise<string> {
    const response = await this.getUser(token);
    if (!response.ok) {
      throw new Error(`GitHub rejected the token (HTTP ${response.status})`);
    }
    const body = (await response.json()) as { login?: string };
    if (!body.login) throw new Error('GitHub returned no login for the token');
    return body.login;
  }
}
