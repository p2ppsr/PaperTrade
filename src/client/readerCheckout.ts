import { AuthFetch, type WalletInterface } from '@bsv/sdk'
import type { ReaderChain } from './readerNetwork'

type CreateAction = WalletInterface['createAction']

export class ReaderPaymentDeclinedError extends Error {
  constructor () {
    super('Purchase canceled. Nothing was sent.')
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
  startPayment: () => void,
  cancelPayment: () => void,
  paymentApproved?: () => void
): (create: CreateAction) => CreateAction {
  let requested = false
  return create => async (args, originator) => {
    signal.throwIfAborted()
    if (requested) throw new Error('This page already has a payment request.')
    const [recipient] = args.outputs ?? []
    if (args.outputs?.length !== 1 || recipient.satoshis !== priceSats) {
      throw new Error('The page price changed. Check access to review the current price.')
    }
    startPayment()
    requested = true
    let result: Awaited<ReturnType<CreateAction>>
    try {
      result = await create({
        ...args,
        description: `Unlock PaperTrade page ${pageNumber}`,
        outputs: [{ ...recipient, outputDescription: `PaperTrade page ${pageNumber} purchase` }]
      }, originator)
    } catch (error) {
      // A wallet bridge can return an error from a separate WebView JavaScript realm.
      if (error != null && typeof error === 'object' && (
        Object.getOwnPropertyDescriptor(error, 'code')?.value === 'ERR_PERMISSION_DENIED' ||
        Object.getOwnPropertyDescriptor(error, 'permissionDenied')?.value === true
      )) {
        cancelPayment()
        throw new ReaderPaymentDeclinedError()
      }
      throw error
    }
    if (result.tx != null && result.tx.length > 0 && !signal.aborted) paymentApproved?.()
    return result
  }
}
