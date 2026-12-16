/** @type {import('ts-jest').JestConfigWithTsJest} **/
module.exports = {
  testEnvironment: 'node',
  testPathIgnorePatterns: ['/node_modules/'],
  testMatch: [
    '**/scripts/release/tests/**/*.spec.ts',
    '**/scripts/tron/tests/**/*.spec.ts',
    '**/scripts/routes-ts/tests/**/*.spec.ts',
    '**/scripts/cctp/tests/**/*.spec.ts',
    '**/scripts/deployer/tests/**/*.spec.ts',
  ],
  transform: {
    '^.+\\.tsx?$': ['ts-jest', {}],
  },
  passWithNoTests: true,
}
