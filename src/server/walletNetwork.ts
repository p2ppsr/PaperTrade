const mainStorageUrl = 'https://storage.babbage.systems'
const terraStorageUrl = 'https://staging-storage.babbage.systems'

export interface ServerWalletNetwork {
  chain: 'main' | 'test' | 'ttn'
  storageUrl: string
}

export function resolveServerWalletNetwork (env: NodeJS.ProcessEnv): ServerWalletNetwork {
  const network = env.BSV_NETWORK ?? 'mainnet'
  if (network === 'mainnet') return { chain: 'main', storageUrl: env.WALLET_STORAGE_URL ?? mainStorageUrl }
  if (network === 'testnet') return { chain: 'test', storageUrl: env.WALLET_STORAGE_URL ?? mainStorageUrl }
  if (network !== 'teratestnet' && network !== 'ttn') {
    throw new Error('BSV_NETWORK must be mainnet, testnet, or teratestnet')
  }

  const storageUrl = env.WALLET_STORAGE_URL ?? terraStorageUrl
  const url = new URL(storageUrl)
  if (url.protocol !== 'https:' || url.hostname === new URL(mainStorageUrl).hostname || url.username !== '' || url.password !== '') {
    throw new Error('Terra Testnet requires credential-free HTTPS test wallet storage')
  }
  return { chain: 'ttn', storageUrl }
}

export function verifyServerWalletStorage (network: ServerWalletNetwork, observedChain: string): void {
  if (network.chain === 'ttn' && observedChain !== 'ttn') {
    throw new Error('Terra Testnet wallet storage reported a different chain')
  }
}
