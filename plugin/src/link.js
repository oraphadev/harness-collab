/** What `init` and `join` share: the owner name they accept, and linking a harness without leaving halves behind. */
import { chmodSync, existsSync, lstatSync, readFileSync, rmdirSync, rmSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { fingerprint, generateSeed } from './identity.js'
import { deriveKeys, parseInvite } from './invite.js'
import { harnessKey, harnessStateDir, markerPath, stateHome } from './paths.js'
import { addAskPermission, addExclude, excludePath, rewrite, settingsPath } from './project-files.js'
import { isValidOwnerName } from './protocol.js'
import { secretsPath, writeMarker, writeSecrets } from './state.js'
import { publicKeyFromSeed } from './transport/keys.js'

export const NOT_LINKED = 'harness-collab: this harness is not linked to a network.'
export const REPAIR_HINT = 'Run /harness-collab:disconnect to repair it.'
export const BROKEN_LINK = `harness-collab: the link is incomplete. ${REPAIR_HINT}`
export const OWNER_RULE =
  "the owner name must have 1 to 80 characters; letters, digits, spaces and . _ ' - are allowed, with at least one " +
  'letter or digit'

/** @typedef {import('./state.js').Secrets} Secrets */

/**
 * @param {string | undefined} value what was given to `--owner`
 * @returns {string | null} the name as it will be kept, or null when peers would not accept it
 */
export function ownerName(value) {
  const name = value?.trim().normalize('NFC')
  return isValidOwnerName(name) ? name : null
}

/**
 * Remembers a file as it is now.
 *
 * @param {string} path
 * @returns {() => void} puts it back, byte for byte
 */
function keepFile(path) {
  /** @type {Buffer | null} */
  let before = null
  try {
    before = readFileSync(path)
  } catch (error) {
    // What cannot be read will not be rewritten either.
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') return () => {}
    // A link that leads nowhere is not an absent file: it is the user's, and stays.
    if (lstatSync(path, { throwIfNoEntry: false })) return () => {}
  }
  return () => {
    if (before === null) rmSync(path, { force: true })
    // In one step, as it was changed: that also works on a read-only file, and never leaves half of one.
    else if (!readFileSync(path).equals(before)) rewrite(path, before)
  }
}

/**
 * @param {string} path
 * @returns {() => void} removes the directory again, if it did not exist and is empty
 */
function keepDirectory(path) {
  if (existsSync(path)) return () => {}
  return () => {
    try {
      rmdirSync(path)
    } catch (error) {
      const { code = '' } = /** @type {NodeJS.ErrnoException} */ (error)
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST', 'ENOTDIR'].includes(code)) throw error
    }
  }
}

/**
 * @param {string} path
 * @returns {() => void} gives the directory its mode back, if it was there
 */
function keepMode(path) {
  const before = statSync(path, { throwIfNoEntry: false })?.mode
  return () => {
    if (before !== undefined && statSync(path).mode !== before) chmodSync(path, before & 0o7777)
  }
}

/**
 * @param {string} path
 * @returns {string[]} `path` and the directories above it that do not exist, the deepest first
 */
function missingDirectories(path) {
  return existsSync(path) || dirname(path) === path ? [] : [path, ...missingDirectories(dirname(path))]
}

/**
 * @param {(() => void)[]} steps
 * @returns {boolean} whether all of them worked. Each is attempted
 */
function attemptAll(steps) {
  let worked = true
  for (const step of steps) {
    try {
      step()
    } catch {
      worked = false
    }
  }
  return worked
}

/**
 * Links an unlinked harness. The marker is written last: it is what makes the harness linked for everyone else.
 *
 * @param {object} options
 * @param {string} options.root
 * @param {NodeJS.ProcessEnv} options.env
 * @param {string} options.invite a code that `parseInvite` accepts
 * @param {string} options.owner
 * @returns {{ fingerprint: string, network: string }}
 * @throws {Error} with a message for people, after undoing whatever was written
 */
export function linkHarness({ root, env, invite, owner }) {
  const key = harnessKey(root)
  const seed = generateSeed()
  const publicKey = publicKeyFromSeed(seed).toString('hex')
  const identity = { fingerprint: fingerprint(publicKey), network: deriveKeys(parseInvite(invite)).label }
  /** Every record starts false, and only the step that did the thing turns it true. @type {Secrets} */
  let secrets = {
    invite,
    seed: seed.toString('hex'),
    createdSettingsLocal: false,
    addedAskRule: false,
    addedExcludeLine: false,
    addedSettingsExcludeLine: false,
    createdClaudeDir: false,
    excludeAddedLeadingNewline: false,
  }
  /** @param {Partial<Secrets>} done */
  const record = (done) => {
    secrets = { ...secrets, ...done }
    writeSecrets(key, secrets, env)
  }

  const settings = settingsPath(root)
  const exclude = excludePath(root, env)
  const stateDir = harnessStateDir(key, env)
  // What to undo, taken before anything changes. The files of the project first: while one of them still holds our
  // edit, the secrets stay, because they are what `leave` needs to take it out.
  const restoreProject = [
    keepFile(markerPath(root)),
    ...(exclude ? [keepFile(exclude)] : []),
    keepFile(settings),
    ...[dirname(settings), ...(exclude ? [dirname(exclude)] : [])].map(keepDirectory),
  ]
  const restoreState = [
    keepFile(secretsPath(key, env)),
    ...missingDirectories(stateDir).map(keepDirectory),
    ...[stateDir, dirname(stateDir), stateHome(env)].map(keepMode),
  ]

  const hadClaudeDir = existsSync(dirname(settings))

  let step = 'save the local state'
  try {
    writeSecrets(key, secrets, env)
    step = 'add the permission rule'
    const rule = addAskPermission(root)
    // Without the directory there is no rule yet, so this step is the one that creates it.
    record({
      createdSettingsLocal: rule.created,
      addedAskRule: rule.added,
      createdClaudeDir: !hadClaudeDir && existsSync(dirname(settings)),
    })
    step = 'add the local git exclude line'
    const line = addExclude(root, env, { settings: rule.created })
    record({
      addedExcludeLine: line.added,
      addedSettingsExcludeLine: line.addedSettings,
      excludeAddedLeadingNewline: line.addedLeadingNewline,
    })
    step = 'write the marker'
    writeMarker(root, {
      version: 1,
      owner: { name: owner },
      publicKey,
      ...identity,
      joinedAt: new Date().toISOString(),
      exclude: [],
    })
  } catch (error) {
    let undone = attemptAll(restoreProject)
    if (undone) undone = attemptAll(restoreState)
    // The records may not have reached the disk, if writing them is what failed.
    else attemptAll([() => writeSecrets(key, secrets, env)])
    const rest = undone ? '' : ` (not everything could be undone. ${REPAIR_HINT})`
    const reason = /** @type {Error} */ (error).message.replace(/\s+/g, ' ')
    throw new Error(`harness-collab: could not ${step}: ${reason}${rest}`)
  }
  return identity
}
