import type { WalletInterface } from '@bsv/sdk'
import {
  READER_ACCESS_HEADER, READER_ACCESS_KEY, READER_ACCESS_PROTOCOL, READER_ACCESS_SESSION_MS, READER_ACCESS_VERSION, readerAccessMessage
} from '../shared/readerAccess'
import type { ReaderChain } from './readerNetwork'

export const WALLET_CONTEXT_CHANGED = 'metanet-wallet-context-changed'

export interface ReaderVisitScope {
  chain: ReaderChain
  peerIdentity: string
  origin: string
  publication: string
}

interface ReaderVisit extends ReaderVisitScope {
  wallet: WalletInterface
  profile: string
  credential: string
  expiresAt: number
}

let currentVisit: ReaderVisit | undefined
let revision = 0

export function clearReaderVisit (): void {
  currentVisit = undefined
  revision += 1
}

export function currentReaderVisit (wallet: WalletInterface, scope: ReaderVisitScope, profile?: string): ReaderVisit | undefined {
  const visit = currentVisit
  if (visit?.wallet === wallet && visit.expiresAt > Date.now() && visit.chain === scope.chain &&
      visit.origin === scope.origin && visit.peerIdentity === scope.peerIdentity && visit.publication === scope.publication &&
      (profile == null || profile === visit.profile)) return visit
  clearReaderVisit()
}

async function postReaderAccess (url: string, data: object, signal: AbortSignal): Promise<Response> {
  return await fetch(url, {
    method: 'POST',
    mode: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
    signal
  })
}

function matchesReaderChallenge (challenge: string, scope: ReaderVisitScope, profile: string): boolean {
  try {
    const encoded = challenge.split('.')[0].replace(/-/g, '+').replace(/_/g, '/')
    const claim = JSON.parse(atob(encoded)) as Record<string, unknown>
    return claim.version === READER_ACCESS_VERSION && claim.scope === 'entitlement' &&
      claim.origin === scope.origin && claim.chain === scope.chain && claim.merchant === scope.peerIdentity &&
      claim.publication === scope.publication && claim.profile === profile &&
      typeof claim.nonce === 'string' && /^[a-f\d]{64}$/.test(claim.nonce) && Number.isSafeInteger(claim.expiresAt)
  } catch {
    return false
  }
}

export async function startReaderVisit (
  wallet: WalletInterface,
  scope: ReaderVisitScope,
  profile: string,
  api: string,
  originator: string,
  signal: AbortSignal
): Promise<ReaderVisit> {
  const start = revision
  const response = await postReaderAccess(`${api}/reader/challenge`, { profile, publication: scope.publication }, signal)
  if (!response.ok) throw new Error('The wallet connection for this reader is unavailable.')
  const { challenge } = await response.json() as { challenge?: unknown }
  if (typeof challenge !== 'string' || challenge.length > 1536 || !/^[\w-]+\.[\w-]{43}$/.test(challenge) ||
      !matchesReaderChallenge(challenge, scope, profile)) {
    throw new Error('PaperTrade could not verify the wallet connection for this reader.')
  }
  signal.throwIfAborted()
  if (start !== revision) throw new Error('Your wallet changed. Check access again.')
  const { signature } = await wallet.createSignature({
    data: readerAccessMessage(challenge),
    protocolID: READER_ACCESS_PROTOCOL,
    keyID: READER_ACCESS_KEY,
    counterparty: scope.peerIdentity
  }, originator)
  signal.throwIfAborted()
  if (start !== revision) throw new Error('Your wallet changed. Check access again.')
  const proof = await postReaderAccess(`${api}/reader/session`, { challenge, signature }, signal)
  if (!proof.ok) throw new Error('The wallet connection could not be verified. Check access again.')
  const { credential } = await proof.json() as { credential?: unknown }
  if (typeof credential !== 'string' || credential.length > 1536 || !/^[\w-]+\.[\w-]{43}$/.test(credential)) {
    throw new Error('PaperTrade could not verify the wallet connection for this reader.')
  }
  signal.throwIfAborted()
  if (start !== revision) throw new Error('Your wallet changed. Check access again.')
  currentVisit = { ...scope, wallet, profile, credential, expiresAt: Date.now() + READER_ACCESS_SESSION_MS - 15_000 }
  return currentVisit
}

export async function fetchReaderVisitPage (pageUrl: string, visit: ReaderVisit, signal: AbortSignal): Promise<Response> {
  if (currentVisit !== visit) throw new Error('Your wallet changed. Check access again.')
  const response = await fetch(`${pageUrl}&purchase=check`, {
    mode: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    headers: { [READER_ACCESS_HEADER]: visit.credential },
    signal
  })
  if (currentVisit !== visit) throw new Error('Your wallet changed. Check access again.')
  if (response.status === 401 || response.status === 403) {
    clearReaderVisit()
    throw new Error('The wallet connection ended. Check access again.')
  }
  return response
}
