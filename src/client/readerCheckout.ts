import type { WalletInterface } from '@bsv/sdk'

type CreateAction = WalletInterface['createAction']

export function readerWallet (wallet: WalletInterface, authorize?: (create: CreateAction) => CreateAction): WalletInterface {
  const create = wallet.createAction.bind(wallet)
  const createAction = authorize?.(create) ?? (async () => {
    throw new Error('Checking access does not allow a payment.')
  })
  return new Proxy(wallet, {
    get (target, property) {
      if (property === 'createAction') return createAction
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
