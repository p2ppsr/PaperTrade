import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { WalletInterface } from '@bsv/sdk'
import {
  READER_ACCESS_KEY, READER_ACCESS_PROTOCOL, READER_ACCESS_SESSION_MS, READER_ACCESS_VERSION, readerAccessMessage
} from '../shared/readerAccess.js'

const CHALLENGE_MS = 2 * 60_000
const IDENTITY_KEY = /^(02|03)[a-f\d]{64}$/
const PUBLICATION_ID = /^[A-Za-z\d_-]{1,128}$/
type CredentialKind = 'challenge' | 'session'
interface Scope {
  profile: string
  publication: string
}
interface Credential extends Scope {
  expiresAt: number
  nonce: string
}
interface ReaderAccessOptions {
  secret: string
  origin: string
  chain: string
  merchant: string
  wallet: Pick<WalletInterface, 'verifySignature'>
  consumeNonce: (nonce: string, expiresAt: number) => Promise<boolean>
  now?: () => number
}

function scopeOf (profile: unknown, publication: unknown): Scope | undefined {
  if (typeof profile !== 'string' || !IDENTITY_KEY.test(profile) ||
      typeof publication !== 'string' || !PUBLICATION_ID.test(publication)) return undefined
  return { profile, publication }
}

export function createReaderAccess (options: ReaderAccessOptions): {
  challenge: (profile: unknown, publication: unknown) => string | undefined
  authenticate: (challenge: unknown, signature: unknown) => Promise<string | undefined>
  readProfile: (session: unknown, publication: string) => string | undefined
} {
  const { origin, chain, merchant, wallet, consumeNonce, now = Date.now } = options
  const secret = Buffer.from(options.secret, 'hex')
  const binding = { version: READER_ACCESS_VERSION, origin, chain, merchant, scope: 'entitlement' }
  const mac = (kind: CredentialKind, payload: string): Buffer =>
    createHmac('sha256', secret).update(`papertrade reader access ${kind} v1\n`).update(payload).digest()
  const create = (kind: CredentialKind, scope: Scope, nonce: string, ttl: number): string => {
    const payload = Buffer.from(JSON.stringify({ ...binding, ...scope, nonce, expiresAt: now() + ttl })).toString('base64url')
    return `${payload}.${mac(kind, payload).toString('base64url')}`
  }
  const validate = (kind: CredentialKind, token: unknown): Credential | undefined => {
    if (typeof token !== 'string' || token.length > 1536 || !/^[\w-]+\.[\w-]{43}$/.test(token)) return undefined
    const [encoded, signature] = token.split('.')
    const actual = Buffer.from(signature, 'base64url')
    const expected = mac(kind, encoded)
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return undefined
    try {
      const claims = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Record<string, unknown>
      if (Object.entries(binding).some(([key, value]) => claims[key] !== value)) return undefined
      const scope = scopeOf(claims.profile, claims.publication)
      if (scope == null || typeof claims.nonce !== 'string' || !/^[a-f\d]{64}$/.test(claims.nonce) ||
          typeof claims.expiresAt !== 'number' || !Number.isSafeInteger(claims.expiresAt) || claims.expiresAt <= now()) return undefined
      return { ...scope, nonce: claims.nonce, expiresAt: claims.expiresAt }
    } catch {
      return undefined
    }
  }
  return {
    challenge (profile, publication) {
      const scope = scopeOf(profile, publication)
      return scope == null ? undefined : create('challenge', scope, randomBytes(32).toString('hex'), CHALLENGE_MS)
    },
    async authenticate (challenge, signature) {
      const claim = validate('challenge', challenge)
      if (claim == null || typeof challenge !== 'string' || !Array.isArray(signature) || signature.length < 8 || signature.length > 80 ||
          !signature.every(value => Number.isInteger(value) && value >= 0 && value <= 255)) return undefined
      try {
        const { valid } = await wallet.verifySignature({
          signature,
          data: readerAccessMessage(challenge),
          protocolID: READER_ACCESS_PROTOCOL,
          keyID: READER_ACCESS_KEY,
          counterparty: claim.profile
        })
        if (!valid) return undefined
      } catch {
        return undefined
      }
      if (claim.expiresAt <= now() || !(await consumeNonce(claim.nonce, claim.expiresAt))) return undefined
      return create('session', { profile: claim.profile, publication: claim.publication }, claim.nonce, READER_ACCESS_SESSION_MS)
    },
    readProfile (session, publication) {
      const claim = validate('session', session)
      return claim?.publication === publication ? claim.profile : undefined
    }
  }
}
