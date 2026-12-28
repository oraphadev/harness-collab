import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { main } from '../plugin/src/cli.js'

const PLUGIN = fileURLToPath(new URL('../plugin/', import.meta.url))

/** @param {NonNullable<import('../plugin/src/cli.js').Io['exec']>} exec */
async function setup(exec) {
  const output = { stdout: '', stderr: '' }
  /** @param {'stdout'|'stderr'} name */
  const sink = (name) =>
    /** @type {NodeJS.WritableStream} */ (
      /** @type {unknown} */ ({
        write: (/** @type {string} */ text) => {
          output[name] += text
          return true
        },
      })
    )
  const io = { stdout: sink('stdout'), stderr: sink('stderr'), stdin: process.stdin, env: {}, cwd: '.', exec }
  return { status: await main(['setup'], io), ...output }
}

test('setup installs the runtime dependencies in the plugin root', async () => {
  /** @type {unknown[]} */
  const calls = []
  const result = await setup(async (file, args, options) => {
    calls.push([file, args, options.cwd])
    return { stdout: 'added 40 packages', stderr: '' }
  })
  assert.deepEqual(calls, [['npm', ['ci', '--omit=dev', '--ignore-scripts'], PLUGIN]])
  assert.deepEqual(result, { status: 0, stdout: 'Runtime dependencies installed.\n', stderr: '' })
})

test('setup prints the npm errors and exits 1', async () => {
  const result = await setup(async () => {
    throw Object.assign(new Error('Command failed'), { stderr: 'npm error code EUSAGE\n' })
  })
  assert.deepEqual(result, { status: 1, stdout: '', stderr: 'npm error code EUSAGE\n' })
})
