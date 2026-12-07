import type {
  Agent,
  AgentStatus,
  Digest,
  DigestAgent,
  DigestCounts,
  DigestPullRequest,
} from '@alaborderie/plugin-cloud-agents-common';
import type { AgentService } from './agents';
import type { CredentialService } from './credentials';
import type { GithubClient } from './github';

/** The most pull requests one digest asks GitHub about. */
const MAX_PR_LOOKUPS = 20;

/** A PR the digest could not read: GitHub was not asked, or did not answer. */
function unknownPullRequest(url: string): DigestPullRequest {
  return { url, state: 'unknown', checks: 'unknown' };
}

/**
 * How many questions an agent waits on. `Agent` carries the questions
 * themselves; a digest built from a summary may carry just their count.
 */
function openQuestionCount(agent: Agent): number {
  const questions: unknown = agent.openQuestions;
  if (typeof questions === 'number') return questions;
  return Array.isArray(questions) ? questions.length : 0;
}

/** The agents a digest covers: everything new, and everything still waiting. */
function selected(agents: Agent[], since: Date): Agent[] {
  const sinceMs = since.getTime();
  return agents.filter(
    agent =>
      agent.status === 'needs_input' || Date.parse(agent.updatedAt) >= sinceMs,
  );
}

/** Newest `updatedAt` first, as every digest group is ordered. */
function newestFirst(
  a: { updatedAt: string },
  b: { updatedAt: string },
): number {
  return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
}

function toDigestAgent(
  agent: Agent,
  prs: ReadonlyMap<string, DigestPullRequest>,
): DigestAgent {
  return {
    id: agent.id,
    title: agent.title,
    repo: agent.repo,
    kind: agent.kind,
    status: agent.status,
    updatedAt: agent.updatedAt,
    prUrl: agent.prUrl,
    pr:
      agent.prUrl === null
        ? null
        : prs.get(agent.prUrl) ?? unknownPullRequest(agent.prUrl),
    openQuestions: openQuestionCount(agent),
  };
}

/**
 * The digest of `agents` as of `now`: the agents updated since `since` plus
 * every needs_input agent, grouped by what the user may want to do with them.
 * `prs` holds the pull requests already read, keyed by URL; any other PR the
 * selected agents point at reads as unknown.
 */
export function buildDigest(
  agents: Agent[],
  prs: ReadonlyMap<string, DigestPullRequest>,
  since: Date,
  now: Date,
): Digest {
  const entries = selected(agents, since)
    .map(agent => toDigestAgent(agent, prs))
    .sort(newestFirst);
  const group = (statuses: readonly AgentStatus[]) =>
    entries.filter(entry => statuses.includes(entry.status));
  const needsInput = group(['needs_input']);
  const failed = group(['failed']);
  const succeeded = group(['succeeded']);
  const running = group(['queued', 'running', 'waiting']);
  const stopped = group(['stopped']);
  const counts: DigestCounts = {
    needsInput: needsInput.length,
    failed: failed.length,
    succeeded: succeeded.length,
    running: running.length,
    stopped: stopped.length,
    pullRequests: entries.filter(entry => entry.pr !== null).length,
    failingChecks: entries.filter(entry => entry.pr?.checks === 'failing')
      .length,
  };
  return {
    since: since.toISOString(),
    generatedAt: now.toISOString(),
    counts,
    needsInput,
    failed,
    succeeded,
    running,
    stopped,
  };
}

export interface DigestDeps {
  agents: AgentService;
  credentials: CredentialService;
  github: GithubClient;
}

/**
 * `GET /digest` and `cloud-agents:get-digest`: the owner's agents since
 * `since`, each PR read from GitHub with the owner's token. Without a usable
 * token, or beyond the first 20 PRs, the digest reports PRs as unknown.
 */
export async function digestFor(
  owner: string,
  since: Date,
  deps: DigestDeps,
): Promise<Digest> {
  const now = new Date();
  const agents = await deps.agents.listAgents(owner, {});
  const urls = [
    ...new Set(
      selected(agents, since)
        .sort(newestFirst)
        .flatMap(agent => (agent.prUrl === null ? [] : [agent.prUrl])),
    ),
  ].slice(0, MAX_PR_LOOKUPS);
  const prs = new Map<string, DigestPullRequest>();
  if (urls.length > 0) {
    const token = await deps.credentials.githubTokenForReading(owner);
    if (token) {
      const read = await Promise.all(
        urls.map(url => deps.github.pullRequest(token, url)),
      );
      for (const pr of read) prs.set(pr.url, pr);
    }
  }
  return buildDigest(agents, prs, since, now);
}
