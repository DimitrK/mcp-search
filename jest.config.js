const nodeBabelTransform = [
  'babel-jest',
  {
    presets: [['@babel/preset-env', { targets: { node: 'current' }, modules: 'commonjs' }]],
  },
];

export default {
  preset: 'ts-jest',
  extensionsToTreatAsEsm: ['.ts'],
  testEnvironment: 'node',
  roots: ['<rootDir>/src', '<rootDir>/test'],
  testMatch: ['**/__tests__/**/*.ts', '**/?(*.)+(spec|test).ts'],
  transform: {
    // The real worker client uses import.meta under a CommonJS Jest runtime.
    '^.+/(?:worker/db-client|pageProcessor)\\.ts$': [
      'babel-jest',
      {
        presets: [...nodeBabelTransform[1].presets, '@babel/preset-typescript'],
        plugins: ['babel-plugin-transform-import-meta'],
      },
    ],
    '^.+\\.ts$': [
      'ts-jest',
      {
        useESM: true,
        tsconfig: 'tsconfig.json',
      },
    ],
    '^.+\\.js$': nodeBabelTransform,
    '^.+\\.mjs$': nodeBabelTransform,
  },
  transformIgnorePatterns: ['node_modules/(?!((@duckdb)/.*\\.js$|@csstools/.*\\.mjs$))'],
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/**/*.d.ts',
    '!src/**/__tests__/**',
    '!src/**/*.test.ts',
    '!src/**/*.spec.ts',
    '!src/core/content/extractors/spaExtractor.ts', // Excludes SPA extractor from coverage (runs in browser context)
    '!src/core/content/extractors/spaExtractor.test.ts', // Excludes SPA tests that use browser context
  ],
  coverageDirectory: 'coverage',
  coverageReporters: ['text', 'lcov', 'html'],
  coverageThreshold: {
    global: {
      branches: 59.7,
      functions: 77.7,
      lines: 73.9,
      statements: 73.5,
    },
  },
  moduleNameMapper: {
    '^@/(.*)$': '<rootDir>/src/$1',
  },
  globalSetup: '<rootDir>/test/databaseSetup.mjs',
  globalTeardown: '<rootDir>/test/databaseTeardown.mjs',
  setupFilesAfterEnv: ['<rootDir>/test/setup.ts'],
  testTimeout: 30000,
  verbose: true,
};
