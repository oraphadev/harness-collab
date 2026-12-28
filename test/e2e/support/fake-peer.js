/**
 * A member of the network that answers every question with the text it was given, and creates that network.
 * Usage: node fake-peer.js <owner name> <answer>, with HARNESS_COLLAB_HOME set. Prints the invite code once it has
 * announced itself, and runs until SIGTERM or the end of its stdin.
 */
import { join } from 'node:path'
import { generateSeed } from '../../../plugin/src/identity.js'
import { deriveKeys, generateInvite, parseInvite } from '../../../plugin/src/invite.js'
import { Members } from '../../../plugin/src/members.js'
import { PeerMesh } from '../../../plugin/src/mesh.js'
import { stateHome } from '../../../plugin/src/paths.js'
import { loadTransport } from '../../../plugin/src/transport/index.js'

const [ownerName, answer] = process.argv.slice(2)
const invite = generateInvite()
const { topic, authKey } = deriveKeys(parseInvite(invite))
const { createTransport } = await loadTransport('hyperswarm')
const mesh = new PeerMesh({
  transport: createTransport({ seed: generateSeed(), topic }),
  authKey,
  ownerName,
  members: new Members(join(stateHome(), 'members.json')),
})
mesh.onAsk(async () => ({ body: answer, meta: {} }))

async function stop() {
  await mesh.stop()
  process.exit(0)
}
process.once('SIGTERM', stop)
process.stdin.once('end', stop).resume()

await mesh.start()
process.stdout.write(`${invite}\n`)
