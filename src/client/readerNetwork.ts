import { Hash, Utils, type WalletClient } from '@bsv/sdk'

type ReaderChain = 'main' | 'test' | 'ttn'
type NetworkWallet = Pick<WalletClient, 'getNetwork' | 'getHeaderForHeight'>

const TERRA_HEIGHT = 35_000
const TERRA_HASH = '000000003aa3d93df736467e9db7386d56d0fd85fbe8f54fe087198c3de588d2'

export async function readPaperTradeServerChain (signal?: AbortSignal): Promise<ReaderChain> {
  const response = await fetch('/healthz', { cache: 'no-store', signal })
  if (!response.ok) throw new Error('PaperTrade could not verify its payment network.')
  const { walletChain } = await response.json() as { walletChain?: string }
  if (walletChain === 'main' || walletChain === 'test' || walletChain === 'ttn') return walletChain
  throw new Error('PaperTrade could not verify its payment network.')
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
  } catch {
    throw new Error('Your wallet could not verify Terra Testnet. Check your wallet network before continuing.')
  }
  if (!/^[0-9a-f]{160}$/i.test(header) ||
      Utils.toHex(Hash.hash256(Utils.toArray(header, 'hex')).reverse()) !== TERRA_HASH) {
    throw new Error('Switch your wallet to Terra Testnet to unlock this page.')
  }
}
