import { Beef, MerklePath, P2PKH, PublicKey, Transaction, Utils, verifyNonce, type ChainTracker, type WalletInterface } from '@bsv/sdk'
import { isOriginalReaderPayment } from '../shared/originalReaderPayment.js'

const MAX_RECOVERY_BYTES = 4 * 1024 * 1024
const TERRA_ARCADE = 'https://arcade-v2-ttn-us-1.bsvblockchain.tech'

/** Terra's ordinary toolbox chain reader lacks a raw transaction provider. */
export async function loadMinedTerraPayment (
  txid: string,
  chainTracker: ChainTracker,
  request: typeof fetch = fetch
): Promise<Beef> {
  if (!/^[a-f0-9]{64}$/.test(txid)) throw new Error('Invalid transaction reference.')
  const response = await request(`${TERRA_ARCADE}/tx/${txid}`, {
    redirect: 'error', signal: AbortSignal.timeout(12000)
  })
  if (!response.ok || response.body == null) throw new Error('The original Terra transaction is unavailable.')
  const reader: ReadableStreamDefaultReader<Uint8Array> = response.body.getReader()
  const decoder = new TextDecoder()
  let raw = ''
  let total = 0
  try {
    for (;;) {
      const data = await reader.read()
      if (data.done) break
      total += data.value.length
      if (total > MAX_RECOVERY_BYTES * 2) throw new Error('The original Terra transaction exceeds the recovery limit.')
      raw += decoder.decode(data.value, { stream: true })
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  const { txStatus, rawTx, merklePath } = JSON.parse(raw + decoder.decode())
  if ((txStatus !== 'MINED' && txStatus !== 'IMMUTABLE') ||
    typeof rawTx !== 'string' || typeof merklePath !== 'string' ||
    rawTx.length % 2 !== 0 || merklePath.length % 2 !== 0 ||
    !/^[a-f0-9]+$/i.test(rawTx) || !/^[a-f0-9]+$/i.test(merklePath)) {
    throw new Error('The original Terra transaction is awaiting a verified proof.')
  }
  const beef = new Beef()
  const bumpIndex = beef.mergeBump(MerklePath.fromHex(merklePath))
  const bytes = rawTx.slice(8, 20).toLowerCase() === '0000000000ef'
    ? Transaction.fromHexEF(rawTx).toBinary()
    : Utils.toArray(rawTx, 'hex')
  if (beef.mergeRawTx(bytes, bumpIndex).txid !== txid ||
    !await beef.verify(chainTracker, false)) throw new Error('The original Terra proof could not be verified.')
  return beef
}

/** Restore transport bytes from the merchant's own chain, for its original reader and output. */
export async function recoverOriginalReaderPayment (
  wallet: WalletInterface,
  getBeef: (txid: string) => Promise<Beef>,
  reader: string,
  satoshis: number,
  input: unknown
): Promise<string | undefined> {
  if (!isOriginalReaderPayment(input) || !Number.isSafeInteger(satoshis) || satoshis < 1) return undefined
  if (!await verifyNonce(input.derivationPrefix, wallet).catch(() => false)) return undefined
  const { publicKey } = await wallet.getPublicKey({
    protocolID: [2, '3241645161d8'],
    keyID: `${input.derivationPrefix} ${input.derivationSuffix}`,
    counterparty: reader,
    forSelf: true
  })
  const expectedScript = new P2PKH().lock(PublicKey.fromString(publicKey).toAddress()).toHex()
  const beef = await getBeef(input.txid)
  const bytes = beef.toBinaryAtomic(input.txid)
  if (bytes.length > MAX_RECOVERY_BYTES) return undefined
  const transaction = Transaction.fromAtomicBEEF(bytes)
  const output = transaction.outputs[0]
  if (transaction.id('hex') !== input.txid || output?.satoshis !== satoshis ||
    output.lockingScript.toHex() !== expectedScript) return undefined
  return Utils.toBase64(bytes)
}
