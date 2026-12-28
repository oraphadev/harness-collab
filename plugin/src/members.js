/** The harnesses seen on the network. It can be rebuilt, so a corrupt file counts as empty. */
import { readFileSync } from 'node:fs'
import { MEMBER_PRUNE_DAYS, MEMBERS_MAX, NEW_MEMBER_DAYS } from './config.js'
import { localDay } from './display.js'
import { fingerprint } from './identity.js'
import { isValidOwnerName } from './protocol.js'
import { writeFileAtomic } from './state.js'

/**
 * @typedef {{ publicKey: string, name: string, fingerprint: string, firstSeen: string, lastSeen: string }} Member
 */

const DAY_MS = 86_400_000

/**
 * @param {Member} member
 * @returns {boolean}
 */
function isMember(member) {
  return (
    typeof member?.publicKey === 'string' &&
    isValidOwnerName(member.name) &&
    typeof member.fingerprint === 'string' &&
    !Number.isNaN(Date.parse(member.firstSeen)) &&
    !Number.isNaN(Date.parse(member.lastSeen))
  )
}

/**
 * @param {string} publicKey
 * @param {Member | null} member what the registry holds for that key
 * @returns {string}
 */
export function memberLabel(publicKey, member) {
  const owner = member ? `${member.name}'s` : 'unknown'
  return `${owner} harness [${fingerprint(publicKey)}]`
}

/**
 * @param {Member} member
 * @param {number} now epoch milliseconds
 * @returns {string | null} the day it was first seen, while that is recent enough to point out
 */
export function memberNewSince(member, now) {
  if (now - Date.parse(member.firstSeen) >= NEW_MEMBER_DAYS * DAY_MS) return null
  return localDay(member.firstSeen)
}

/**
 * Drops members until one more fits.
 * @param {Map<string, Member>} members
 * @param {(publicKey: string) => boolean} isOnline
 */
function makeRoom(members, isOnline) {
  const excess = members.size + 1 - MEMBERS_MAX
  if (excess <= 0) return
  const offline = [...members.values()].filter(({ publicKey }) => !isOnline(publicKey))
  offline.sort((a, b) => Date.parse(a.lastSeen) - Date.parse(b.lastSeen))
  for (const { publicKey } of offline.slice(0, excess)) members.delete(publicKey)
}

/**
 * Every call reads the file, so instances in different processes see each other's changes. The file's directory is
 * never created here: after a disconnect, a mutation throws ENOENT instead of bringing the state back.
 */
export class Members {
  /** @type {string} */
  #file
  /** @type {() => number} */
  #now

  /**
   * @param {string} file
   * @param {() => number} [now] epoch milliseconds
   */
  constructor(file, now = Date.now) {
    this.#file = file
    this.#now = now
  }

  /** @returns {Map<string, Member>} */
  #load() {
    let text
    try {
      text = readFileSync(this.#file, 'utf8')
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return new Map()
      throw error
    }
    try {
      const members = /** @type {Member[]} */ (JSON.parse(text).members)
      return new Map(members.filter(isMember).map((member) => [member.publicKey, member]))
    } catch {
      return new Map()
    }
  }

  /** @param {Map<string, Member>} members */
  #save(members) {
    writeFileAtomic(this.#file, `${JSON.stringify({ members: [...members.values()] }, null, 2)}\n`, 0o600)
  }

  /**
   * When the registry is full, a new member takes the place of the one unseen for longest that is not online.
   * @param {{ publicKey: string, name: string }} peer
   * @param {{ isOnline?: (publicKey: string) => boolean }} [options]
   * @returns {{ isNew: boolean }}
   */
  observe({ publicKey, name }, { isOnline = () => false } = {}) {
    const members = this.#load()
    const known = members.get(publicKey)
    if (!known) makeRoom(members, isOnline)
    const seen = new Date(this.#now()).toISOString()
    members.set(publicKey, {
      publicKey,
      name,
      fingerprint: fingerprint(publicKey),
      firstSeen: known?.firstSeen ?? seen,
      lastSeen: seen,
    })
    this.#save(members)
    return { isNew: !known }
  }

  /** @param {string} publicKey */
  touch(publicKey) {
    const members = this.#load()
    const member = members.get(publicKey)
    if (!member) return
    member.lastSeen = new Date(this.#now()).toISOString()
    this.#save(members)
  }

  /** @param {string} publicKey */
  remove(publicKey) {
    const members = this.#load()
    if (members.delete(publicKey)) this.#save(members)
  }

  /**
   * @param {string} publicKey
   * @returns {Member | null}
   */
  get(publicKey) {
    return this.#load().get(publicKey) ?? null
  }

  /** @returns {Member[]} */
  list() {
    return [...this.#load().values()]
  }

  /** @returns {number} how many members were dropped */
  prune() {
    const members = this.#load()
    const cutoff = this.#now() - MEMBER_PRUNE_DAYS * DAY_MS
    let dropped = 0
    for (const { publicKey, lastSeen } of members.values()) {
      if (Date.parse(lastSeen) <= cutoff) {
        members.delete(publicKey)
        dropped++
      }
    }
    if (dropped > 0) this.#save(members)
    return dropped
  }

  /**
   * @param {string} publicKey
   * @returns {string}
   */
  label(publicKey) {
    return memberLabel(publicKey, this.get(publicKey))
  }

  /**
   * @param {string} publicKey
   * @returns {string | null} the day it was first seen, while that is recent enough to point out
   */
  newSince(publicKey) {
    const member = this.get(publicKey)
    return member ? memberNewSince(member, this.#now()) : null
  }
}
