import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

export const summary = 'Install the runtime dependencies of the plugin'

export const usage = 'usage: harness-collab setup'
/** @type {import('../cli.js').Command['parameters']} */
export const parameters = []

const PLUGIN_ROOT = fileURLToPath(new URL('../../', import.meta.url))
const NPM_ARGS = ['ci', '--omit=dev', '--ignore-scripts']

/**
 * @param {string[]} args
 * @param {import('../cli.js').Io} io
 * @returns {Promise<number>}
 */
export async function run(args, io) {
  if (args.length > 0) {
    io.stderr.write(`${usage}\n`)
    return 2
  }
  const exec = io.exec ?? promisify(execFile)
  try {
    await exec('npm', NPM_ARGS, { cwd: PLUGIN_ROOT })
  } catch (error) {
    const { stderr, message } = /** @type {Error & { stderr?: string }} */ (error)
    io.stderr.write(`${(stderr || message).trimEnd()}\n`)
    return 1
  }
  io.stdout.write('Runtime dependencies installed.\n')
  return 0
}
