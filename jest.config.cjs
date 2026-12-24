// If the packages live elsewhere, TEST_MODULES points to that node_modules folder; otherwise ts-jest is loaded from this repository.
const path = require('node:path')

for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) delete process.env[key]
process.env.RUNTHERE_GATE_COMPUTER = 'DEV-PC'
Buffer.poolSize = Math.max(Buffer.poolSize, 64 * 1024)

module.exports = {
  rootDir: __dirname,
  testEnvironment: 'node',
  testMatch: ['**/__tests__/*.test.ts'],
  transform: {
    '^.+\\.ts$': [process.env.TEST_MODULES ? path.join(process.env.TEST_MODULES, 'ts-jest') : 'ts-jest', { diagnostics: false, tsconfig: { target: 'es2022', module: 'commonjs', esModuleInterop: true, isolatedModules: true } }],
  },
}
