import { Hash, Utils, type WalletClient } from '@bsv/sdk'
import { DesktopWalletUnavailable } from './readerWalletClient'

export type ReaderChain = 'main' | 'test' | 'ttn'
type NetworkWallet = Pick<WalletClient, 'getNetwork' | 'getHeaderForHeight'>

const TERRA_HEIGHT = 35_000
const TERRA_HASH = '000000003aa3d93df736467e9db7386d56d0fd85fbe8f54fe087198c3de588d2'

export function readerWalletNeedsSignIn (error: unknown): boolean {
  if (error instanceof DesktopWalletUnavailable) return error.signedOut
  if (error != null && typeof error === 'object') {
    const code = Object.getOwnPropertyDescriptor(error, 'errorCode')?.value ??
      Object.getOwnPropertyDescriptor(error, 'code')?.value
    if (code === 'WALLET_NOT_AUTHENTICATED') return true
    if (Object.getOwnPropertyDescriptor(error, 'message')?.value === 'Sign in to your wallet to continue.') return true
  }
  return error === 'Sign in to your wallet to continue.'
}

export function readerWalletIsSwitchingProfiles (error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return /\bwallet (?:is opening or changing profiles|profile is changing|profile changed before this call started|changed\. check access again)\b/i.test(message)
}

export async function readPaperTradeServerNetwork (signal?: AbortSignal): Promise<{
  chain: ReaderChain
  peerIdentity?: string
  readerOrigin?: string
  accessVersion?: number
}> {
  const response = await fetch('/healthz', { cache: 'no-store', signal })
  if (!response.ok) throw new Error('PaperTrade could not verify its payment network.')
  const { walletChain, serverPublicKey, readerOrigin, readerAccessVersion } = await response.json() as {
    walletChain?: string
    serverPublicKey?: string
    readerOrigin?: string
    readerAccessVersion?: number
  }
  if (walletChain !== 'main' && walletChain !== 'test' && walletChain !== 'ttn') {
    throw new Error('PaperTrade could not verify its payment network.')
  }
  return {
    chain: walletChain,
    peerIdentity: typeof serverPublicKey === 'string' && /^(02|03)[\da-f]{64}$/i.test(serverPublicKey)
      ? serverPublicKey.toLowerCase()
      : undefined,
    readerOrigin,
    accessVersion: readerAccessVersion
  }
}

export async function readPaperTradeServerChain (signal?: AbortSignal): Promise<ReaderChain> {
  return (await readPaperTradeServerNetwork(signal)).chain
}

export async function checkReaderNetwork (chain: ReaderChain, wallet: NetworkWallet, signal: AbortSignal): Promise<void> {
  const startupDelays = [750, 1500, 3000, 6000, 8000]
  for (let attempt = 0; ; attempt += 1) {
    signal.throwIfAborted()
    try {
      await assertPaperTradeWalletNetwork(chain, wallet)
      signal.throwIfAborted()
      return
    } catch (err) {
      const delay = startupDelays[attempt]
      if (readerWalletNeedsSignIn(err) || delay == null || !readerWalletIsSwitchingProfiles(err)) throw err
      signal.throwIfAborted()
      // The native bridge rejected before dispatch. Only read-only network calls can retry.
      await new Promise<void>((resolve, reject) => {
        const abort = (): void => {
          clearTimeout(timer)
          reject(signal.reason)
        }
        const timer = setTimeout(() => {
          signal.removeEventListener('abort', abort)
          resolve()
        }, delay)
        signal.addEventListener('abort', abort, { once: true })
      })
    }
  }
}

export async function assertPaperTradeWalletNetwork (chain: ReaderChain, wallet: NetworkWallet): Promise<void> {
  const { network } = await wallet.getNetwork({})
  if (network !== (chain === 'main' ? 'mainnet' : 'testnet')) {
    throw new Error(chain === 'ttn' ? 'Switch your wallet to Terra Testnet to unlock this page.' : 'Switch your wallet to the network used by this newsstand.')
  }
  if (chain !== 'ttn') return

  let header: string
  try {
    header = (await wallet.getHeaderForHeight({ height: TERRA_HEIGHT })).header
  } catch (error) {
    if (error instanceof DesktopWalletUnavailable || readerWalletNeedsSignIn(error) || readerWalletIsSwitchingProfiles(error)) throw error
    throw new Error('Your wallet could not verify Terra Testnet. Check your wallet network before continuing.')
  }
  if (!/^[0-9a-f]{160}$/i.test(header) ||
      Utils.toHex(Hash.hash256(Utils.toArray(header, 'hex')).reverse()) !== TERRA_HASH) {
    throw new Error('Switch your wallet to Terra Testnet to unlock this page.')
  }
}
