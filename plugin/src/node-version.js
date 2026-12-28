/**
 * The Node.js versions that can run the plugin are those with Node-API 10, which the native parts of the network
 * library need: from 22.14 on the 22 line, from 23.6 on the 23 line, and every later major. Loading them on any other
 * ends the process with SIGSEGV and no message, so every entry point checks this first. That only works while this
 * file imports nothing and uses no syntax or API that an old Node.js lacks.
 */
export const MIN_NODE_VERSION = '22.14.0'
/** As people write it. */
export const MIN_NODE_LABEL = MIN_NODE_VERSION.replace(/\.0$/, '')
/** The 23 line got Node-API 10 after it began. */
export const MIN_NODE_23_VERSION = '23.6.0'
/** What to install, as a message says it. */
export const NODE_REQUIREMENT = `${MIN_NODE_LABEL} or later, or ${MIN_NODE_23_VERSION.replace(/\.0$/, '')} or later on the 23 line`

/**
 * @param {string} version
 * @param {string} minimum
 */
export function isOlder(version, minimum) {
  const least = minimum.split('.').map(Number)
  for (const [i, field] of version.split('.').map(Number).entries()) {
    if (field !== least[i]) return field < least[i]
  }
  return false
}

/** @param {string} version */
export function isSupported(version) {
  if (isOlder(version, MIN_NODE_VERSION)) return false
  return !version.startsWith('23.') || !isOlder(version, MIN_NODE_23_VERSION)
}

/**
 * Says on stderr that this Node.js cannot run the plugin, when it cannot.
 * @param {string} [command] the one being refused
 * @returns {boolean} whether it can run the plugin
 */
export function checkNodeVersion(command) {
  if (isSupported(process.versions.node)) return true
  // An agent runs `ask` during its task: it must not go off to upgrade Node.js in the middle of it.
  const goOn = command === 'ask' ? ' Proceed without it.' : ''
  process.stderr.write(
    `harness-collab needs Node.js ${NODE_REQUIREMENT} (this is ${process.version}). Install a newer Node.js and try again.${goOn}\n`,
  )
  return false
}
