import { HomePageWidgetBlueprint } from '@backstage/plugin-home-react/alpha';

/**
 * The Cloud agents home page widget: agents that need you, running and
 * queued agents, and what finished today.
 *
 * @alpha
 */
export const cloudAgentsHomeWidget = HomePageWidgetBlueprint.make({
  name: 'cloud-agents',
  params: {
    title: 'Cloud agents',
    description:
      'Agents that need your answer, what running agents do now, and what finished today.',
    layout: {
      width: { minColumns: 4, defaultColumns: 5 },
      height: { minRows: 3, defaultRows: 4 },
    },
    components: () =>
      import('./components/widget/CloudAgentsWidget').then(m => ({
        Content: m.CloudAgentsWidget,
      })),
  },
});

/**
 * The Overnight home page widget: what the user's agents did since yesterday
 * evening, what needs them, and the CI of the pull requests they opened.
 *
 * @alpha
 */
export const cloudAgentsDigestWidget = HomePageWidgetBlueprint.make({
  name: 'digest',
  params: {
    title: 'Overnight',
    description:
      'What your cloud agents did since yesterday evening: what needs you, what failed, and the CI of the pull requests they opened.',
    layout: {
      width: { minColumns: 4, defaultColumns: 5 },
      height: { minRows: 3, defaultRows: 4 },
    },
    components: () =>
      import('./components/widget/DigestWidget').then(m => ({
        Content: m.DigestWidget,
      })),
  },
});
