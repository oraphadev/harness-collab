import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import {
  ASK_RULE,
  addAskPermission,
  addExclude,
  ProjectFileError,
  removeAskPermission,
  removeExclude,
} from '../plugin/src/project-files.js'
import { SYNC_LIMIT } from './support/node.js'

const LINE = '.claude/harness-collab.local.json'
const env = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }

/** @type {string} */
let base
/** @type {string} */
let root
/** @type {string} */
let settings

/**
 * @param {string} cwd
 * @param {string[]} args
 */
function git(cwd, ...args) {
  const identity = ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false']
  execFileSync('git', [...identity, ...args], { cwd, env, stdio: 'pipe', ...SYNC_LIMIT })
}

const read = () => readFileSync(settings, 'utf8')

/** @param {string} content */
function seed(content) {
  mkdirSync(join(root, '.claude'), { recursive: true })
  writeFileSync(settings, content)
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'hc-project-')))
  root = join(base, 'harness')
  mkdirSync(root)
  settings = join(root, '.claude', 'settings.local.json')
})

afterEach(() => rmSync(base, { recursive: true, force: true }))

test('adds the rule to an absent file and reports created and added', () => {
  assert.equal(ASK_RULE, 'Bash(harness-collab ask *)')
  assert.deepEqual(addAskPermission(root), { created: true, added: true })
  assert.deepEqual(JSON.parse(read()).permissions.allow, ['Bash(harness-collab ask *)'])
  assert.ok(read().endsWith('}\n'))
})

test('preserves existing keys and rules, and does not duplicate the rule', () => {
  seed('{"model":"x","permissions":{"deny":["Read(.env)"],"allow":["Bash(ls)"]},"env":{"A":"1"}}')
  chmodSync(settings, 0o600)
  assert.deepEqual(addAskPermission(root), { created: false, added: true })
  assert.deepEqual(addAskPermission(root), { created: false, added: false })
  const expected = {
    model: 'x',
    permissions: { deny: ['Read(.env)'], allow: ['Bash(ls)', ASK_RULE] },
    env: { A: '1' },
  }
  // The file had no final newline, so it gets none.
  assert.equal(read(), JSON.stringify(expected, null, 2))
  assert.equal(statSync(settings).mode & 0o777, 0o600)
})

test('a rewrite keeps the indentation and the final newline, or their absence', () => {
  const settingsWith = (/** @type {string[]} */ ...allow) => ({ permissions: { allow }, env: { A: '1' } })
  for (const indent of ['    ', '\t', '  ']) {
    for (const end of ['', '\n']) {
      const before = `${JSON.stringify(settingsWith('Bash(ls)'), null, indent)}${end}`
      seed(before)
      addAskPermission(root)
      assert.equal(read(), `${JSON.stringify(settingsWith('Bash(ls)', ASK_RULE), null, indent)}${end}`)
      removeAskPermission(root, { deleteIfCreated: false })
      assert.equal(read(), before)
    }
  }
})

test('invalid JSON is left untouched and raises ProjectFileError', () => {
  const bad = [
    '{ "a": ',
    '',
    '[]',
    '{"permissions":[]}',
    '{"permissions":null}',
    '{"permissions":{"allow":"Bash(ls)"}}',
  ]
  for (const content of bad) {
    seed(content)
    assert.throws(
      () => addAskPermission(root),
      (error) => error instanceof ProjectFileError && error.message.includes(settings),
    )
    assert.equal(read(), content)
    removeAskPermission(root, { deleteIfCreated: true })
    assert.equal(read(), content)
  }
})

test('remove deletes only our rule; with deleteIfCreated and nothing else left, deletes the file', () => {
  seed(JSON.stringify({ permissions: { allow: ['Bash(ls)', ASK_RULE] } }))
  removeAskPermission(root, { deleteIfCreated: true })
  assert.deepEqual(JSON.parse(read()), { permissions: { allow: ['Bash(ls)'] } })

  rmSync(settings)
  addAskPermission(root)
  removeAskPermission(root, { deleteIfCreated: true })
  assert.ok(!existsSync(settings))
})

test('remove drops emptied containers but keeps a file it did not create', () => {
  addAskPermission(root)
  removeAskPermission(root, { deleteIfCreated: false })
  assert.equal(read(), '{}\n')

  seed(JSON.stringify({ permissions: { allow: [ASK_RULE], deny: ['x'] } }))
  removeAskPermission(root, { deleteIfCreated: true })
  assert.deepEqual(JSON.parse(read()), { permissions: { deny: ['x'] } })
})

test('remove without our rule does not rewrite the file, and an absent file stays absent', () => {
  removeAskPermission(root, { deleteIfCreated: true })
  assert.ok(!existsSync(join(root, '.claude')))
  const content = '{"permissions":{"allow":[]}}'
  seed(content)
  removeAskPermission(root, { deleteIfCreated: true })
  assert.equal(read(), content)
})

test('a symlinked settings file stays a symlink', () => {
  const target = join(base, 'shared.json')
  writeFileSync(target, '{}')
  mkdirSync(join(root, '.claude'))
  symlinkSync(target, settings)
  addAskPermission(root)
  assert.ok(lstatSync(settings).isSymbolicLink())
  assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')).permissions.allow, [ASK_RULE])
})

test('a dangling settings link is refused and left as it was', () => {
  const target = join(base, 'not-checked-out.json')
  mkdirSync(join(root, '.claude'))
  symlinkSync(target, settings)
  assert.throws(
    () => addAskPermission(root),
    (error) => error instanceof ProjectFileError && error.message.includes(`${settings} is a broken symbolic link`),
  )
  removeAskPermission(root, { deleteIfCreated: true })
  assert.equal(readlinkSync(settings), target)
  assert.ok(!existsSync(target))
  assert.deepEqual(readdirSync(join(root, '.claude')), ['settings.local.json'])
})

test('a dangling info/exclude link is refused and left as it was', () => {
  git(root, 'init', '-q')
  const exclude = join(root, '.git', 'info', 'exclude')
  const target = join(base, 'not-checked-out')
  rmSync(exclude, { force: true })
  mkdirSync(join(root, '.git', 'info'), { recursive: true })
  symlinkSync(target, exclude)
  assert.throws(
    () => addExclude(root, env),
    (error) => error instanceof ProjectFileError && error.message.includes(`${exclude} is a broken symbolic link`),
  )
  removeExclude(root, env)
  assert.equal(readlinkSync(exclude), target)
  assert.ok(!existsSync(target))
})

test('deleteIfCreated empties the target of a working link and keeps the link', () => {
  const target = join(base, 'shared.json')
  writeFileSync(target, '{}')
  mkdirSync(join(root, '.claude'))
  symlinkSync(target, settings)
  addAskPermission(root)
  removeAskPermission(root, { deleteIfCreated: true })
  assert.equal(readlinkSync(settings), target)
  assert.equal(readFileSync(target, 'utf8'), '{}')
  removeAskPermission(root, { deleteIfCreated: true })
  assert.equal(readlinkSync(settings), target)
})

test('exclude line is added once, in the common git dir even from a worktree, and removed cleanly', () => {
  git(root, 'init', '-q')
  git(root, 'commit', '-q', '--allow-empty', '-m', 'initial')
  const worktree = join(base, 'worktree')
  git(root, 'worktree', 'add', '-q', worktree)
  const exclude = join(root, '.git', 'info', 'exclude')
  writeFileSync(exclude, '# mine\n*.log\n')

  addExclude(worktree, env)
  addExclude(root, env)
  assert.equal(readFileSync(exclude, 'utf8'), `# mine\n*.log\n${LINE}\n`)
  removeExclude(worktree, env)
  assert.equal(readFileSync(exclude, 'utf8'), '# mine\n*.log\n')
})

test('a missing info/exclude is created, and removing from a missing one does nothing', () => {
  git(root, 'init', '-q')
  const info = join(root, '.git', 'info')
  rmSync(info, { recursive: true, force: true })
  removeExclude(root, env)
  assert.ok(!existsSync(info))
  addExclude(root, env)
  assert.equal(readFileSync(join(info, 'exclude'), 'utf8'), `${LINE}\n`)
})

test('a last line without a newline is terminated before appending', () => {
  git(root, 'init', '-q')
  const exclude = join(root, '.git', 'info', 'exclude')
  writeFileSync(exclude, '*.log')
  addExclude(root, env)
  assert.equal(readFileSync(exclude, 'utf8'), `*.log\n${LINE}\n`)
})

test('addExclude says what it did, and the newline it had to insert can be taken out again', () => {
  git(root, 'init', '-q')
  const exclude = join(root, '.git', 'info', 'exclude')
  writeFileSync(exclude, '*.log')
  assert.deepEqual(addExclude(root, env), { added: true, addedSettings: false, addedLeadingNewline: true })
  assert.deepEqual(addExclude(root, env), { added: false, addedSettings: false, addedLeadingNewline: false })
  removeExclude(root, env, { dropLeadingNewline: true })
  assert.equal(readFileSync(exclude, 'utf8'), '*.log')

  writeFileSync(exclude, '*.log\n')
  assert.deepEqual(addExclude(root, env), { added: true, addedSettings: false, addedLeadingNewline: false })
})

test('the newline stays when lines were added after ours, which would otherwise be joined', () => {
  git(root, 'init', '-q')
  const exclude = join(root, '.git', 'info', 'exclude')
  writeFileSync(exclude, `*.log\n${LINE}\n*.tmp\n`)
  removeExclude(root, env, { dropLeadingNewline: true })
  assert.equal(readFileSync(exclude, 'utf8'), '*.log\n*.tmp\n')
})

test('removing leaves every other byte alone, including CRLF and non UTF-8 lines', () => {
  git(root, 'init', '-q')
  const exclude = join(root, '.git', 'info', 'exclude')
  const before = Buffer.from(`caf\xe9\r\n\n${LINE}.bak\n  ${LINE}\n`, 'latin1')
  const after = Buffer.from('tail', 'latin1')
  writeFileSync(exclude, Buffer.concat([before, Buffer.from(`${LINE}\r\n`), after]))
  addExclude(root, env)
  removeExclude(root, env)
  assert.deepEqual(readFileSync(exclude), Buffer.concat([before, after]))
})

test('both exclude functions are no-ops outside git', () => {
  const outside = { ...env, GIT_CEILING_DIRECTORIES: base }
  addExclude(root, outside)
  removeExclude(root, outside)
  assert.deepEqual(readdirSync(root), [])
})
