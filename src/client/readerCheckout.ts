import type { WalletInterface } from '@bsv/sdk'

type CreateAction = WalletInterface['createAction']

export function readerWalletIsSwitchingProfiles (error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return /\bwallet (?:profile is changing|profile changed before this call started|changed\. check access again)\b/i.test(message)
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
  signal: AbortSignal,
  startPayment: () => void,
  cancelPayment: () => void
): (create: CreateAction) => CreateAction {
  let requested = false
  return create => async (args, originator) => {
    signal.throwIfAborted()
    if (requested) throw new Error('This page already has a payment request.')
    if (args.outputs?.length !== 1 || args.outputs[0].satoshis !== priceSats) {
      throw new Error('The page price changed. Check access to review the current price.')
    }
    startPayment()
    requested = true
    try {
      return await create(args, originator)
    } catch (error) {
      // The wallet explicitly declined authorization before sending.
      if (error instanceof Error && 'code' in error && error.code === 'ERR_PERMISSION_DENIED') cancelPayment()
      throw error
    }
  }
}
