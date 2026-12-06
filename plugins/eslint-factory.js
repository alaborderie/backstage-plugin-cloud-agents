const backstageFactory = require('@backstage/cli/config/eslint-factory');

module.exports = (dir, extraConfig = {}) =>
  backstageFactory(dir, {
    ...extraConfig,
    plugins: [
      '@eslint-community/eslint-comments',
      ...(extraConfig.plugins ?? []),
    ],
    rules: {
      '@eslint-community/eslint-comments/require-description': 'error',
      '@eslint-community/eslint-comments/no-unlimited-disable': 'error',
      ...extraConfig.rules,
    },
  });
