// Unit tests for the extension's pure TypeScript modules (no DOM, no Vue).
module.exports = {
  testEnvironment: 'node',
  roots:           ['<rootDir>/pkg'],
  testMatch:       ['**/__tests__/**/*.test.ts'],
  transform:       {
    '^.+\\.ts$': ['babel-jest', {
      configFile: false,
      babelrc:    false,
      presets:    [['@babel/preset-env', { targets: { node: 'current' } }], '@babel/preset-typescript'],
    }],
  },
};
