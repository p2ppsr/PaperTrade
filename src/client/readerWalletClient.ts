import { HTTPWalletJSON, HTTPWalletWire, WalletClient, WalletSessionUnsupportedError, WalletWireTransceiver } from '@bsv/sdk'
import { hasWalletActionEvidence } from './walletCompatibility'

const LOCAL_WALLET = 'https://localhost:2121'
const LOCAL_JSON = 'http://localhost:3321'
const DESKTOP_CONNECTION_TIMEOUT_MS = 20_000
const MAX_WALLET_ERROR_BODY = 4096
const READER_ACCESS_REQUESTS = new Set(['getNetwork', 'getHeaderForHeight', 'getPublicKey', 'createSignature']
  .flatMap(method => [`${LOCAL_WALLET}/${method}`, `${LOCAL_JSON}/${method}`]))

// Bind only new purchases. Checking access and recovering a previous purchase
// never require permission for a new spend.
export async function bindReaderPurchase (
  wallet: WalletClient,
  identityKey: string,
  network: 'mainnet' | 'testnet'
): Promise<WalletClient> {
  try {
    return await wallet.bindSession({ identityKey, network })
  } catch (error) {
    const code = error != null && typeof error === 'object' ? Object.getOwnPropertyDescriptor(error, 'code')?.value : undefined
    if (error instanceof WalletSessionUnsupportedError || code === 'WALLET_SESSION_UNSUPPORTED') {
      throw new Error('Update your wallet to buy a page with this profile. Nothing was sent. You can still read pages you already bought.')
    }
    throw new Error('Couldn’t verify your wallet profile. Nothing was sent. Check access again.')
  }
}

export class DesktopWalletUnavailable extends Error {
  constructor (readonly signedOut: boolean) {
    super(signedOut
      ? 'Sign in to your wallet, then check access for free. If you already paid, use the same profile.'
      : 'Please wait for your wallet to open, then check access again for free.')
  }
}

async function fetchLocalWallet (input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  // Explicit loopback addressing still requires the browser's site permission.
  const options: RequestInit & { targetAddressSpace: 'loopback' } = { ...init, targetAddressSpace: 'loopback' }
  return await fetch(new Request(input, options))
}

async function desktopErrorBody (response: Response): Promise<Record<string, unknown> | undefined> {
  const reader = response.clone().body?.getReader()
  if (reader == null) return
  const decoder = new TextDecoder()
  let body = ''
  let bytes = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > MAX_WALLET_ERROR_BODY) return
      body += decoder.decode(value, { stream: true })
    }
    const result: unknown = JSON.parse(body + decoder.decode())
    if (result != null && typeof result === 'object' && !Array.isArray(result)) return result as Record<string, unknown>
  } catch {
    return undefined
  } finally {
    void reader.cancel().catch(() => {})
  }
}

function isExplicitDesktopDenial (body: Record<string, unknown> | undefined): boolean {
  return body != null && Object.getOwnPropertyDescriptor(body, 'code')?.value === 'ERR_PERMISSION_DENIED' &&
    Object.getOwnPropertyDescriptor(body, 'retryable')?.value !== true &&
    /^(permission denied|the user has denied the request for permission)\.?$/i.test(
      String(Object.getOwnPropertyDescriptor(body, 'message')?.value ?? '')
    )
}

export class ReaderWalletClient extends WalletClient {
  private desktopTransport?: HTTPWalletJSON | HTTPWalletWire

  async connectDesktopWallet (signal: AbortSignal): Promise<void> {
    if (this.substrate !== 'auto') return
    const probe = new AbortController()
    const cancel = (): void => probe.abort(signal.reason)
    const timeout = setTimeout(() => probe.abort(), DESKTOP_CONNECTION_TIMEOUT_MS)
    signal.addEventListener('abort', cancel, { once: true })
    try {
      signal.throwIfAborted()
      // Start the local request from the reader's click so the browser can ask
      // before connecting. Give the person time to answer its permission prompt.
      const candidate = new HTTPWalletJSON(this.originator, LOCAL_WALLET, async (input, init) =>
        await fetchLocalWallet(input, { ...init, signal: probe.signal }))
      await candidate.getVersion({})
      signal.throwIfAborted()
      if (this.substrate === 'auto') this.substrate = new HTTPWalletJSON(this.originator, LOCAL_WALLET, fetchLocalWallet)
    } catch {
      // Keep SDK discovery available for other compatible wallets.
      signal.throwIfAborted()
    } finally {
      clearTimeout(timeout)
      signal.removeEventListener('abort', cancel)
    }
  }

  override async connectToSubstrate (): Promise<void> {
    await super.connectToSubstrate()
    // SDK 4.6 binds Cicada payments through the JSON bridge on port 3321.
    // Inspect the HTTP response before bindSession captures the fetch function.
    const transport = this.substrate instanceof WalletWireTransceiver ? this.substrate.wire : this.substrate
    if (!(transport instanceof HTTPWalletJSON || transport instanceof HTTPWalletWire) || transport === this.desktopTransport) return
    this.desktopTransport = transport
    const fetchWallet = transport.httpClient
    transport.httpClient = async (input, init) => {
      const response = await fetchWallet(input, init)
      // Preserve the distinction between an unavailable wallet, a definite
      // refusal and an uncertain payment when interpreting Desktop errors.
      if (init?.method !== 'POST' || response.redirected) return response
      if (response.status === 503 && typeof input === 'string' && READER_ACCESS_REQUESTS.has(input)) {
        const body = await desktopErrorBody(response)
        void response.body?.cancel().catch(() => {})
        throw new DesktopWalletUnavailable(body?.code === 'WALLET_NOT_AUTHENTICATED')
      }
      if ((input === `${LOCAL_WALLET}/createAction` || input === `${LOCAL_JSON}/createAction`) && response.status === 400) {
        const body = await desktopErrorBody(response)
        const code: unknown = body?.code
        const mixed = hasWalletActionEvidence(body) && (code === 'ERR_PERMISSION_DENIED' || code === 7)
        if (!mixed && isExplicitDesktopDenial(body)) {
          void response.body?.cancel().catch(() => {})
          throw Object.assign(new Error('The user has denied the request for permission.'), { code: 'ERR_PERMISSION_DENIED' })
        }
        // SDK 4.6 preserves plain HTTP error codes. A retryable or unreadable
        // denial is not proof that no payment was created: keep its checkpoint.
        if (mixed || body == null || code === 'ERR_PERMISSION_DENIED') {
          void response.body?.cancel().catch(() => {})
          throw new Error('The wallet did not confirm this payment. Check access for the original payment before trying again.')
        }
      }
      return response
    }
  }
}
