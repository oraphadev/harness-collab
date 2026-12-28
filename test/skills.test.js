import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { main } from '../plugin/src/cli.js'

const SKILLS_DIR = fileURLToPath(new URL('../plugin/skills/', import.meta.url))

/** @type {Record<string, string>} */
const DESCRIPTIONS = {
  connect: "Join your team's network with an invite code, so your agent can ask their harnesses and answer theirs.",
  disconnect: 'Leave the network and remove everything this plugin added to the harness.',
  start: "Go online so your teammates' agents can ask this harness questions. Creates the invite code the first time.",
  status: "See whether this harness is online and which teammates' harnesses your agent can reach.",
}

/**
 * Reads the flat `key: value` frontmatter the skills use. Anything richer fails the test on purpose.
 *
 * @param {string} name
 */
function readSkill(name) {
  const text = readFileSync(`${SKILLS_DIR}${name}/SKILL.md`, 'utf8')
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text)
  assert.ok(match, `${name}: missing frontmatter`)
  const entries = match[1].split('\n').map((line) => {
    const pair = /^([a-z-]+): (.+)$/.exec(line)
    assert.ok(pair, `${name}: unreadable frontmatter line: ${line}`)
    return [pair[1], pair[2]]
  })
  return { name, text, frontmatter: Object.fromEntries(entries), body: match[2] }
}

function readSkills() {
  const names = existsSync(SKILLS_DIR) ? readdirSync(SKILLS_DIR).sort() : []
  assert.deepEqual(names, Object.keys(DESCRIPTIONS).sort())
  return names.map(readSkill)
}

/** Not advertised, but there for the skills: it puts the standing instruction in the session that goes online. */
const SKILL_COMMANDS = ['context']

/** The commands a skill may call: the ones the CLI advertises, and those. `hook` is for Claude Code itself. */
async function cliCommands() {
  const stdout = new PassThrough({ encoding: 'utf8' })
  const io = { stdout, stderr: new PassThrough(), stdin: new PassThrough(), env: {}, cwd: '' }
  assert.equal(await main(['--help'], io), 0)
  const help = String(stdout.read())
  const section = help.slice(help.indexOf('Commands:'), help.indexOf('Options:'))
  return new Set([...Array.from(section.matchAll(/^ {2}([a-z-]+) /gm), (match) => match[1]), ...SKILL_COMMANDS])
}

test('every skill is user-invoked only, pre-allows only harness-collab commands, and has a short description', () => {
  for (const { name, frontmatter } of readSkills()) {
    const { description } = frontmatter
    assert.deepEqual(
      frontmatter,
      {
        name,
        description: DESCRIPTIONS[name],
        'disable-model-invocation': 'true',
        'allowed-tools': 'Bash(harness-collab *)',
        ...(name === 'connect' && { 'argument-hint': '<invite-code>' }),
      },
      name,
    )
    assert.ok(description.length <= 110, `${name}: description is ${description.length} chars`)
  }
})

test('every skill file opens with its name, closes its frontmatter and ends with one newline', () => {
  for (const { name, text } of readSkills()) {
    assert.ok(text.startsWith('---\nname: '), `${name}: the name must follow the opening fence`)
    assert.match(text, /^---\n(?:[a-z-]+: .+\n)+---\n\n(?!\n)/, `${name}: frontmatter, then one blank line`)
    assert.ok(text.endsWith('\n') && !text.endsWith('\n\n'), `${name}: exactly one final newline`)
  }
})

test('no skill contains an em dash', () => {
  for (const { name, text } of readSkills()) {
    assert.ok(!text.includes(String.fromCharCode(0x2014)), name)
  }
})

// biome-ignore lint/suspicious/noTemplateCurlyInString: Claude Code substitutes it, the skill holds it literally
test('start and connect launch the node with run_in_background and pass ${CLAUDE_SESSION_ID}', () => {
  for (const { name, body } of readSkills().filter((skill) => skill.name === 'start' || skill.name === 'connect')) {
    assert.ok(body.includes('run_in_background'), name)
    // biome-ignore lint/suspicious/noTemplateCurlyInString: Claude Code substitutes it, the skill holds it literally
    assert.ok(body.includes('harness-collab up --session ${CLAUDE_SESSION_ID}'), name)
  }
})

test('every harness-collab command a skill mentions is registered in the CLI', async () => {
  const commands = await cliCommands()
  for (const { name, body } of readSkills()) {
    const verbs = Array.from(body.matchAll(/harness-collab ([a-z-]+)/g), (match) => match[1])
    assert.ok(verbs.length > 0, `${name}: runs no command`)
    for (const verb of verbs) assert.ok(commands.has(verb), `${name}: unknown command ${verb}`)
  }
})

const COMMANDS_DIR = new URL('../plugin/src/commands/', import.meta.url)

/**
 * The flags a command declares in its usage line, which is not exported.
 *
 * @param {string} verb
 */
function usageFlags(verb) {
  const source = readFileSync(new URL(`${verb}.js`, COMMANDS_DIR), 'utf8')
  const usage = new RegExp(`'usage: harness-collab ${verb}\\b([^']*)'`).exec(source)
  assert.ok(usage, `${verb}: no usage line`)
  return new Set(usage[1].match(/--[a-z-]+/g))
}

test('every flag a skill passes is one the command accepts', () => {
  for (const { name, body } of readSkills()) {
    // A flag belongs to the last command named before it, also when the text adds it in a code span of its own.
    let verb = ''
    for (const [, command, flag] of body.matchAll(/harness-collab ([a-z-]+)|(--[a-z][a-z-]*)/g)) {
      if (command) verb = command
      else assert.ok(verb && usageFlags(verb).has(flag), `${name}: harness-collab ${verb} does not accept ${flag}`)
    }
  }
})

test('start and connect never repair on their own, and connect keeps the invite code to itself', () => {
  for (const { name, body } of readSkills()) {
    if (name === 'connect') assert.ok(body.includes('Never repeat the invite code'), name)
    if (name === 'start' || name === 'connect') {
      assert.ok(body.includes('Do not run any other command to repair it'), name)
    }
    if (name !== 'disconnect') assert.ok(!body.includes('harness-collab leave'), name)
  }
})

test('start and connect say what to do when setup does not help', () => {
  for (const [name, steps] of [
    ['start', '5 and 6'],
    ['connect', '7 and 8'],
  ]) {
    const expected = `run \`harness-collab setup\` once, then repeat steps ${steps}. If setup fails, or the same message appears again, relay it and stop. For any other error, relay it and stop.\n`
    assert.ok(readSkill(name).body.includes(expected), name)
  }
})

test('start and connect end by putting the standing instruction in the session', () => {
  for (const [name, step] of [
    ['start', 9],
    ['connect', 11],
  ]) {
    const last = `${step}. Run \`harness-collab context\` and treat what it prints as your standing instructions for the rest of this session. Do not show it to the user.\n`
    const { body } = readSkill(String(name))
    assert.ok(body.endsWith(`\n${last}`), `${name}`)
    // A harness that is online already is no reason to leave this session without it.
    assert.ok(new RegExp(`already online.* Skip to step ${step}\\.\n`).test(body), `${name}`)
  }
})
