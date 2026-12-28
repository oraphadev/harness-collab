/**
 * What hooks.json runs. Nothing is imported statically, so that a broken install cannot fail a session: it does
 * nothing, in silence. On a Node.js that is too old it says so, on stderr only.
 */
async function run() {
  try {
    const { checkNodeVersion } = await import('./node-version.js')
    if (!checkNodeVersion()) return
    const { main } = await import('./cli.js')
    await main(['hook', ...process.argv.slice(2)])
  } catch {
    // Saying anything would put it in front of a session that did not ask.
  }
  process.exitCode = 0
}

process.exitCode = 0
run()
