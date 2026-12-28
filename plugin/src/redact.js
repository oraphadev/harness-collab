/**
 * The deterministic secret filter between an answer and the network. Pure, and linear in the input: the input is
 * hostile, so no pattern may rescan the same text once per match.
 */

const REPLACEMENT = '[redacted]'

/** @typedef {{ start: number, end: number, kind: string }} Span */

/** Kinds that one pattern finds whole. None has anything after its repetition, so none can backtrack. */
const PATTERNS = /** @type {const} */ ([
  ['aws_key', /AKIA[0-9A-Z]{16}/g],
  ['github_token', /gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,}/g],
  ['slack_token', /xox[baprs]-[A-Za-z0-9-]{10,}/g],
  // The left boundary keeps words such as "task-add-signup-form-validation" from matching.
  ['api_key', /(?<![A-Za-z0-9])(?:sk-[A-Za-z0-9_-]{20,}|[sr]k_(?:live|test)_[A-Za-z0-9]{16,})/g],
])

/**
 * An unterminated block is redacted to the end of the text.
 * @param {string} text
 * @returns {Iterable<Span>}
 */
function* privateKeys(text) {
  const begin = /-----BEGIN ([A-Z ]{0,100})PRIVATE KEY-----/g
  for (let match = begin.exec(text); match; match = begin.exec(text)) {
    const closing = `-----END ${match[1]}PRIVATE KEY-----`
    const found = text.indexOf(closing, begin.lastIndex)
    begin.lastIndex = found === -1 ? text.length : found + closing.length
    yield { start: match.index, end: begin.lastIndex, kind: 'private_key' }
  }
}

/**
 * Three dot-separated segments, the first starting at `eyJ`. Found by splitting runs rather than by one pattern,
 * which would rescan a long run from every `eyJ` in it.
 * @param {string} text
 * @returns {Iterable<Span>}
 */
function* jwts(text) {
  for (const run of text.matchAll(/[A-Za-z0-9_.-]+/g)) {
    const parts = run[0].split('.')
    let offset = run.index
    for (let i = 0; i + 2 < parts.length; i++) {
      const at = parts[i].indexOf('eyJ')
      if (at !== -1 && parts[i].length - at >= 10 && parts[i + 1].length >= 10 && parts[i + 2].length >= 10) {
        const start = offset + at
        const end = offset + parts[i].length + parts[i + 1].length + parts[i + 2].length + 2
        yield { start, end, kind: 'jwt' }
      }
      offset += parts[i].length + 1
    }
  }
}

/** The text after a `:` that is a port, possibly followed by the punctuation around a URL. */
const PORT = /^\d{1,5}[')\].,;]*$/

const CLOSING_QUOTE = /'(?=[,)\]\s]|$)/
// "host:3000'," is a quoted URL that ends at its port.
const QUOTED_AFTER_PORT = /^[^:@/?#]*:\d{1,5}'[,)\]]/

/**
 * Where the `user:password` before the host ends. Usually the last `@` of the authority. A password written without
 * percent-encoding may hold `/`, `?` or `#`, which end the authority early: then it is the `@` further on, unless
 * what follows the `:` is a port number.
 * @param {string} rest everything after `://`
 * @returns {number} -1 when there are no credentials
 */
function userinfoEnd(rest) {
  const at = rest.indexOf('@')
  if (at === -1 || QUOTED_AFTER_PORT.test(rest)) return -1
  // A quote may be part of a password. Only one after the `@` that punctuation or the end follows closes the string
  // around the URL. When in doubt, read on: redacting too much is the safe mistake.
  const quote = rest.slice(at).search(CLOSING_QUOTE)
  if (quote !== -1) rest = rest.slice(0, at + quote)
  const delimiter = rest.search(/[/?#]/)
  const authority = delimiter === -1 ? rest : rest.slice(0, delimiter)
  // A bracketed IPv6 host has colons of its own.
  const colon = authority.startsWith('[') ? -1 : authority.indexOf(':')
  if (colon === -1) return authority.lastIndexOf('@')
  if (authority.includes('@')) return authority.lastIndexOf('@')
  if (PORT.test(authority.slice(colon + 1))) return -1
  const next = rest.slice(at).search(/[/?#]/)
  return rest.lastIndexOf('@', next === -1 ? rest.length : at + next)
}

/**
 * The `user:password` of `scheme://user:password@host`.
 * @param {string} text
 * @returns {Iterable<Span>}
 */
function* urlCredentials(text) {
  for (const run of text.matchAll(/[^\s"`<>]+/g)) {
    const [first, ...parts] = run[0].split('://')
    let start = run.index + first.length + 3
    for (const rest of parts) {
      const userinfo = rest.slice(0, Math.max(userinfoEnd(rest), 0))
      const colon = userinfo.indexOf(':')
      if (colon !== -1 && colon !== userinfo.length - 1 && userinfo !== REPLACEMENT) {
        yield { start, end: start + userinfo.length, kind: 'url_credentials' }
      }
      start += rest.length + 3
    }
  }
}

// A key is a whole identifier that has one of these words anywhere in its name. Identifiers are found first and then
// tested: one pattern for both would rescan a long identifier from each of its characters.
// "API key", "access key" and "private key" may be written with one space: the second word then joins the first.
const IDENTIFIER = /[A-Za-z0-9_.-]+(?:(?<=api|access|private) key[A-Za-z0-9_.-]*)?/gi
const KEYWORD = /password|passwd|pwd|senha|secret|token|api[_ -]?key|access[_ -]?key|private[_ -]?key/i
// After the key: what may close it (quotes, escaped or not, Markdown emphasis), the separator, any closing emphasis.
const SEPARATOR = /(?:\\?["'`]|\*){0,4}[ \t]*(?::=|=>|:(?![:=])|=(?!=))[ \t]*(?:\*{1,3}[ \t]+)?/y
// A key that ends like a source or config file names a file: "tokenStore.ts: handles refresh", "password-reset.md:12".
const FILE_NAME =
  /\.(?:js|mjs|cjs|jsx|ts|tsx|json|md|mdx|yml|yaml|toml|ini|cfg|conf|xml|html|css|scss|vue|svelte|py|rb|go|rs|java|kt|swift|php|cs|c|h|cpp|sh|bash|zsh|sql|txt|lock|gradle|tf)$/i
// "max_tokens: 100" is a setting. After an unquoted number only punctuation or a comment may follow.
const UNQUOTED_NUMBER = /\d+(?:[_,]\d+)*(?=[ \t]*(?:$|[\r\n,;)\]}'"`*(#]|\/\/|\.(?!\w)))/y
const QUOTED_NUMBER = /^\d+(?:[_,]\d+)*$/
// An escaped quote, or a run of one quote character: either is one delimiter.
const OPENING_QUOTE = /\\(["'`])|(["'`])\2*/y
// `""` and `''` open a doubled delimiter only when a value follows at once. Before space, closing punctuation or a
// backtick they are an empty string, and reading further would take the citation that follows.
const VALUE_START = /[^\s,;.:?&|<>()}\]`*\\]/y
const REST_OF_LINE = /[^\r\n]*/y
// "(path/to/file.md:12)" after an unquoted value: answers cite their sources, and the citation is not the value.
const TRAILING_CITATION = /\s\((?:(?:see|ver) )?`?[\w./-]+\.[A-Za-z0-9]+(?::\d+(?:[-:]\d+)?)?`?\)\.?$/
const ALREADY_REDACTED = /^(?:\[redacted\][\s.,;)*]*)+$/

/**
 * Reads no further than the value, unlike a search for the end of the line.
 * @param {string} text
 * @param {number} start just after the opening quotes
 * @param {string} quote
 * @param {number} length how many of them opened the value
 * @returns {number} index of the first unescaped run of as many, or of the end of the line
 */
function quotedEnd(text, start, quote, length) {
  let i = start
  let run = 0
  for (; i < text.length && !'\r\n'.includes(text[i]); i++) {
    run = text[i] === quote ? run + 1 : 0
    if (run === length) return i - length + 1
    if (text[i] === '\\' && !'\r\n'.includes(text[i + 1] ?? '\n')) i++
  }
  return i
}

/**
 * For a value opened by `\"`, inside a string that is itself quoted. It ends at the next `\"`, or at a bare quote,
 * which closes the outer string. A quote after three backslashes belongs to the value.
 * @param {string} text
 * @param {number} start
 * @param {string} quote
 */
function escapedEnd(text, start, quote) {
  let i = start
  let slashes = 0
  for (; i < text.length && !'\r\n'.includes(text[i]); i++) {
    if (text[i] === quote) {
      if (slashes === 0) return i
      if (slashes % 4 === 1) return i - 1
    }
    slashes = text[i] === '\\' ? slashes + 1 : 0
  }
  return i
}

/**
 * Whether `token` is the only keyword in the name, so that a number after it counts tokens rather than being one.
 * @param {string} name
 */
function countsTokens(name) {
  return name.match(new RegExp(KEYWORD, 'gi'))?.every((word) => word.toLowerCase() === 'token') ?? false
}

/**
 * The value after a key: inside its quotes, or else to the end of the line.
 * The filter favours not breaking file citations, which every answer makes, over catching every shape: a key that
 * ends like a file name is left alone. The read deny list of the responder is the primary barrier, this is the backstop.
 * @param {string} text
 * @returns {Iterable<Span>}
 */
function* assignments(text) {
  const identifiers = new RegExp(IDENTIFIER)
  for (let found = identifiers.exec(text); found; found = identifiers.exec(text)) {
    const [name] = found
    if (!KEYWORD.test(name) || FILE_NAME.test(name)) continue
    SEPARATOR.lastIndex = identifiers.lastIndex
    if (!SEPARATOR.test(text)) continue
    let start = SEPARATOR.lastIndex
    OPENING_QUOTE.lastIndex = start
    const [opening = '', escaped, quote = escaped] = OPENING_QUOTE.exec(text) ?? []
    start += opening.length
    VALUE_START.lastIndex = start
    if (!escaped && opening.length === 2 && quote !== '`' && !VALUE_START.test(text)) continue
    const counts = countsTokens(name)
    if (counts && !quote) {
      UNQUOTED_NUMBER.lastIndex = start
      // Checked before the line is read, so that the keys after the number are still searched, in linear time.
      if (UNQUOTED_NUMBER.test(text)) continue
    }
    let value
    if (quote) {
      const end = escaped ? escapedEnd(text, start, quote) : quotedEnd(text, start, quote, opening.length)
      value = text.slice(start, end)
      identifiers.lastIndex = start + value.length
    } else {
      REST_OF_LINE.lastIndex = start
      const line = REST_OF_LINE.exec(text)?.[0] ?? ''
      value = line.trimEnd()
      const citation = TRAILING_CITATION.exec(value)
      if (citation) value = value.slice(0, citation.index).trimEnd()
      // The whole line is spoken for: searching it again for keys would be quadratic.
      identifiers.lastIndex = start + line.length
    }
    if (!value || ALREADY_REDACTED.test(value) || (counts && QUOTED_NUMBER.test(value))) continue
    yield { start, end: start + value.length, kind: 'assignment' }
  }
}

/** @param {string} s */
function entropy(s) {
  /** @type {Map<string, number>} */
  const counts = new Map()
  for (const char of s) counts.set(char, (counts.get(char) ?? 0) + 1)
  let bits = 0
  for (const count of counts.values()) bits -= (count / s.length) * Math.log2(count / s.length)
  return bits
}

/**
 * Paths and identifiers are made of words and numbers, several characters each on average. Random strings change
 * case or class every character or two.
 * @param {string} s
 */
function readsAsWords(s) {
  const pieces = s.match(/[A-Z]?[a-z]+|[A-Z]+(?![a-z])|[0-9]+/g) ?? []
  return pieces.join('').length >= 3 * pieces.length
}

/** @param {string} s */
function looksRandom(s) {
  return (
    s.length >= 40 && /[A-Z]/.test(s) && /[a-z]/.test(s) && /[0-9]/.test(s) && entropy(s) >= 4.5 && !readsAsWords(s)
  )
}

/**
 * A run is judged whole, and so is each of its `/` segments, so that a token at the end of a long path of words is
 * still found. A dot is not in the alphabet, so it already ends a run.
 * @param {string} text
 * @returns {Iterable<Span>}
 */
function* highEntropy(text) {
  for (const run of text.matchAll(/[A-Za-z0-9+/_-]+/g)) {
    if (looksRandom(run[0])) {
      yield { start: run.index, end: run.index + run[0].length, kind: 'high_entropy' }
      continue
    }
    let start = run.index
    for (const segment of run[0].split('/')) {
      if (looksRandom(segment)) yield { start, end: start + segment.length, kind: 'high_entropy' }
      start += segment.length + 1
    }
  }
}

// `@`, also escaped for Markdown or percent-encoded for a URL.
const AT_SIGN = /\\?@|%40/g
// Letters of any script, the dot, and the punctuation that RFC 5322 allows in a local part, except `/`, `=` and `?`:
// those separate the parts of paths, settings and queries. So "/@name" has no local part: it is a handle.
const LOCAL_CHAR = /[\p{L}\p{M}\p{N}._%+'!#$&*^`{|}~-]/u
// A name does not begin with a quote, but it may begin in Markdown emphasis. That alone is not a name.
const LOCAL_START = /[\p{L}\p{N}_%+*]/u
const LOCAL_NAME = /[\p{L}\p{N}_%+]/u
const DOMAIN = /[\p{L}\p{M}\p{N}_-]+(?:\.[\p{L}\p{M}\p{N}_-]+)+/uy
// What follows the last letters is not part of the address. "lodash@4.17.21" has no such label.
const TOP_LEVEL = /^(?:xn--[a-z0-9-]*[a-z0-9]|\p{L}[\p{L}\p{M}]+)/iu
/** Reserved for examples and tests, so nobody has an address there. */
const RESERVED_DOMAIN = /(?:^|\.)(?:example\.(?:com|org|net)|example|test|invalid|localhost)$/i
// "logo@2x.png" is an image for dense screens, and "pkg@1.0.0-rc.beta" is a package at a version.
const SCALED_IMAGE = /\d+x\.(?:png|jpe?g|gif|webp|svg|avif|ico)(?![\p{L}\p{M}\p{N}_-]|\.[\p{L}\p{N}])/iuy
const VERSION = /\d+\.\d+(?![\p{L}\p{M}\p{N}_-])/uy

/**
 * @param {string} text
 * @param {number} start just after the `@`
 * @returns {string} empty when no domain name follows, or what follows is a file name or a version
 */
function domainAt(text, start) {
  for (const pattern of [SCALED_IMAGE, VERSION]) {
    pattern.lastIndex = start
    if (pattern.test(text)) return ''
  }
  DOMAIN.lastIndex = start
  const labels = DOMAIN.exec(text)?.[0].split('.') ?? []
  while (labels.length > 1) {
    const last = TOP_LEVEL.exec(labels.pop() ?? '')
    if (last) return [...labels, last[0]].join('.')
  }
  return ''
}

/**
 * Reads outwards from each `@`. To the left it stops at the `@` before, and a `%40`, whose characters a local part may
 * hold, at whichever separator came before: no character is read more than a few times.
 * @param {string} text
 * @param {Set<number>} credentialEnds where the credentials of URLs end: the `@` there comes before a host
 * @returns {Iterable<Span>}
 */
function* emails(text, credentialEnds) {
  let afterAt = 0
  let afterSeparator = 0
  for (const { 0: separator, index: at } of text.matchAll(AT_SIGN)) {
    const after = at + separator.length
    const encoded = separator === '%40'
    const floor = encoded ? afterSeparator : afterAt
    afterSeparator = after
    if (!encoded) afterAt = after
    if (credentialEnds.has(after - 1)) continue
    let start = at
    while (start > floor && LOCAL_CHAR.test(text[start - 1])) start--
    while (start < at && !LOCAL_START.test(text[start])) start++
    const local = text.slice(start, at)
    if (!LOCAL_NAME.test(local)) continue
    const domain = domainAt(text, after)
    if (domain === '' || RESERVED_DOMAIN.test(domain)) continue
    const end = after + domain.length
    // "git@host:owner/repository" is an SSH remote.
    if (local === 'git' && text[end] === ':') continue
    yield { start, end, kind: 'email' }
  }
}

/**
 * @param {string} text
 * @returns {{ text: string, count: number, kinds: string[] }} `count` is the number of replacements made
 */
export function redact(text) {
  const credentials = [...urlCredentials(text)]
  /** @type {Span[]} */
  const spans = [...privateKeys(text), ...jwts(text), ...credentials, ...assignments(text)]
  for (const [kind, pattern] of PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      spans.push({ start: match.index, end: match.index + match[0].length, kind })
    }
  }
  for (const span of highEntropy(text)) spans.push(span)
  for (const span of emails(text, new Set(credentials.map(({ end }) => end)))) spans.push(span)
  spans.sort((a, b) => a.start - b.start)

  /** Spans that overlap become one. @type {{ start: number, end: number }[]} */
  const merged = []
  /** @type {Set<string>} */
  const kinds = new Set()
  for (const { start, end, kind } of spans) {
    kinds.add(kind)
    const last = merged.at(-1)
    if (!last || start >= last.end) merged.push({ start, end })
    else last.end = Math.max(last.end, end)
  }

  let out = ''
  let from = 0
  for (const { start, end } of merged) {
    out += text.slice(from, start) + REPLACEMENT
    from = end
  }
  return { text: out + text.slice(from), count: merged.length, kinds: [...kinds] }
}
