import { screen, within } from '@testing-library/react';
import { renderInTestApp } from '@backstage/frontend-test-utils';
import { cloudAgentsApiRef, type CloudAgentsApi } from '../../api';
import { rootRouteRef } from '../../routes';
import { clock } from '../../format';
import {
  digest,
  digestAgent,
  failed,
  iso,
  mockApi,
  needsYou,
  NOW,
  running,
  stopped,
  succeeded,
} from '../../__testUtils__/fixtures';
import { DigestWidget } from './DigestWidget';

function render(api: CloudAgentsApi) {
  return renderInTestApp(<DigestWidget />, {
    apis: [[cloudAgentsApiRef, api]],
    mountedRoutes: { '/cloud-agents': rootRouteRef },
  });
}

describe('DigestWidget', () => {
  it('shows each group under its heading, with the CI of agent pull requests', async () => {
    const failedPr = {
      ...failed,
      id: 'ag_000000000021',
      updatedAt: iso(NOW),
      prUrl: 'https://github.com/acme/acme-api/pull/9',
    };
    const mergedPr = {
      ...stopped,
      id: 'ag_000000000022',
      updatedAt: iso(NOW),
      prUrl: 'https://github.com/acme/garden-app/pull/12',
    };
    const full = digest({
      counts: {
        needsInput: 1,
        failed: 1,
        succeeded: 1,
        running: 1,
        stopped: 1,
        pullRequests: 3,
        failingChecks: 1,
      },
      needsInput: [digestAgent(needsYou)],
      failed: [digestAgent(failedPr, { checks: 'failing' })],
      succeeded: [digestAgent(succeeded)],
      stopped: [digestAgent(mergedPr, { state: 'merged' })],
      running: [digestAgent(running)],
    });
    await render(mockApi({ getDigest: jest.fn(async () => full) }));

    expect(await screen.findByText(`Since ${clock(full.since)}`)).toBeVisible();
    expect(
      screen.getAllByRole('heading', { level: 3 }).map(h => h.textContent),
    ).toEqual(['Needs you', 'Failed', 'Pull requests', 'Running']);

    const lists = screen.getAllByRole('list');
    expect(lists).toHaveLength(4);
    expect(within(lists[0]!).getByText(needsYou.title)).toBeInTheDocument();
    expect(within(lists[1]!).getByText(failedPr.title)).toBeInTheDocument();
    expect(within(lists[2]!).getByText(succeeded.title)).toBeInTheDocument();
    expect(within(lists[3]!).getByText(running.title)).toBeInTheDocument();

    for (const agent of [needsYou, succeeded, mergedPr, running]) {
      expect(screen.getByRole('link', { name: agent.title })).toHaveAttribute(
        'href',
        `/cloud-agents/agents/${agent.id}`,
      );
    }
    expect(
      within(lists[1]!).getByRole('link', { name: failedPr.title }),
    ).toHaveAttribute('href', `/cloud-agents/agents/${failedPr.id}`);

    expect(screen.getByText('2 open questions')).toBeInTheDocument();
    expect(screen.getByText('CI failing')).toBeInTheDocument();
    expect(screen.getAllByText('CI passing')).toHaveLength(2);
    expect(screen.getByText('Merged')).toBeInTheDocument();

    const pr = screen.getByRole('link', { name: 'Pull request #9' });
    expect(pr).toHaveAttribute('href', failedPr.prUrl);
    expect(pr).toHaveAttribute('target', '_blank');

    for (const chip of [
      '1 needs you',
      '1 failed',
      '1 PR failing CI',
      '1 succeeded',
      '1 running',
    ]) {
      expect(screen.getByText(chip)).toBeInTheDocument();
    }
  });

  it('hides zero counts and says nothing happened for an empty digest', async () => {
    await render(mockApi({ getDigest: jest.fn(async () => digest()) }));

    expect(
      await screen.findByText('Nothing happened overnight.'),
    ).toBeInTheDocument();
    expect(screen.queryAllByRole('heading', { level: 3 })).toHaveLength(0);
    for (const chip of [
      '0 need you',
      '0 failed',
      '0 PRs failing CI',
      '0 succeeded',
      '0 running',
    ]) {
      expect(screen.queryByText(chip)).not.toBeInTheDocument();
    }
  });

  it('reports a digest the backend cannot answer', async () => {
    await render(
      mockApi({
        getDigest: jest.fn(async () =>
          Promise.reject(new Error('Bad gateway')),
        ),
      }),
    );
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The digest is unreachable');
    expect(alert).toHaveTextContent('Bad gateway');
  });
});
