import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import {
  harnessKey,
  harnessStateDir,
  ignoredStateVariable,
  markerPath,
  resolveHarnessRoot,
  socketPath,
  stateHome,
} from '../plugin/src/paths.js'
import { SYNC_LIMIT } from './support/node.js'

/** @type {string} */
let base
/** @type {string} */
let mainDir
/** @type {string} */
let worktreeDir
/** @type {string} */
let dirWithSpaces
/** @type {string} */
let plainDir
/** @type {string} */
let submoduleDir
/** @type {string} */
let separateDir

/**
 * Runs git isolated from the machine's configuration and from any ambient repository.
 * @param {string} cwd
 * @param {string[]} args
 */
function git(cwd, ...args) {
  const identity = ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false']
  const env = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  execFileSync('git', [...identity, ...args], { cwd, env, stdio: 'pipe', ...SYNC_LIMIT })
}

before(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'hc-paths-')))
  mainDir = join(base, 'main')
  worktreeDir = join(base, 'worktree')
  dirWithSpaces = join(base, 'dir with spaces')
  plainDir = join(base, 'plain')
  for (const dir of [join(mainDir, 'a', 'b'), dirWithSpaces, plainDir]) mkdirSync(dir, { recursive: true })
  git(mainDir, 'init', '-q')
  git(mainDir, 'commit', '-q', '--allow-empty', '-m', 'initial')
  git(mainDir, 'worktree', 'add', '-q', worktreeDir)
  git(dirWithSpaces, 'init', '-q')

  const superDir = join(base, 'super')
  submoduleDir = join(superDir, 'sub')
  git(base, 'init', '-q', superDir)
  git(superDir, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', mainDir, 'sub')
  mkdirSync(join(submoduleDir, 'a'))

  separateDir = join(base, 'separate')
  git(base, 'init', '-q', '--separate-git-dir', join(base, 'separate.git'), separateDir)
  git(separateDir, 'commit', '-q', '--allow-empty', '-m', 'initial')
  mkdirSync(join(separateDir, 'a'))
})

after(() => rmSync(base, { recursive: true, force: true }))

test('worktree and subdirectory resolve to the main checkout', () => {
  assert.equal(resolveHarnessRoot(worktreeDir), mainDir)
  assert.equal(resolveHarnessRoot(join(mainDir, 'a', 'b')), mainDir)
  assert.equal(harnessKey(resolveHarnessRoot(worktreeDir)), harnessKey(mainDir))
})

test('path with spaces resolves and yields a 16 hex char key', () => {
  assert.equal(resolveHarnessRoot(dirWithSpaces), dirWithSpaces)
  assert.match(harnessKey(resolveHarnessRoot(dirWithSpaces)), /^[0-9a-f]{16}$/)
})

test('a submodule and its subdirectories resolve to the submodule working directory', () => {
  assert.equal(resolveHarnessRoot(submoduleDir), submoduleDir)
  assert.equal(resolveHarnessRoot(join(submoduleDir, 'a')), submoduleDir)
})

test('a linked worktree of a submodule resolves to the submodule working directory', () => {
  const linked = join(base, 'submodule-worktree')
  git(submoduleDir, 'worktree', 'add', '-q', linked)
  assert.equal(resolveHarnessRoot(linked), submoduleDir)
})

test('a repository with a separate git dir resolves to its working directory', () => {
  assert.equal(resolveHarnessRoot(separateDir), separateDir)
  assert.equal(resolveHarnessRoot(join(separateDir, 'a')), separateDir)
})

test('a linked worktree without a discoverable main checkout resolves to the cwd', () => {
  const bareDir = join(base, 'bare.git')
  git(base, 'clone', '-q', '--bare', mainDir, bareDir)
  for (const [repo, name] of [
    [bareDir, 'bare-worktree'],
    [separateDir, 'separate-worktree'],
  ]) {
    const linked = join(base, name)
    git(repo, 'worktree', 'add', '-q', linked)
    assert.equal(resolveHarnessRoot(linked), linked)
  }
})

test('a bare repository resolves to the cwd', () => {
  const bareDir = join(base, 'other-bare.git')
  git(base, 'init', '-q', '--bare', bareDir)
  assert.equal(resolveHarnessRoot(bareDir), bareDir)
})

test('harnessKey is the start of the SHA-256 of the root', () => {
  assert.equal(harnessKey('/srv/demo'), createHash('sha256').update('/srv/demo').digest('hex').slice(0, 16))
})

test('outside git the root is the cwd itself', () => assert.equal(resolveHarnessRoot(plainDir), plainDir))

test('a symlinked cwd resolves to the real path', () => {
  const link = join(base, 'link')
  symlinkSync(plainDir, link)
  assert.equal(resolveHarnessRoot(link), plainDir)
})

test('without a git binary the root is the cwd itself', () => {
  assert.equal(resolveHarnessRoot(join(mainDir, 'a'), { PATH: plainDir }), join(mainDir, 'a'))
})

test('ambient git variables do not redirect the root', () => {
  const env = { ...process.env, GIT_DIR: join(dirWithSpaces, '.git'), GIT_COMMON_DIR: join(dirWithSpaces, '.git') }
  assert.equal(resolveHarnessRoot(worktreeDir, env), mainDir)
})

test('stateHome precedence: HARNESS_COLLAB_HOME, XDG_CONFIG_HOME, ~/.config', () => {
  assert.equal(stateHome({ HARNESS_COLLAB_HOME: '/x', XDG_CONFIG_HOME: '/c', HOME: '/h' }), '/x')
  assert.equal(stateHome({ HARNESS_COLLAB_HOME: '/x' }), '/x')
  assert.equal(stateHome({ XDG_CONFIG_HOME: '/c' }), '/c/harness-collab')
  assert.equal(stateHome({ HOME: '/h' }), '/h/.config/harness-collab')
  assert.equal(stateHome({}), join(homedir(), '.config', 'harness-collab'))
})

test('a state location that is not absolute counts as unset', () => {
  assert.equal(stateHome({ HARNESS_COLLAB_HOME: 'x', XDG_CONFIG_HOME: '/c' }), '/c/harness-collab')
  assert.equal(stateHome({ HARNESS_COLLAB_HOME: './x', XDG_CONFIG_HOME: 'c', HOME: '/h' }), '/h/.config/harness-collab')
  assert.equal(stateHome({ HARNESS_COLLAB_HOME: '~/x', HOME: '/h' }), '/h/.config/harness-collab')
  assert.equal(ignoredStateVariable({ HARNESS_COLLAB_HOME: 'x', XDG_CONFIG_HOME: 'c' }), 'HARNESS_COLLAB_HOME')
  assert.equal(ignoredStateVariable({ XDG_CONFIG_HOME: 'c' }), 'XDG_CONFIG_HOME')
  for (const env of [{}, { HARNESS_COLLAB_HOME: '' }, { HARNESS_COLLAB_HOME: '/x', XDG_CONFIG_HOME: 'c' }]) {
    assert.equal(ignoredStateVariable(env), null)
  }
})

test('state directory and marker paths', () => {
  assert.equal(harnessStateDir('0123456789abcdef', { HARNESS_COLLAB_HOME: '/x' }), '/x/harnesses/0123456789abcdef')
  assert.equal(markerPath('/srv/demo'), '/srv/demo/.claude/harness-collab.local.json')
})

test('socket path lives under the state home', () => {
  assert.equal(socketPath('0123456789abcdef', { HARNESS_COLLAB_HOME: '/x' }), '/x/run/0123456789abcdef.sock')
  assert.equal(socketPath('0123456789abcdef', { HOME: '/h' }), '/h/.config/harness-collab/run/0123456789abcdef.sock')
})

test('socket path stays under 100 bytes', () => assert.ok(Buffer.byteLength(socketPath('0123456789abcdef')) < 100))

test('socket path falls back to /tmp when the state home would make it too long', () => {
  const key = '0123456789abcdef'
  const suffix = `/run/${key}.sock`
  const longest = `/${'h'.repeat(98 - suffix.length)}`
  const fallback = `/tmp/harness-collab-${process.getuid?.()}/${key}.sock`
  assert.equal(socketPath(key, { HARNESS_COLLAB_HOME: longest }), `${longest}${suffix}`)
  assert.equal(socketPath(key, { HARNESS_COLLAB_HOME: `${longest}h` }), fallback)
})

test('socket path does not depend on TMPDIR', () => {
  for (const home of ['/x', `/${'h'.repeat(120)}`]) {
    const at = (/** @type {string} */ TMPDIR) => socketPath('0123456789abcdef', { HARNESS_COLLAB_HOME: home, TMPDIR })
    assert.equal(at('/one'), at('/two'))
  }
})
