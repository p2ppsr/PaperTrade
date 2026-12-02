import { AuthFetch, type CreateActionOutput, type WalletInterface } from '@bsv/sdk'
import type { ReaderChain } from './readerNetwork'

type CreateAction = WalletInterface['createAction']

export class ReaderPaymentDeclinedError extends Error {
  constructor () {
    super('Purchase canceled. Nothing was sent.')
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
  const fetcher = new AuthFetch(readerWallet(wallet, undefined, scope.profile), undefined, undefined, scope.originator)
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
  return create => async (args, originator) => {
    signal.throwIfAborted()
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
        description: `Unlock PaperTrade page ${pageNumber}`,
        ...(typeof attempt === 'string' ? { labels: [...(args.labels ?? []), `papertrade purchase ${attempt}`] } : {}),
        outputs: [{ ...recipient, outputDescription: `PaperTrade page ${pageNumber} purchase` }]
      }, originator)
    } catch (error) {
      // A wallet bridge can return an error from a separate WebView JavaScript realm.
      if (explicitWalletDenial(error)) {
        await cancelPayment()
        throw new ReaderPaymentDeclinedError()
      }
      throw error
    }
    if (result.tx != null && result.tx.length > 0) {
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
    if (new URL(address).origin !== scope.origin || (headers.has('x-bsv-payment') &&
        (!headers.has('x-bsv-auth-signature') || headers.get('x-bsv-auth-identity-key') !== scope.profile))) {
      throw new Error('This payment requires a verified PaperTrade connection.')
    }
    signal.throwIfAborted()
    return await fetch(input, { ...init, signal, redirect: 'error' })
  }
  const reader = readerWallet(wallet, undefined, scope.profile)
  const client = new AuthFetch(reader, undefined, undefined, scope.originator, {}, scopedFetch)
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
  const response = await client.fetch(url, { headers: { 'x-bsv-payment': header } })
  if (response.headers.get('x-bsv-auth-identity-key')?.toLowerCase() !== scope.peerIdentity) {
    throw new Error('PaperTrade could not confirm delivery. Your original payment is still saved.')
  }
  return response
}
