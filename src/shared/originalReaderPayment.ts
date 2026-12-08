export interface OriginalReaderPayment {
  txid: string
  derivationPrefix: string
  derivationSuffix: string
}

/** BRC-105 stores two 48-byte nonces. Keep the limits before parsing any transaction. */
export function isOriginalReaderPayment (value: unknown): value is OriginalReaderPayment {
  if (value == null || typeof value !== 'object') return false
  const { txid, derivationPrefix, derivationSuffix } = value as Partial<OriginalReaderPayment>
  return typeof txid === 'string' && /^[a-f0-9]{64}$/.test(txid) &&
    typeof derivationPrefix === 'string' && /^[A-Za-z0-9+/]{64}$/.test(derivationPrefix) &&
    typeof derivationSuffix === 'string' && /^[A-Za-z0-9+/]{64}$/.test(derivationSuffix)
}
