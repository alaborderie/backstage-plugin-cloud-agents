import { useCallback, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Button, Skeleton } from '@backstage/ui';
import { useApi, useRouteRef } from '@backstage/frontend-plugin-api';
import { RiAlertLine } from '@remixicon/react';
import type {
  Digest,
  DigestAgent,
  DigestChecks,
  DigestPullRequestState,
} from '@alaborderie/plugin-cloud-agents-common';
import {
  useLoad,
  type Loadable,
} from '@alaborderie/plugin-cloud-agents-common/react';
import { cloudAgentsApiRef } from '../../api';
import { rootRouteRef } from '../../routes';
import { ago, clock, plural, repoName } from '../../format';
import { useNow, usePoll } from '../../hooks';
import { PrChip, StateMessage, StatusPill, ui } from '../ui';
import styles from './Digest.module.css';

const REFRESH_MS = 60_000;

/** The badge's text, never its color alone, says what the PR's CI is doing. */
const CHECK_LABEL: Record<DigestChecks, string> = {
  failing: 'CI failing',
  pending: 'CI pending',
  passing: 'CI passing',
  none: 'No checks',
  unknown: 'CI unknown',
};

const CHIPS: Array<{
  key: keyof Digest['counts'];
  tone: string;
  label: (n: number) => string;
}> = [
  {
    key: 'needsInput',
    tone: 'attn',
    label: n => (n === 1 ? '1 needs you' : `${n} need you`),
  },
  { key: 'failed', tone: 'danger', label: n => `${n} failed` },
  {
    key: 'failingChecks',
    tone: 'danger',
    label: n => `${n} PR${n === 1 ? '' : 's'} failing CI`,
  },
  { key: 'succeeded', tone: 'ok', label: n => `${n} succeeded` },
  { key: 'running', tone: 'neutral', label: n => `${n} running` },
];

function CheckBadge(props: { checks: DigestChecks }) {
  return (
    <span className={styles.badge} data-checks={props.checks}>
      {CHECK_LABEL[props.checks]}
    </span>
  );
}

function PrStateBadge(props: { state: DigestPullRequestState }) {
  if (props.state !== 'merged' && props.state !== 'closed') return null;
  return (
    <span className={styles.badge} data-state={props.state}>
      {props.state === 'merged' ? 'Merged' : 'Closed'}
    </span>
  );
}

function Row(props: {
  agent: DigestAgent;
  base: string;
  now: number;
  children?: ReactNode;
}) {
  const { agent, base, now } = props;
  return (
    <li className={styles.row}>
      <div className={styles.main}>
        <Link className={styles.title} to={`${base}/agents/${agent.id}`}>
          {agent.title}
        </Link>
        <span className={styles.meta}>
          <span>{repoName(agent.repo)}</span>
          <span>{ago(agent.updatedAt, now)}</span>
        </span>
      </div>
      {props.children && <div className={styles.side}>{props.children}</div>}
    </li>
  );
}

/** One list under its heading; an empty group renders nothing. */
function Section(props: {
  title: string;
  agents: DigestAgent[];
  base: string;
  now: number;
  side?: (agent: DigestAgent) => ReactNode;
}) {
  if (!props.agents.length) return null;
  return (
    <section className={styles.section}>
      <h3 className={ui.sectionH}>{props.title}</h3>
      <ul className={styles.list}>
        {props.agents.map(agent => (
          <Row key={agent.id} agent={agent} base={props.base} now={props.now}>
            {props.side?.(agent)}
          </Row>
        ))}
      </ul>
    </section>
  );
}

function useDigest(): Loadable<Digest> {
  const api = useApi(cloudAgentsApiRef);
  const load = useCallback(() => api.getDigest(), [api]);
  const digest = useLoad(load);
  usePoll(digest.reload, REFRESH_MS);
  return digest;
}

function Body() {
  const base = useRouteRef(rootRouteRef)?.() ?? '/cloud-agents';
  const digest = useDigest();
  const now = useNow(30_000);

  if (!digest.value && digest.loading) {
    return (
      <div aria-busy="true" aria-label="Loading the digest">
        {[0, 1, 2].map(i => (
          <div key={i} className={styles.skelRow}>
            <div style={{ flex: 1 }}>
              <Skeleton width={`${62 - i * 12}%`} height={13} />
              <Skeleton width="34%" height={10} style={{ marginTop: 8 }} />
            </div>
          </div>
        ))}
      </div>
    );
  }
  if (!digest.value && digest.error) {
    return (
      <StateMessage
        icon={RiAlertLine}
        tone="error"
        role="alert"
        title="The digest is unreachable"
        className={styles.state}
        action={
          <Button variant="secondary" size="small" onPress={digest.reload}>
            Try again
          </Button>
        }
      >
        {digest.error.message}
      </StateMessage>
    );
  }
  if (!digest.value) return null;

  const value = digest.value;
  const pullRequests = [
    ...value.succeeded,
    ...value.failed,
    ...value.stopped,
    ...value.running,
  ].filter(agent => agent.pr);
  const empty =
    !value.needsInput.length &&
    !value.failed.length &&
    !pullRequests.length &&
    !value.running.length;
  const chips = CHIPS.filter(chip => value.counts[chip.key] > 0);

  return (
    <div className={styles.wrapper}>
      <div className={styles.header}>
        <span className={styles.since}>Since {clock(value.since)}</span>
        <span className={styles.counts}>
          {chips.map(chip => (
            <span key={chip.key} className={styles.count} data-tone={chip.tone}>
              {chip.label(value.counts[chip.key])}
            </span>
          ))}
        </span>
      </div>
      <div className={styles.body} aria-live="polite">
        {empty ? (
          <p className={styles.empty}>Nothing happened overnight.</p>
        ) : (
          <>
            <Section
              title="Needs you"
              agents={value.needsInput}
              base={base}
              now={now}
              side={agent =>
                agent.openQuestions > 0 ? (
                  <span className={styles.badge}>
                    {plural(agent.openQuestions, 'open question')}
                  </span>
                ) : null
              }
            />
            <Section
              title="Failed"
              agents={value.failed}
              base={base}
              now={now}
            />
            <Section
              title="Pull requests"
              agents={pullRequests}
              base={base}
              now={now}
              side={agent =>
                agent.pr && (
                  <>
                    <PrChip url={agent.pr.url} />
                    <PrStateBadge state={agent.pr.state} />
                    <CheckBadge checks={agent.pr.checks} />
                  </>
                )
              }
            />
            <Section
              title="Running"
              agents={value.running}
              base={base}
              now={now}
              side={agent => <StatusPill status={agent.status} />}
            />
          </>
        )}
      </div>
    </div>
  );
}

/**
 * The Overnight home page widget: what the user's cloud agents did since
 * yesterday evening, what needs them, and the CI of the PRs they opened.
 */
export function DigestWidget() {
  return (
    <div className={`${ui.scope} ${styles.root}`}>
      <Body />
    </div>
  );
}
