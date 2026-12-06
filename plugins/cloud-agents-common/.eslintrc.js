module.exports = require('../eslint-factory')(__dirname, {
  overrides: [
    {
      files: ['src/react.ts'],
      plugins: ['react-hooks'],
      rules: {
        'react-hooks/rules-of-hooks': 'error',
        'react-hooks/exhaustive-deps': 'error',
      },
    },
  ],
});
