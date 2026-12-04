import type { WalletInterface } from '@bsv/sdk'

export const READER_ACCESS_VERSION = 1
export const READER_ACCESS_HEADER = 'x-papertrade-reader-access'
export const READER_ACCESS_PROTOCOL: Parameters<WalletInterface['createSignature']>[0]['protocolID'] = [2, 'papertrade reader access']
export const READER_ACCESS_KEY = 'reader visit v1'
export const READER_ACCESS_SESSION_MS = 10 * 60_000
export const readerAccessMessage = (challenge: string): number[] =>
  Array.from(new TextEncoder().encode(`PaperTrade reader access v1\n${challenge}`))
