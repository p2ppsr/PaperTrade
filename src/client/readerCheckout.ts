import { AuthFetch, Transaction, Utils, type CreateActionOutput, type WalletInterface } from '@bsv/sdk'
import { preparePaymentTransport, resolvePaymentTransportLimits } from '@bsv/sdk/auth/utils/paymentTransport'
import { PAGE_ACCESS_DAYS } from '../shared/readerAccess'
import { hasWalletActionEvidence } from './walletCompatibility'
import type { ReaderChain } from './readerNetwork'
import { isOriginalReaderPayment, type OriginalReaderPayment } from '../shared/originalReaderPayment'

type CreateAction = WalletInterface['createAction']
// Reading on a desktop wallet can include several consecutive user approvals.
// Keep the response deadline bounded without timing out an ordinary approval.
const READER_RESPONSE_TIMEOUT_MS = 120_000

export function readerAuthFetch (
  wallet: WalletInterface,
  scope: Pick<ReaderScope, 'profile' | 'originator'>,
  authorize?: (create: CreateAction) => CreateAction,
  fetchClient?: typeof fetch
): AuthFetch {
  return new AuthFetch(readerWallet(wallet, authorize, scope.profile), undefined, undefined, scope.originator,
    { responseTimeoutMs: READER_RESPONSE_TIMEOUT_MS, requestTimeoutMs: READER_RESPONSE_TIMEOUT_MS }, fetchClient)
}

export class ReaderPaymentDeclinedError extends Error {
  constructor () {
    super('Purchase canceled. Nothing was sent.')
  }
}

class ReaderDispatchBlocked extends Error {
  constructor (readonly reason: unknown) {
    super('The wallet could not be verified.')
  }
}

// This marker is local to the reader. An error code from the wallet cannot
// establish that signing never started, even for a rejected session.
export async function dispatchReaderAction<T> (
  check: () => Promise<void>,
  dispatch: () => Promise<T>,
  signal: AbortSignal
): Promise<T> {
  try {
    signal.throwIfAborted()
    await check()
    signal.throwIfAborted()
  } catch (error) {
    throw new ReaderDispatchBlocked(error)
  }
  return await dispatch()
}

export class ReaderReceiptDeclinedError extends Error {
  constructor () {
    super('The receipt check was declined. Don’t pay again.')
  }
}

function explicitWalletDenial (error: unknown): boolean {
  return error != null && typeof error === 'object' && (
    Object.getOwnPropertyDescriptor(error, 'code')?.value === 'ERR_PERMISSION_DENIED' ||
    Object.getOwnPropertyDescriptor(error, 'permissionDenied')?.value === true
  )
}

export function readerAccessWasDeclined (error: unknown): boolean {
  if (explicitWalletDenial(error)) return true
  // Older wallet bridges sometimes preserve only the denial message.
  // Treat that text as a read result. Checkout requires explicit error metadata.
  const message: unknown = error != null && typeof error === 'object'
    ? Object.getOwnPropertyDescriptor(error, 'message')?.value
    : error
  return typeof message === 'string' && /^the user has denied the request for permission\.?$/i.test(message.trim())
}

// The bridge may include arbitrary text in an error. Only send a bounded
// reason to diagnostics. Never use this classification to settle a payment.
export function walletFailureReason (error: unknown): string {
  const field = (key: string): unknown => error != null && typeof error === 'object'
    ? Object.getOwnPropertyDescriptor(error, key)?.value
    : undefined
  const text = typeof error === 'string' ? error : field('message')
  if (hasWalletActionEvidence(error)) return 'action_unconfirmed'
  if (readerAccessWasDeclined(error)) return 'permission_not_granted'
  if (field('name') === 'AbortError' || (error instanceof DOMException && error.name === 'AbortError')) return 'request_interrupted'
  // Wire reports the same error for an ungranted permission and unrelated failures.
  if (text === 'Wallet operation failed') return 'wallet_unknown_error'
  if (typeof text === 'string') {
    if (/^no wallet available\b/i.test(text)) return 'wallet_unavailable'
    if (text === 'Timed out waiting for authenticated response.' || /^(?:React Native |XDM )?wallet (?:request |response |connection )?timed out\.?$/i.test(text)) return 'wallet_response_timeout'
  }
  return 'request_failed'
}

export function readerCheckFailure (error: unknown, pending: boolean): { reason: string, message: string } | undefined {
  const result = (reason: string, message: string): { reason: string, message: string } => ({
    reason,
    message: pending ? 'We couldn’t confirm access yet. Don’t pay again.' : message
  })
  switch (walletFailureReason(error)) {
    case 'permission_not_granted': return result('access_not_granted', 'Reading access wasn’t granted. You can check again for free.')
    case 'request_interrupted':
    case 'wallet_unknown_error': return result('access_incomplete', 'The access check didn’t finish. You can check again for free.')
    case 'wallet_unavailable': return result('wallet_unavailable', 'Couldn’t connect to your wallet. Open it and finish any browser prompt, then check again for free.')
    case 'wallet_response_timeout': return result('wallet_response_timeout', 'Your wallet took too long to respond. Finish any open wallet request, then check again for free.')
  }
}

interface ReaderScope {
  chain: ReaderChain
  profile: string
  origin: string
  peerIdentity?: string
  originator: string
}

let readerSession: { wallet: WalletInterface, scope: ReaderScope, fetcher: AuthFetch } | undefined

export function clearReaderSession (): void {
  readerSession = undefined
}

export function readerAccessSession (wallet: WalletInterface, scope: ReaderScope): AuthFetch {
  const current = readerSession
  if (current != null && scope.peerIdentity != null && current.wallet === wallet && current.scope.chain === scope.chain &&
      current.scope.profile === scope.profile && current.scope.origin === scope.origin &&
      current.scope.peerIdentity === scope.peerIdentity && current.scope.originator === scope.originator) {
    return current.fetcher
  }
  const fetcher = readerAuthFetch(wallet, scope)
  // Only an identified peer can reuse an earlier session within this document.
  readerSession = scope.peerIdentity == null ? undefined : { wallet, scope, fetcher }
  return fetcher
}

export function readerWallet (
  wallet: WalletInterface,
  authorize?: (create: CreateAction) => CreateAction,
  identity?: string
): WalletInterface {
  const create = wallet.createAction.bind(wallet)
  const createAction = authorize?.(create) ?? (async () => {
    throw new Error('Checking access does not allow a payment.')
  })
  const getPublicKey: WalletInterface['getPublicKey'] = async (...args) => {
    const result = await wallet.getPublicKey(...args)
    if (args[0].identityKey === true && identity != null && result.publicKey !== identity) {
      throw new Error('Your wallet changed. Check access again.')
    }
    return result
  }
  return new Proxy(wallet, {
    get (target, property) {
      if (property === 'createAction') return createAction
      if (property === 'getPublicKey') return getPublicKey
      const value: unknown = Reflect.get(target, property)
      return typeof value === 'function' ? value.bind(target) : value
    }
  })
}

export async function findOriginalReaderPayment (
  wallet: Pick<WalletInterface, 'listActions'>,
  intent: string,
  originator: string
): Promise<OriginalReaderPayment | undefined> {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(intent)) return undefined
  const label = `papertrade purchase ${intent}`
  const history = await wallet.listActions({
    labels: [label], labelQueryMode: 'all', includeLabels: true, limit: 2, seekPermission: true
  }, originator).catch(error => {
    if (readerAccessWasDeclined(error)) throw new ReaderReceiptDeclinedError()
    throw error
  })
  const [action] = history.actions
  if (history.totalActions !== 1 || history.actions.length !== 1 || !action.isOutgoing ||
      !['completed', 'unproven', 'sending'].includes(action.status) || action.labels?.includes(label) !== true) return undefined
  const brc105 = action.labels.filter(label => label.startsWith('brc105 '))
  if (brc105.length !== 1) return undefined
  const [, prefix, suffix] = /^brc105 ([a-f0-9]{96}) ([a-f0-9]{96})$/.exec(brc105[0]) ?? []
  if (prefix == null || suffix == null) return undefined
  const original = {
    txid: action.txid,
    derivationPrefix: Utils.toBase64(Utils.toArray(prefix, 'hex')),
    derivationSuffix: Utils.toBase64(Utils.toArray(suffix, 'hex'))
  }
  return isOriginalReaderPayment(original) ? original : undefined
}

export async function restoreReaderPaymentHeader (
  url: string,
  wallet: WalletInterface,
  scope: ReaderScope & { peerIdentity: string },
  intent: string,
  signal: AbortSignal
): Promise<string> {
  const original = await findOriginalReaderPayment(wallet, intent, scope.originator)
  if (original == null) throw new Error('The wallet couldn’t verify the original payment yet.')
  signal.throwIfAborted()
  const endpoint = new URL(url)
  if (endpoint.origin !== scope.origin) throw new Error('PaperTrade could not verify this connection.')
  endpoint.pathname += '/original-payment'
  endpoint.search = ''
  const scopedFetch: typeof fetch = async (input, init) => {
    const address = input instanceof Request ? input.url : input
    if (new URL(address).origin !== scope.origin) throw new Error('PaperTrade could not verify this connection.')
    signal.throwIfAborted()
    return await fetch(input, { ...init, signal, redirect: 'error' })
  }
  const client = readerAuthFetch(wallet, scope, undefined, scopedFetch)
  const result = await client.fetch(endpoint.href, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(original)
  })
  if (!result.ok || result.headers.get('x-bsv-auth-identity-key')?.toLowerCase() !== scope.peerIdentity) {
    throw new Error('PaperTrade couldn’t verify the original payment yet.')
  }
  const { transaction } = await result.json()
  if (typeof transaction !== 'string' || transaction.length === 0 || transaction.length > 6 * 1024 * 1024 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(transaction)) throw new Error('The original payment could not be read.')
  if (Transaction.fromAtomicBEEF(Utils.toArray(transaction, 'base64')).id('hex') !== original.txid) {
    throw new Error('The original payment could not be verified.')
  }
  return JSON.stringify({ derivationPrefix: original.derivationPrefix, derivationSuffix: original.derivationSuffix, transaction })
}

export function readerCheckout (
  priceSats: number,
  pageNumber: number,
  signal: AbortSignal,
  startPayment: (recipient: CreateActionOutput) => string | undefined | Promise<string | undefined>,
  cancelPayment: () => void | Promise<void>,
  paymentApproved?: () => void,
  savePayment?: (recipient: CreateActionOutput, tx: number[] | Uint8Array) => Promise<void>
): (create: CreateAction) => CreateAction {
  let requested = false
  let preparedTxid: string | undefined
  let submitted = false
  return create => async (args, originator) => {
    signal.throwIfAborted()
    const sendWith = args.options?.sendWith
    if (sendWith != null && sendWith.length > 0) {
      // SDK 4 prepares with noSend, then submits that exact transaction via a
      // separate, output-free call. This must never authorize another spend.
      if (preparedTxid == null || submitted || sendWith.length !== 1 || sendWith[0] !== preparedTxid ||
          (args.inputs?.length ?? 0) > 0 || (args.outputs?.length ?? 0) > 0 || args.options?.noSend === true) {
        throw new Error('PaperTrade could not confirm the original prepared payment.')
      }
      submitted = true
      try {
        return await create(args, originator)
      } catch (error) {
        // Keep the already signed transaction available for recovery.
        throw error instanceof ReaderDispatchBlocked ? error.reason : error
      }
    }
    if (requested) throw new Error('This page already has a payment request.')
    const [recipient] = args.outputs ?? []
    if (args.outputs?.length !== 1 || recipient.satoshis !== priceSats) {
      throw new Error('The page price changed. Check access to review the current price.')
    }
    requested = true
    const attempt = await startPayment(recipient)
    if (signal.aborted) {
      await cancelPayment()
      signal.throwIfAborted()
    }
    let result: Awaited<ReturnType<CreateAction>>
    try {
      result = await create({
        ...args,
        description: `Unlock PaperTrade page ${pageNumber} for up to ${PAGE_ACCESS_DAYS} days`,
        ...(typeof attempt === 'string' ? { labels: [...(args.labels ?? []), `papertrade purchase ${attempt}`] } : {}),
        outputs: [{ ...recipient, outputDescription: `PaperTrade page ${pageNumber} for up to ${PAGE_ACCESS_DAYS} days` }]
      }, originator)
    } catch (error) {
      if (error instanceof ReaderDispatchBlocked) {
        await cancelPayment()
        throw new Error('Couldn’t verify your wallet. Nothing was sent. Check access again.')
      }
      // A wallet bridge can return an error from a separate WebView JavaScript realm.
      if (explicitWalletDenial(error) && !hasWalletActionEvidence(error) &&
          Object.getOwnPropertyDescriptor(error, 'retryable')?.value !== true) {
        await cancelPayment()
        throw new ReaderPaymentDeclinedError()
      }
      throw error
    }
    if (result.tx != null && result.tx.length > 0) {
      if (args.options?.noSend === true) {
        const txid = Transaction.fromAtomicBEEF(result.tx).id('hex')
        if (result.txid != null && result.txid !== txid) throw new Error('The original prepared payment changed.')
        preparedTxid = txid
      }
      await savePayment?.(recipient, result.tx)
      if (!signal.aborted) paymentApproved?.()
    }
    return result
  }
}

export async function retryReaderPayment (
  url: string,
  wallet: WalletInterface,
  scope: ReaderScope & { peerIdentity: string },
  header: string,
  signal: AbortSignal
): Promise<Response> {
  const scopedFetch: typeof fetch = async (input, init) => {
    const address = input instanceof Request ? input.url : input
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    const sendsPayment = headers.has('x-bsv-payment') || headers.get('content-type')?.startsWith('multipart/form-data;') === true
    if (new URL(address).origin !== scope.origin || (sendsPayment &&
        (!headers.has('x-bsv-auth-signature') || headers.get('x-bsv-auth-identity-key') !== scope.profile))) {
      throw new Error('This payment requires a verified PaperTrade connection.')
    }
    signal.throwIfAborted()
    return await fetch(input, { ...init, signal, redirect: 'error' })
  }
  const reader = readerWallet(wallet, undefined, scope.profile)
  const client = readerAuthFetch(wallet, scope, undefined, scopedFetch)
  const checkUrl = new URL(url)
  checkUrl.searchParams.set('purchase', 'check')
  const current = await client.fetch(checkUrl.toString())
  if (current.headers.get('x-bsv-auth-identity-key')?.toLowerCase() !== scope.peerIdentity) {
    throw new Error('PaperTrade could not verify this connection. Your original payment is still saved.')
  }
  if (current.ok) return current
  if (current.status !== 409 || (await current.json().catch(() => null))?.code !== 'PAGE_LOCKED') {
    throw new Error('PaperTrade could not confirm page access. Your original payment is still saved.')
  }
  signal.throwIfAborted()
  if ((await reader.getPublicKey({ identityKey: true })).publicKey !== scope.profile) {
    throw new Error('Open the original wallet to retry delivery.')
  }
  const payment = preparePaymentTransport(header, { method: 'POST', headers: {} },
    new Set(['header', 'multipart']), resolvePaymentTransportLimits())
  const response = await client.fetch(url, {
    method: 'POST',
    headers: payment.headers,
    body: payment.body,
    allowPayments: false,
    expectedIdentityKey: scope.peerIdentity,
    signal
  })
  if (response.headers.get('x-bsv-auth-identity-key')?.toLowerCase() !== scope.peerIdentity) {
    throw new Error('PaperTrade could not confirm delivery. Your original payment is still saved.')
  }
  return response
}
