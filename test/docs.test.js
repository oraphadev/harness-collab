import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { invalidLimitMessage, LIMIT_FIELDS } from '../plugin/src/answer-limits.js'
import { main } from '../plugin/src/cli.js'
import * as config from '../plugin/src/config.js'
import { OFFLINE_NOTICE } from '../plugin/src/context.js'
import { BROKEN_LINK, REPAIR_HINT } from '../plugin/src/link.js'
import { memberLabel } from '../plugin/src/members.js'
import { MIN_NODE_LABEL, NODE_REQUIREMENT } from '../plugin/src/node-version.js'
import { ASK_RULE } from '../plugin/src/project-files.js'
import { redact } from '../plugin/src/redact.js'
import { buildResponderArgs, DEFAULT_DENY, invalidExcludes } from '../plugin/src/responder/command.js'
import { DepsLoadError } from '../plugin/src/transport/index.js'
import { SYNC_LIMIT } from './support/node.js'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const DOCS = [
  'README.md',
  'plugin/README.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'CODE_OF_CONDUCT.md',
  'CHANGELOG.md',
  'docs/architecture.md',
  'docs/cli.md',
  'docs/protocol.md',
  'docs/security.md',
  'docs/troubleshooting.md',
]
const SECTIONS = [
  'Why',
  'Quick start',
  'Before you link',
  'How it works',
  'Why not just share the notes in git?',
  'Security',
  'Cost',
  'Commands',
  'Configuration',
  'FAQ',
  'Status and limitations',
  'Troubleshooting',
  'Uninstall',
  'Documentation',
  'Contributing',
  'License',
]
/** Flags of `claude`, `npm` and `git` that the docs mention, besides those the responder is started with. */
const FOREIGN_FLAGS = new Set([
  '--marketplace',
  '--scope',
  '--plugin-dir',
  '--strict',
  '--profile',
  '--ignore-scripts',
  '--separate-git-dir',
  // An option of a skill, not of a command.
  '--max-usd-per-hour',
  ...buildResponderArgs({ prompt: '', model: '', settings: {}, addDirs: [''], maxBudgetUsd: 1 }).filter((arg) =>
    arg.startsWith('--'),
  ),
])

/** Commands that `--help` does not list, but that exist and are documented as such. */
const UNLISTED = ['context', 'hook']

const read = (/** @type {string} */ path) => readFileSync(resolve(ROOT, path), 'utf8')
const source = (/** @type {string} */ command) => read(`plugin/src/commands/${command}.js`)

/** The one string in the source of a command that a pattern captures. @param {string} command @param {RegExp} pattern */
function quotedIn(command, pattern) {
  const [, text] = pattern.exec(source(command)) ?? []
  assert.ok(text, `${command}: nothing matches ${pattern}`)
  return text
}

/** The commands the CLI advertises. */
async function cliCommands() {
  const stdout = new PassThrough({ encoding: 'utf8' })
  const io = { stdout, stderr: new PassThrough(), stdin: new PassThrough(), env: {}, cwd: '' }
  assert.equal(await main(['--help'], io), 0)
  const help = String(stdout.read())
  const section = help.slice(help.indexOf('Commands:'), help.indexOf('Options:'))
  return Array.from(section.matchAll(/^ {2}([a-z-]+) /gm), (match) => match[1])
}

/** `--help` is the one that every command has. @param {string} verb */
function flagsOf(verb) {
  const usage = new RegExp(`usage: harness-collab ${verb}\\b([^'\\n]*)`).exec(source(verb))
  assert.ok(usage, `${verb}: no usage line`)
  return new Set(['--help', ...(usage[1].match(/--[a-z-]+/g) ?? [])])
}

/** Every line of the fenced blocks, and every inline code span. @param {string} text */
function codeOf(text) {
  /** @type {string[]} */
  const code = []
  const prose = text.replace(/^```.*\n([\s\S]*?)^```$/gm, (_, block) => {
    code.push(...block.split('\n'))
    return ''
  })
  for (const [, span] of prose.matchAll(/`([^`\n]+)`/g)) code.push(span)
  return code
}

const withoutFences = (/** @type {string} */ text) => text.replace(/^```[\s\S]*?^```$/gm, '')

/** The anchors GitHub gives to the headings: a repeated one gets a number. @param {string} text */
function anchorsOf(text) {
  /** @type {Map<string, number>} */
  const seen = new Map()
  return Array.from(withoutFences(text).matchAll(/^#+ (.+)$/gm), ([, title]) => {
    const anchor = title
      .toLowerCase()
      .replace(/[^\p{L}\p{N} _-]/gu, '')
      .replaceAll(' ', '-')
    const count = seen.get(anchor) ?? 0
    seen.set(anchor, count + 1)
    return count === 0 ? anchor : `${anchor}-${count}`
  })
}

test('docs/cli.md documents every CLI command, and it and the README every skill that exists', async () => {
  const reference = read('docs/cli.md')
  for (const verb of [...(await cliCommands()), ...UNLISTED]) {
    assert.match(reference, new RegExp(`^\\| \`harness-collab ${verb}\\b`, 'm'), `no table row for ${verb}`)
  }
  for (const doc of ['README.md', 'docs/cli.md']) {
    for (const skill of readdirSync(resolve(ROOT, 'plugin/skills'))) {
      const row = new RegExp(`^\\| \`/harness-collab:${skill}\\b`, 'm')
      assert.match(read(doc), row, `${doc}: no table row for ${skill}`)
    }
  }
})

test('docs/cli.md documents every flag of every command', async () => {
  const reference = read('docs/cli.md')
  for (const verb of await cliCommands()) {
    const rows = reference.split('\n').filter((line) => line.startsWith(`| \`harness-collab ${verb}`))
    for (const flag of flagsOf(verb))
      if (flag !== '--help') assert.ok(rows.join('\n').includes(flag), `${verb} ${flag}`)
  }
})

/**
 * Fails unless the text is one well-formed XML element. Node.js has no XML parser: this one takes what SVG files use,
 * and refuses the rest.
 * @param {string} xml
 * @param {string} name
 */
function assertXml(xml, name) {
  const attribute = String.raw`\s+[\w:.-]+\s*=\s*(?:"[^"<]*"|'[^'<]*')`
  const token = new RegExp(
    String.raw`<!--(?:(?!--)[\s\S])*-->|<\?xml[^?]*\?>|<(/?)([A-Za-z_][\w:.-]*)((?:${attribute})*)\s*(/?)>|[^<]+`,
    'y',
  )
  /** @type {string[]} */
  const open = []
  let roots = 0
  let at = 0
  while (at < xml.length) {
    token.lastIndex = at
    const match = token.exec(xml)
    assert.ok(match, `${name}: not XML at: ${xml.slice(at, at + 60)}`)
    at = token.lastIndex
    const [text, closes, tag, , empty] = match
    if (!text.startsWith('<!--')) {
      assert.doesNotMatch(text, /&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);)/i, `${name}: a bare or unknown entity`)
    }
    if (tag === undefined) {
      if (!text.startsWith('<')) assert.ok(open.length > 0 || text.trim() === '', `${name}: text outside the element`)
    } else if (closes) {
      assert.equal(open.pop(), tag, `${name}: a tag closed out of order`)
    } else {
      if (open.length === 0) roots++
      if (!empty) open.push(tag)
    }
  }
  assert.deepEqual(open, [], `${name}: tags left open`)
  assert.equal(roots, 1, `${name}: not one element`)
}

test('README install commands match the manifest names', () => {
  const readme = read('README.md')
  const { name, repository } = JSON.parse(read('plugin/.claude-plugin/plugin.json'))
  const marketplace = JSON.parse(read('.claude-plugin/marketplace.json')).name
  const repo = repository.replace('https://github.com/', '')
  const lines = readme.split('\n')
  assert.ok(lines.includes(`claude plugin install ${name} --marketplace ${repo} --scope project`))
  assert.ok(lines.includes(`/plugin install ${name} --marketplace ${repo}`))
  assert.ok(lines.includes(`claude plugin uninstall ${name}@${marketplace} --scope project`))
})

test('the plugin and the marketplace describe it with the same words', () => {
  const { description } = JSON.parse(read('plugin/.claude-plugin/plugin.json'))
  const [listed] = JSON.parse(read('.claude-plugin/marketplace.json')).plugins
  assert.equal(listed.description, description)
})

test('README sections are in order', () => {
  const headings = Array.from(read('README.md').matchAll(/^## (.+)$/gm), (match) => match[1])
  assert.deepEqual(headings, SECTIONS)
})

test('no committed file contains an em dash', () => {
  const list = ['ls-files', '-z', '--cached', '--others', '--exclude-standard']
  const files = execFileSync('git', list, { cwd: ROOT, encoding: 'utf8', ...SYNC_LIMIT })
    .split('\0')
    .filter(Boolean)
  assert.ok(files.length > 0)
  for (const file of files) {
    // Listed until its deletion is committed.
    if (!existsSync(resolve(ROOT, file))) continue
    const text = read(file)
    if (text.includes('\0')) continue
    assert.ok(!text.includes(String.fromCharCode(0x2014)), file)
  }
})

test('every page of docs/ is checked here', () => {
  const pages = readdirSync(resolve(ROOT, 'docs')).filter((name) => name.endsWith('.md'))
  for (const name of pages) assert.ok(DOCS.includes(`docs/${name}`), name)
})

/** What the links and images of a page point at. @param {string} text */
function targetsOf(text) {
  const prose = withoutFences(text)
  return [
    // Inline, with or without a title.
    ...prose.matchAll(/\]\(([^)\s]+)(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\)/g),
    // A reference-style definition, which is not a footnote.
    ...prose.matchAll(/^ {0,3}\[[^\]^][^\]]*\]:[ \t]*<?([^\s>]+)/gm),
    ...prose.matchAll(/<[a-z]+\s[^>]*?\b(?:src|srcset|href)="([^"\s]+)/g),
  ].map(([, target]) => target)
}

/** A URL of this form is a file of this repository, and is checked as one. */
const REPOSITORY = 'https://github.com/oraphadev/harness-collab/blob/main/'

/**
 * The targets of a page that lead nowhere: no such file, or no such heading in it. Another site is not looked at.
 * @param {string} doc
 * @param {string} text
 */
function brokenLinks(doc, text) {
  return targetsOf(text).filter((target) => {
    const own = target.startsWith(REPOSITORY)
    if (!own && /^https?:/.test(target)) return false
    const [path, anchor] = (own ? target.slice(REPOSITORY.length) : target).split('#')
    // Such a URL starts at the root of the repository, wherever the page is.
    const file = path ? resolve(ROOT, own ? '.' : dirname(doc), path) : resolve(ROOT, doc)
    if (!existsSync(file)) return true
    return anchor !== undefined && anchor !== '' && !anchorsOf(readFileSync(file, 'utf8')).includes(anchor)
  })
}

test('every relative link and image in the docs resolves to a file, and every anchor to a heading', () => {
  for (const doc of DOCS) assert.deepEqual(brokenLinks(doc, read(doc)), [], doc)
})

test('the link check sees a link with a title', () => {
  const text = `[a](docs/nope.md "title") [b](docs/nah.md 'title') [c](docs/cli.md "title")`
  assert.deepEqual(brokenLinks('README.md', text), ['docs/nope.md', 'docs/nah.md'])
})

test('the link check sees a reference-style definition', () => {
  const text = '[a]: docs/nope.md\n  [b]: <docs/nah.md> "title"\n[c]: docs/cli.md#exit-codes\n[^1]: A footnote.\n'
  assert.deepEqual(brokenLinks('README.md', text), ['docs/nope.md', 'docs/nah.md'])
})

test('the link check follows an absolute URL into this repository', () => {
  const broken = [`${REPOSITORY}docs/nope.md`, `${REPOSITORY}docs/cli.md#nope`]
  const good = [`${REPOSITORY}docs/cli.md`, `${REPOSITORY}docs/cli.md#exit-codes`, 'https://example.com/nope.md']
  // From a page in docs/, so that the path is not taken as relative to it.
  const text = [...broken, ...good].map((url) => `[x](${url})`).join(' ')
  assert.deepEqual(brokenLinks('docs/security.md', text), broken)
})

test('the README shows its images from the repository', () => {
  const images = Array.from(read('README.md').matchAll(/\b(?:src|srcset)="([^"]+)"/g), ([, path]) => path)
  for (const name of ['logo-light.svg', 'logo-dark.svg', 'demo.svg']) {
    assert.ok(images.includes(`docs/assets/${name}`), name)
  }
  for (const path of images) assert.ok(existsSync(resolve(ROOT, path)), path)
})

test('the SVG images are well formed, run nothing and load nothing', () => {
  const names = readdirSync(resolve(ROOT, 'docs/assets')).filter((name) => name.endsWith('.svg'))
  assert.ok(names.length >= 3)
  for (const name of names) {
    const svg = read(`docs/assets/${name}`)
    assert.doesNotMatch(svg, /<script|foreignObject|\son[a-z]+\s*=|@import|<!DOCTYPE|<!ENTITY/i, name)
    // Only references inside the same file.
    for (const [, target] of svg.matchAll(/\bhref\s*=\s*["']([^"']*)/gi))
      assert.match(target, /^#/, `${name}: ${target}`)
    for (const [, target] of svg.matchAll(/url\(\s*["']?([^)"']*)/gi)) assert.match(target, /^#/, `${name}: ${target}`)
    assertXml(svg, name)
  }
  for (const broken of [
    '<a><b></a></b>',
    '<a>',
    '<a b=c/>',
    '<a>&nope;</a>',
    '<a>1 & 2</a>',
    '<a/><b/>',
    '<a b="<"/>',
  ]) {
    assert.throws(() => assertXml(broken, broken), assert.AssertionError, broken)
  }
})

test('the README gives no amount of money', () => {
  assert.doesNotMatch(read('README.md'), /\d\s?USD|\$\d/)
})

test('the README shows a peer as status prints it', () => {
  const bob = { name: 'Bob', publicKey: '', fingerprint: '', firstSeen: '', lastSeen: '' }
  const label = memberLabel('ab'.repeat(32), bob).replace(/\[.+\]/, '[9c41-07de]')
  const suffix = quotedIn('status', /`( \(new member since )\$\{day\}\)`/)
  const [excerpt] = /^ {2}peers online \(1\):\n {4}- .+$/m.exec(read('README.md')) ?? []
  assert.ok(excerpt?.startsWith(`  peers online (1):\n    - ${label}${suffix}`), excerpt)
})

test('CHANGELOG top entry matches the plugin.json version', () => {
  const { version } = JSON.parse(read('plugin/.claude-plugin/plugin.json'))
  const [, top] = /^## \[(\d[^\]]*)\] - \d{4}-\d{2}-\d{2}$/m.exec(read('CHANGELOG.md')) ?? []
  assert.equal(top, version)
})

test('every harness-collab command and every flag in the docs exists', async () => {
  const commands = [...(await cliCommands()), ...UNLISTED]
  for (const doc of DOCS) {
    const text = read(doc)
    for (const code of codeOf(text)) {
      // A message, not a command.
      if (code === `harness-collab needs Node.js ${NODE_REQUIREMENT}`) continue
      for (const [, verb, rest] of code.matchAll(/harness-collab ([a-z]+)((?:(?!harness-collab ).)*)/g)) {
        assert.ok(commands.includes(verb), `${doc}: unknown command in: ${code}`)
        for (const flag of rest.match(/--[a-z][a-z-]*/g) ?? []) {
          assert.ok(flagsOf(verb).has(flag), `${doc}: ${verb} does not accept ${flag}`)
        }
      }
    }
    const known = new Set([...FOREIGN_FLAGS, '--help', '--version', ...commands.flatMap((verb) => [...flagsOf(verb)])])
    for (const [flag] of text.matchAll(/(?<![\w-])--[a-z][a-z-]*/g)) {
      assert.ok(known.has(flag), `${doc}: unknown flag ${flag}`)
    }
  }
})

test('the limits quoted in the docs are the ones in config.js', () => {
  const table = Array.from(read('docs/protocol.md').matchAll(/^\| `([A-Z_]+)` \| ([\d,.]+) /gm))
  assert.ok(table.length >= 10, `only ${table.length} constants in the table`)
  const names = table.map(([, name]) => name)
  for (const name of Object.keys(config).filter((key) =>
    /^(?:RESPONDER_MAX|RESPONDER_ESTIMATED|REFUSALS|NEW_MEMBER|MEMBER|MEMBERS|ASK_OUTPUT)_/.test(key),
  )) {
    assert.ok(names.includes(name), `${name} is not in the table`)
  }
  for (const [, name, value] of table) {
    assert.equal(Number(value.replaceAll(',', '')), /** @type {Record<string, unknown>} */ (config)[name], name)
  }

  const prose = DOCS.map(read).join('\n')
  /** @type {[RegExp, number][]} */
  const quoted = [
    [/more than ([\d,]+) messages within 10 seconds/g, config.FLOOD_MAX_MESSAGES],
    [/after ([\d,]+) refusals/g, config.REFUSALS_BEFORE_DROP],
    [/[Uu]p to ([\d,]+) more questions wait/g, config.RESPONDER_MAX_QUEUED],
    [/at most ([\d,]+) ms, for the answers/g, config.ASK_TIMEOUT_MAX_MS],
    [/counts as ([\d.]+) USD/g, config.RESPONDER_ESTIMATED_COST_USD],
    [/how long it waits, ([\d,]+) seconds by default/g, config.CONNECT_WAIT_MS / 1000],
    [/questions over ([\d,]+) characters/g, config.QUESTION_MAX_CHARS],
    [/answers are cut at ([\d,]+) characters/g, config.ANSWER_MAX_CHARS],
    [/([\d,]+) characters of answers/g, config.ASK_OUTPUT_MAX_CHARS],
    [/limited to ([\d,]+) characters in total/g, config.ASK_OUTPUT_MAX_CHARS],
    [/It holds up to ([\d,]+):/g, config.MEMBERS_MAX],
  ]
  for (const [pattern, value] of quoted) {
    const found = Array.from(prose.matchAll(pattern), (match) => Number(match[1].replaceAll(',', '')))
    assert.ok(found.length > 0, `nothing matches ${pattern}`)
    for (const number of found) assert.equal(number, value, String(pattern))
  }
})

test('the documented deny list is the default one', () => {
  for (const doc of ['README.md', 'docs/security.md']) {
    const text = read(doc)
    for (const pattern of DEFAULT_DENY) assert.ok(text.includes(`\`${pattern}\``), `${doc}: ${pattern}`)
  }
})

test('troubleshooting quotes what every command says on an old Node.js', () => {
  const [, start] = /`(harness-collab needs [^(]+) \(this is/.exec(read('plugin/src/node-version.js')) ?? []
  // biome-ignore lint/suspicious/noTemplateCurlyInString: it is how the source writes the requirement
  const line = start.replace('${NODE_REQUIREMENT}', NODE_REQUIREMENT)
  assert.ok(read('docs/troubleshooting.md').includes(`\n### \`${line}\`\n`), line)
  for (const doc of ['README.md', 'plugin/README.md', 'CONTRIBUTING.md', 'CHANGELOG.md']) {
    assert.ok(read(doc).includes(`Node.js ${MIN_NODE_LABEL} or later`), doc)
  }
})

test('troubleshooting has an entry per doctor check and per notice of ask', () => {
  const text = read('docs/troubleshooting.md')
  const checks = Array.from(source('doctor').matchAll(/^ {2}\['([a-z-]+)', check/gm), (match) => match[1])
  assert.equal(checks.length, 9)
  for (const check of checks) assert.ok(text.includes(`\n### \`${check}\`\n`), check)

  const notices = Array.from(source('ask').matchAll(/^const [A-Z_]+ = ['`](harness-collab: .+)['`]$/gm), (match) =>
    // biome-ignore lint/suspicious/noTemplateCurlyInString: it is how the source writes the limit
    match[1].replace('${QUESTION_MAX_CHARS}', String(config.QUESTION_MAX_CHARS)),
  )
  assert.equal(notices.length, 6)
  notices.push(quotedIn('ask', /const LOOKS_LIKE_OPTION = '(.+)'/))
  for (const notice of notices) assert.ok(text.includes(`\n### \`${notice}\`\n`), notice)
})

test('troubleshooting quotes the notices that ask puts around the answers', () => {
  const text = read('docs/troubleshooting.md')
  const notice = quotedIn('ask', /`(\(harness-collab: \$\{count\} [^`]+)`/).replace(/\$\{count\}/, '1')
  const limit = String(config.QUESTION_MAX_CHARS)
  const shortened = quotedIn('ask', /const SHORTENED = `([^`]+)`/).replace(/\$\{QUESTION_MAX_CHARS\}/, limit)
  const omitted = quotedIn('ask', /`(\(harness-collab: \$\{count\} more [^`]+)`/).replace(/\$\{count\}/, '1')
  const cut = quotedIn('ask', /const CUT = '([^']+)'/)
  for (const line of [notice, shortened, omitted, cut]) assert.ok(text.includes(`\n### \`${line}\`\n`), line)
})

test('troubleshooting quotes the warning of status and the fixes of the doctor', () => {
  const text = read('docs/troubleshooting.md')
  const warning = quotedIn('status', /`(exclude entry [^`]+)`/).replace(/\$\{entry\}/, '1')
  assert.ok(text.includes(`\n### \`${warning}\`\n`), warning)
  const estimated = quotedIn('status', /const ESTIMATED = ' ([^']+)'/)
  const detail = quotedIn('doctor', /`(exclude entry [^`]+)`/).replace(/\$\{invalid\}/, '1')
  const rule = quotedIn('doctor', /const fix = `(add [^`]+)`/).replace(/\$\{ASK_RULE\}/, ASK_RULE)
  for (const quote of [detail, quotedIn('doctor', /const EXCLUDE_FIX =\s+'([^']+)'/), rule, estimated]) {
    assert.ok(text.includes(`\`${quote}\``), quote)
  }
})

test('the docs quote the offline notice, and what is said about a limit that cannot be used', () => {
  const text = read('docs/troubleshooting.md')
  assert.ok(text.includes(`\`${OFFLINE_NOTICE}\``))
  assert.ok(read('docs/architecture.md').includes(`\n${OFFLINE_NOTICE}\n`))
  const declining = quotedIn('status', /`\$\{[^`]*invalidLimitMessage\(field\)\}(; [^`]+)`/)
  for (const field of /** @type {const} */ (['maxUsdPerHour', 'maxConcurrentAnswers'])) {
    const problem = invalidLimitMessage(field)
    assert.ok(text.includes(`\n### \`${problem}${declining}\`\n`), problem)
    assert.ok(text.includes(`\n- \`${problem}\``), problem)
  }
  assert.ok(text.includes(`\`${quotedIn('doctor', /const SPEND_LIMIT_FIX = '([^']+)'/)}\``))
  const fix = quotedIn('doctor', /`(edit "\$\{field\}" in [^`]+)`/).replace(/\$\{field\}/, 'maxConcurrentAnswers')
  assert.ok(text.includes(`\`${fix}\``), fix)
  assert.ok(
    text.includes(
      `\n### \`${quotedIn('limit', /`(the limit must be [^,]+),/)
        .replace(/\$\{MIN_USD_PER_HOUR\}/, '0.01')
        .replace(/\$\{MAX_USD_PER_HOUR\}/, '10000')}\`\n`,
    ),
  )
})

test('every limit and its highest value is in the docs, and nobody is told that there is one by default', () => {
  for (const field of LIMIT_FIELDS) {
    for (const doc of ['README.md', 'docs/cli.md']) assert.match(read(doc), new RegExp(`^\\| \`${field}\` \\| `, 'm'))
    assert.ok(read('docs/protocol.md').includes(`| \`${field}\` | `), field)
    const [, max] = / from 1 to (\d+)$/.exec(invalidLimitMessage(field)) ?? []
    if (max === undefined) continue
    assert.match(read('docs/cli.md'), new RegExp(`^\\| \`${field}\` \\| .* from 1 to ${max}\\.`, 'm'))
    assert.match(read('docs/troubleshooting.md'), new RegExp(`\`${field}\` [^\`]*from 1 to ${max}\\b`))
  }
  const [, before] = /^## Before you link\n([\s\S]*?)^## /m.exec(read('README.md')) ?? []
  assert.ok(before?.includes('By default, nothing limits what members can make your machine answer'))
  assert.ok(read('docs/security.md').includes('By default, nothing limits what members can make your machine do.'))
  for (const field of ['maxConcurrentAnswers', 'maxAnswerSeconds']) {
    assert.ok(read('docs/security.md').includes(`\n- \`${field}\`, `), field)
  }
})

test('the README says that nothing limits spending by default, and every way to set a limit', () => {
  const [, cost] = /^## Cost\n([\s\S]*?)^## /m.exec(read('README.md')) ?? []
  for (const text of [
    'no spending limit unless you set one',
    '/harness-collab:connect --max-usd-per-hour',
    'harness-collab limit',
    '`maxUsdPerHour`',
  ]) {
    assert.ok(cost?.includes(text), text)
  }
})

test('troubleshooting quotes what is said about a broken link, a library that does not load and an ignored variable', () => {
  const text = read('docs/troubleshooting.md')
  const [failed] = new DepsLoadError(new Error('x')).message.split(' (')
  for (const title of [BROKEN_LINK, failed]) assert.ok(text.includes(`\n### \`${title}\`\n`), title)
  assert.ok(text.includes(`(not everything could be undone. ${REPAIR_HINT})`))
  const ignored = quotedIn('doctor', /\$\{ignored\} (is not an absolute path, so it is ignored)/)
  const skipped = quotedIn('doctor', /`(skipped: the network library failed to load) /)
  for (const quote of [ignored, skipped]) assert.ok(text.includes(`\n- \`${quote}\`: `), quote)
})

test('the protocol documents the infos that keys are derived with', () => {
  const infos = Array.from(
    read('plugin/src/invite.js').matchAll(/derive\(secret, '([a-z-]+)'\)/g),
    ([, purpose]) => purpose,
  )
  assert.deepEqual(infos, ['topic', 'auth', 'probe-topic', 'probe-auth'])
  for (const purpose of infos) assert.ok(read('docs/protocol.md').includes(`\`harness-collab/v1/${purpose}\``), purpose)
})

test('the exclude patterns that the docs suggest can be applied, and the ones they rule out cannot', () => {
  for (const doc of ['README.md', 'docs/cli.md']) {
    const [, list] = /^\| `exclude` \| .*`(\[.+\])`/m.exec(read(doc)) ?? []
    assert.ok(list, doc)
    assert.deepEqual(invalidExcludes(JSON.parse(list)), [], doc)
  }
  const rule = 'no leading `/` or `~`, no `.` or `..` segments, no `//`, no parentheses'
  assert.ok(read('docs/cli.md').includes(rule))
  assert.deepEqual(invalidExcludes(['/a', '~/a', 'a/./b', 'a/../b', 'a//b', 'a(b)']), [1, 2, 3, 4, 5, 6])
})

test('troubleshooting has an entry per warning of leave', () => {
  const warnings = Array.from(source('leave').matchAll(/\b(?:failed|unchecked): '([^']+)'/g), (match) => match[1])
  assert.equal(warnings.length, 6)
  const text = read('docs/troubleshooting.md')
  for (const warning of warnings) assert.ok(text.includes(`\n- \`${warning}\`: `), warning)
})

test('the protocol documents how a member leaves for good', () => {
  assert.match(read('docs/protocol.md'), /^\| `bye` \| `left` \(optional\) \| .*`left: true`/m)
})

test('what the docs say passes the filter does pass, and what they say is removed is', () => {
  const security = read('docs/security.md')
  const [, passes] = /^Among what passes:\n\n((?:- .+\n)+)/m.exec(security) ?? []
  const [, intact] = /^It leaves alone (.+)$/m.exec(security) ?? []
  assert.ok(passes && intact)
  const examples = Array.from(`${passes}${intact}`.matchAll(/`([^`]+)`/g), (match) => match[1])
  assert.ok(examples.length >= 9, `only ${examples.length} examples`)
  for (const example of examples) assert.equal(redact(example).text, example)
  assert.equal(redact('password: hunter2').text, 'password: [redacted]')
  assert.ok(security.includes('a value on the line after its name'))
  assert.equal(redact('password:\n  hunter2').count, 0)
  for (const at of ['@', '\\@', '%40']) assert.equal(redact(`alice${at}mail.corp`).text, '[redacted]')
  assert.equal(redact('alice@example.com').count, 0)
})

test('the ask example in the README carries the reminder the command prints', () => {
  const [, reminder] = /const REMINDER =\s+'([^']+)'/.exec(source('ask')) ?? []
  assert.ok(reminder)
  assert.ok(read('README.md').split('\n').includes(reminder))
})
