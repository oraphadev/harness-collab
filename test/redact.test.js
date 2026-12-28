import assert from 'node:assert/strict'
import { test } from 'node:test'
import { redact } from '../plugin/src/redact.js'

const GITHUB = 'ghp_0123456789abcdefghijklmnopqrstuvwxyzAB'
const RANDOM = 'q7RkP2mXv9TzLb4NcY8sWd1HfJ6gAe3UoQiK5rZx'

for (const [kind, sample] of [
  ['private_key', '-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----'],
  ['private_key', '-----BEGIN PRIVATE KEY-----\nMIIabc\nwithout an end line'],
  ['aws_key', 'AKIAIOSFODNN7EXAMPLE'],
  ['github_token', GITHUB],
  ['github_token', 'github_pat_11ABCDEFG0abcdefghijkl_mnop'],
  ['slack_token', 'xoxb-1234567890-abcdefghij'],
  ['api_key', 'sk-abcdefghijklmnopqrstuvwx'],
  ['api_key', 'sk_live_abcdefghijklmnop'],
  ['jwt', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk'],
  ['url_credentials', 'postgres://admin:s3cr3t@db.internal:5432/app'],
  ['url_credentials', 'redis://:s3cr3t@cache:6379'],
  ['high_entropy', RANDOM],
  ['high_entropy', 'Zm9/vQx7+Lk2RpT8sWbN4dHcJ1yGaE6uXiOq3MnV5z'],
  ['high_entropy', `files/uploads/${RANDOM}`],
]) {
  test(`redacts ${kind}: ${sample.split('\n')[0]}`, () => {
    const r = redact(`see ${sample} here`)
    assert.ok(!r.text.includes(sample.split('\n')[1] ?? sample))
    assert.ok(r.kinds.includes(kind))
    assert.ok(r.count >= 1)
  })
}

test('removes only the credentials from a URL', () => {
  assert.equal(
    redact('use postgres://admin:p@ss@db.internal:5432/app now').text,
    'use postgres://[redacted]@db.internal:5432/app now',
  )
})

test('keeps the text around a terminated private key', () => {
  const r = redact('a\n-----BEGIN EC PRIVATE KEY-----\nMIIabc\n-----END EC PRIVATE KEY-----\nb')
  assert.equal(r.text, 'a\n[redacted]\nb')
})

test('assignment keeps the key and removes the value', () => {
  assert.equal(redact('senha: hunter2-fixture').text, 'senha: [redacted]')
  assert.equal(redact('API_KEY="abc123"').text, 'API_KEY="[redacted]"')
})

for (const [input, expected] of [
  ['DB_PASSWORD=abc123', 'DB_PASSWORD=[redacted]'],
  ['passwd = correct horse battery\nnext line', 'passwd = [redacted]\nnext line'],
  ['{"token": "abc123", "user": "alice"}', '{"token": "[redacted]", "user": "alice"}'],
  ['token="a\\"b" end', 'token="[redacted]" end'],
  ['token="abc\nnext', 'token="[redacted]\nnext'],
  ["secret: 'abc 123' # rotate", "secret: '[redacted]' # rotate"],
  ['**Password:** hunter2', '**Password:** [redacted]'],
  ['**senha**: hunter2', '**senha**: [redacted]'],
  ['Access-Key: `abc123`', 'Access-Key: `[redacted]`'],
  ["'password' => 'abc123',", "'password' => '[redacted]',"],
  [
    '- senha: hunter2 (memory/tasks/0001-signup/notes.md:8)',
    '- senha: [redacted] (memory/tasks/0001-signup/notes.md:8)',
  ],
]) {
  test(`assignment: ${input.split('\n')[0]}`, () => {
    assert.equal(redact(input).text, expected)
  })
}

for (const [input, expected] of [
  ['SECRET_KEY=abc', 'SECRET_KEY=[redacted]'],
  ['DB_PASSWORD: hunter2', 'DB_PASSWORD: [redacted]'],
  ['auth_token = "abc"', 'auth_token = "[redacted]"'],
  ["clientSecret: 'abc'", "clientSecret: '[redacted]'"],
  ['AWS_SECRET_ACCESS_KEY=abc', 'AWS_SECRET_ACCESS_KEY=[redacted]'],
  ['DB_PWD=abc', 'DB_PWD=[redacted]'],
  ['stripeApiKey: abc', 'stripeApiKey: [redacted]'],
  ['gcp.accesskey=abc', 'gcp.accesskey=[redacted]'],
  ['ssh-private-key: abc', 'ssh-private-key: [redacted]'],
  ['token_value: abc', 'token_value: [redacted]'],
  ['db.password:1234', 'db.password:[redacted]'],
  ['DB_PASSWORD:1234', 'DB_PASSWORD:[redacted]'],
  ['the token: see docs/auth.md', 'the token: [redacted]'],
  ['{"password": "abc", "user": "bob"}', '{"password": "[redacted]", "user": "bob"}'],
]) {
  test(`assignment by key name: ${input}`, () => {
    assert.equal(redact(input).text, expected)
  })
}

for (const ext of 'js mjs cjs jsx ts tsx json md mdx yml yaml toml ini cfg conf xml html css scss vue svelte py rb go rs java kt swift php cs c h cpp sh bash zsh sql txt lock gradle tf'.split(
  ' ',
)) {
  test(`a key ending in .${ext} is a file reference`, () => {
    for (const s of [`secret.${ext}: what it holds`, `secret.${ext}:12: what it holds`, `secret.${ext}:12:3: here`]) {
      assert.deepEqual(redact(s), { text: s, count: 0, kinds: [] })
    }
  })
}

for (const [input, expected] of [
  ['config.token: abc', 'config.token: [redacted]'],
  ['app.secret = x', 'app.secret = [redacted]'],
  ['password: 1234', 'password: [redacted]'],
  ['secret_token: 1234', 'secret_token: [redacted]'],
  ['token: 1234abc', 'token: [redacted]'],
  ['token: 1234 hunter2', 'token: [redacted]'],
  ['token: "1234,abc"', 'token: "[redacted]"'],
  ['{"max_tokens": 100, "password": "abc"}', '{"max_tokens": 100, "password": "[redacted]"}'],
  ['secrets.yaml: password: abc', 'secrets.yaml: password: [redacted]'],
]) {
  test(`still redacts: ${input}`, () => {
    assert.equal(redact(input).text, expected)
  })
}

for (const [input, expected] of [
  [
    String.raw`curl -d "{\"user\":\"bob\",\"password\":\"hunter2\"}"`,
    String.raw`curl -d "{\"user\":\"bob\",\"password\":\"[redacted]\"}"`,
  ],
  [String.raw`{\"api_key\": \"abc123\"}`, String.raw`{\"api_key\": \"[redacted]\"}`],
  [String.raw`{\"password\":\"ab\\\"cd\",\"n\":1}`, String.raw`{\"password\":\"[redacted]\",\"n\":1}`],
  ["mysql://app:it's@db.internal/app", 'mysql://[redacted]@db.internal/app'],
  ['postgres://admin:p/ss@db/app', 'postgres://[redacted]@db/app'],
  ['postgres://admin:p#ss@db/app', 'postgres://[redacted]@db/app'],
  ['postgres://admin:p?ss@db/app', 'postgres://[redacted]@db/app'],
  ['postgres://admin:pw@db/app?mail=a@example.com', 'postgres://[redacted]@db/app?mail=a@example.com'],
  ['https://example.com/?next=ftp://bob:pw@host', 'https://example.com/?next=ftp://[redacted]@host'],
  ['password: """hunter2"""', 'password: """[redacted]"""'],
  ['password: """hun"ter2"""', 'password: """[redacted]"""'],
  ['token: ``hunter2``', 'token: ``[redacted]``'],
  ["secret = '''hunter2'''", "secret = '''[redacted]'''"],
  ['{"password": "", "token": "abc"}', '{"password": "", "token": "[redacted]"}'],
  ['senha: hunter2 (`notes.md:7-9`)', 'senha: [redacted] (`notes.md:7-9`)'],
  ['senha: hunter2 (notes.md:7-9)', 'senha: [redacted] (notes.md:7-9)'],
  ['senha: hunter2 (see notes.md:8).', 'senha: [redacted] (see notes.md:8).'],
  ['password: ""hunter2""', 'password: ""[redacted]""'],
  ['password: ""$hunter2', 'password: ""[redacted]'],
  ["['postgres://a:b@h','see@x.md:12']", "['postgres://[redacted]@h','[redacted]:12']"],
  ["postgres://a:p@ss'word@host", 'postgres://[redacted]@host'],
  ["postgres://a@b:pa'ss@h", 'postgres://[redacted]@h'],
  ['API key: abc123', 'API key: [redacted]'],
  ['the access key = abc123', 'the access key = [redacted]'],
  ['Private Key: abc123', 'Private Key: [redacted]'],
  ['stripe_api key: abc123', 'stripe_api key: [redacted]'],
]) {
  test(`delimiters and shapes: ${input}`, () => {
    assert.equal(redact(input).text, expected)
  })
}

test('an empty or already redacted assignment is not a hit', () => {
  for (const s of ['token:', 'token:   \nnext line', 'password: ""', 'senha: [redacted]', 'API_KEY="[redacted]".']) {
    assert.deepEqual(redact(s), { text: s, count: 0, kinds: [] })
  }
})

test('redacting twice changes nothing more', () => {
  const once = redact(`senha: x\ntoken: ${GITHUB}\nsee AKIAIOSFODNN7EXAMPLE`).text
  assert.deepEqual(redact(once), { text: once, count: 0, kinds: [] })
})

test('overlapping matches are redacted once', () => {
  const r = redact(`token: ${GITHUB}`)
  assert.equal(r.text, 'token: [redacted]')
  assert.equal(r.count, 1)
  assert.deepEqual([...r.kinds].sort(), ['assignment', 'github_token'])
})

test('counts each separate secret and lists each kind once', () => {
  const r = redact('AKIAIOSFODNN7EXAMPLE and AKIAIOSFODNN7EXAMPLE')
  assert.deepEqual(r, { text: '[redacted] and [redacted]', count: 2, kinds: ['aws_key'] })
})

test('leaves file citations, 40-char git SHAs and ordinary prose untouched', () => {
  const s =
    'see context/CODE-STANDARDS.md:120 and commit 9fceb02d0ae598e95dc970b74767f19372d61af8, password rules are documented there'
  assert.deepEqual(redact(s), { text: s, count: 0, kinds: [] })
})

for (const s of [
  'plugin/src/responder/buildResponderArgs2.test.js',
  'memory/tasks/0001-signup/notes.md:12',
  'context/product/Checkout2FAFlowDecisionRecord2026.md',
  'src/components/AccountSettings/TwoFactorAuthenticationStep3Dialog.tsx:48',
  'apps/web/src/features/OAuth2CallbackHandler/useExchangeAuthorizationCode.ts',
  'docs/ADR-0042-PaymentProviderMigration/Rollback_Plan_V2_Final.md',
  'CheckoutTwoFactorAuthenticationFlowDecisionRecord2026',
  'https://example.com/docs/GettingStarted/Installation2?tab=macOS#step-3',
  'https://github.com/example/project/blob/main/src/OrderSummaryV2.jsx',
  'http://localhost:3000/users/@alice',
  'id 123e4567-e89b-12d3-a456-426614174000',
  'sha1 9fceb02d0ae598e95dc970b74767f19372d61af8',
  'sha256 E3B0C44298FC1C149AFBF4C8996FB92427AE41E4649B934CA495991B7852B855',
  'sha256 e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  'The password field requires 12 characters. Rotate the token every month and keep each secret in the vault.',
  'A senha deve ter 12 caracteres. O token expira em uma hora e nenhum secret fica no repositório.',
  'see memory/task-add-signup-form-validation/notes.md and the risk-assessment-for-checkout-flow notes',
  'see tokenizer.js:12 for the split',
  'tokenStore.ts: handles refresh',
  'secrets.yaml: holds the staging values',
  'password-reset.md:12: flow described here',
  'src/auth/token.service.ts:12:5: rotates the pair',
  'Secrets.TF = describes the vault module',
  'max_tokens: 100',
  'tokenLimit = 4000',
  'token_count: 12',
  'max_tokens: 100_000 (per request)',
  'max_tokens: 4,096.',
  '{"max_tokens": 100}',
  'token_ttl: "3600"',
  'http://localhost:3000/users/@alice',
  "see 'http://localhost:3000' and ask @alice",
  'http://[::1]:8080/users/@alice',
  'https://example.com:443/a?b=c#@d',
  'the api  keyboard: shortcuts',
  'The default is `DB_PASSWORD=""` (config/db.md:12)',
  'The default is password: "". See context/auth.md:12',
  "`password: ''` is the default (config/db.md:12)",
  'password: "", token: "" (config/db.md:12)',
  'DB_PASSWORD=""&user=bob',
  "['http://localhost:3000','alice@example.com']",
  '`max_tokens: 100` is the default (context/limits.md:3)',
  'see `src/auth/tokenStore.ts:42`: refresh logic lives there',
  'lib/password-rules.md:3-9 and secret-santa.md',
  'the tokenizer and the secretary keep no passwords here',
  'clientSecret:',
  'AWS_SECRET_ACCESS_KEY=[redacted]',
  'if (token === undefined) return',
]) {
  test(`leaves untouched: ${s}`, () => {
    assert.deepEqual(redact(s), { text: s, count: 0, kinds: [] })
  })
}

for (const unit of [
  'a',
  'aB1+/',
  'eyJ',
  'eyJaaaaaaaaaa.',
  'token=',
  'token="',
  'token= (',
  'secret_',
  'a.token.',
  'token.js:1 ',
  'max_tokens: 1, ',
  'token:1,',
  '\\"',
  'token:\\"',
  '""',
  'token:""',
  'token:"""a"" ',
  '://a:',
  '://a:b/@',
  'api key ',
  'password: x (see a.',
  'token: 1 ',
  'token="\\',
  'token="x',
  '"token":"" ',
  'password:[redacted] ',
  'sk-',
  '://',
  'a:b@',
  '-----BEGIN PRIVATE KEY-----',
  '-----BEGIN ',
  '@',
  '.',
  'a.',
  'a@',
  'a.b@c.d',
  'alice@corp.io ',
  'alice@corp.io.',
  'alice@a.',
  'alice@example.com,',
  '://a:b@c.io ',
  'github_pat_',
  'A',
  '\\@',
  'a\\@',
  '%40',
  'a%40',
  '%40a.b',
  '*',
  '*@',
  '**a**@',
  '_',
  'a_',
  'a@b_',
  'a@b_.',
  'a/@',
  'a/a=a?',
  '@1.',
  'git@a.io:',
]) {
  test(`stays fast on 200,000 hostile characters of ${JSON.stringify(unit)}`, () => {
    const input = unit.repeat(Math.ceil(200_000 / unit.length))
    const started = performance.now()
    redact(input)
    assert.ok(performance.now() - started < 500)
  })
}

for (const [input, expected] of [
  ['ask alice.smith+work@corp.io about it', 'ask [redacted] about it'],
  ['Account: <Alice_1@Mail.Corp.IO>.', 'Account: <[redacted]>.'],
  ['mailto:alice@corp.io?subject=hi', 'mailto:[redacted]?subject=hi'],
  ['\'alice@corp.io\', "bob@corp.io"', '\'[redacted]\', "[redacted]"'],
  ["o'neil@corp.io", '[redacted]'],
  ['write to alice@corp.io.', 'write to [redacted].'],
  ['alice@corp.io.2', '[redacted].2'],
  ['alice@corp.io-', '[redacted]-'],
  ['alice@corp.com.br', '[redacted]'],
  ['jo\u00e3o@s\u00e3o.com.br', '[redacted]'],
  ['alice@corp.xn--p1ai', '[redacted]'],
  ['alice@example.com.corp.io', '[redacted]'],
  ['alice@notexample.com', '[redacted]'],
  ['https://alice@corp.io/path', 'https://[redacted]/path'],
]) {
  test(`email: ${input}`, () => {
    assert.deepEqual(redact(input), { text: expected, count: input.split('@').length - 1, kinds: ['email'] })
    assert.equal(redact(expected).count, 0)
  })
}

for (const s of [
  'alice@example.com, bob@example.org and carol@EXAMPLE.NET',
  'alice@mail.example.com',
  'alice@corp.example, alice@corp.test, alice@corp.invalid, alice@app.localhost',
  'alice@example.com.',
  'npm install lodash@4.17.21 @types/node@20.19.43 left-pad@1.0.0-beta.2',
  '@alice and @scope/name',
  'alice@localhost',
  'a @ b.io',
  'assets/logo@2x.png:3',
  'icon@3x.webp',
  'see img/icon@2x.PNG.',
  'static/a@1x.jpg/meta and b@2x.jpeg, c@3x.gif, d@2x.svg, e@2x.avif, f@16x.ico:1:2',
  'foo@1.0.0-rc.beta',
  'pkg@2.13.4-rc.one and pkg@1.0.alpha',
  'git@github.com:o/r.git',
  'run `git clone git@git.corp.io:team/app.git`',
  'https://medium.com/@john.smith and node_modules/@scope.name/index.js',
  '**@types.node**',
  'https://medium.com/@john.smith',
  '@john.smith wrote it, ask @jane.doe or /@jane.doe',
  'url=git@github.com:o/r.git',
]) {
  test(`not an address to hide: ${s}`, () => {
    assert.deepEqual(redact(s), { text: s, count: 0, kinds: [] })
  })
}

for (const [input, expected] of [
  [String.raw`john\@corp.com`, '[redacted]'],
  ['john%40corp.com', '[redacted]'],
  ['mail john%40corp.com now', 'mail [redacted] now'],
  ['**john**@corp.com', '[redacted]'],
  ['write to **john**@corp.com.', 'write to [redacted].'],
  ['j!#$&*^`{|}~n@corp.com', '[redacted]'],
  ['email=bob@corp.io', 'email=[redacted]'],
  // The top-level label is any run of letters, so an extension after the domain is taken with it.
  ['docs/owners/bob@corp.io.md', 'docs/owners/[redacted]'],
  ['docs/owners/bob@corp.io.md:12', 'docs/owners/[redacted]:12'],
  ['owners/bob@corp.io', 'owners/[redacted]'],
  ['?to=bob@corp.io&x=1', '?to=[redacted]&x=1'],
  ['https://x.io/?to=bob%40corp.io&x=1', 'https://x.io/?to=[redacted]&x=1'],
  ['who?bob@corp.io', 'who?[redacted]'],
  ['svc@my_host.corp.com', '[redacted]'],
  ['a%40b@corp.com', '[redacted]'],
  ['user@163.com', '[redacted]'],
  ['user@2x.io', '[redacted]'],
  ['user@2x.png.corp.com', '[redacted]'],
  ['user@1.example-corp.com', '[redacted]'],
  ['admin@github.com:o/r.git', '[redacted]:o/r.git'],
  ['digit@github.com:o/r.git', '[redacted]:o/r.git'],
  ['git@github.com', '[redacted]'],
  ['`alice@corp.io`', '`[redacted]`'],
]) {
  test(`written form of an address: ${input}`, () => {
    assert.deepEqual(redact(input), { text: expected, count: 1, kinds: ['email'] })
    assert.equal(redact(expected).count, 0)
  })
}

test('the credentials of a URL are replaced once, and its host is not taken for an address', () => {
  assert.deepEqual(redact('postgres://admin:s3cr3t@db.corp.io:5432/app'), {
    text: 'postgres://[redacted]@db.corp.io:5432/app',
    count: 1,
    kinds: ['url_credentials'],
  })
  const { text, count } = redact('smtp://alice@corp.io:s3cr3t@mail.corp.io')
  assert.deepEqual([text, count], ['smtp://[redacted]@mail.corp.io', 1])
})

test('an address inside another secret is replaced with it', () => {
  assert.equal(redact('password: alice@corp.io').text, 'password: [redacted]')
  for (const s of ['password: [redacted]', 'x://[redacted]@host']) assert.equal(redact(s).text, s)
})
