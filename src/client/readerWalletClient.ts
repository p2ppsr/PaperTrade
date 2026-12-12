import { HTTPWalletJSON, WalletClient } from '@bsv/sdk'

const LOCAL_WALLET = 'https://localhost:2121'
const DESKTOP_CONNECTION_TIMEOUT_MS = 20_000
const MAX_WALLET_ERROR_BODY = 4096
const READER_ACCESS_REQUESTS = new Set(['getNetwork', 'getHeaderForHeight', 'getPublicKey', 'createSignature']
  .map(method => `${LOCAL_WALLET}/${method}`))

export class DesktopWalletUnavailable extends Error {
  constructor (readonly signedOut: boolean) {
    super(signedOut
      ? 'Sign in to Metanet Client, then check access for free. If you already paid, use the same profile.'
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

async function isExplicitDesktopDenial (response: Response): Promise<boolean> {
  const body = await desktopErrorBody(response)
  return body != null && Object.getOwnPropertyDescriptor(body, 'code')?.value === 'ERR_PERMISSION_DENIED' &&
    Object.getOwnPropertyDescriptor(body, 'retryable')?.value !== true &&
    /^(permission denied|the user has denied the request for permission)\.?$/i.test(
      String(Object.getOwnPropertyDescriptor(body, 'message')?.value ?? '')
    )
}

export class ReaderWalletClient extends WalletClient {
  private desktopTransport?: HTTPWalletJSON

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
    const transport = this.substrate
    if (!(transport instanceof HTTPWalletJSON) || transport.baseUrl !== LOCAL_WALLET || transport === this.desktopTransport) return
    this.desktopTransport = transport
    const fetchWallet = transport.httpClient
    transport.httpClient = async (input, init) => {
      const response = await fetchWallet(input, init)
      // The SDK discards Desktop's string codes. Handle read-only connection
      // failures separately from a definite refusal to create a payment.
      if (init?.method !== 'POST' || response.redirected) return response
      if (response.status === 503 && typeof input === 'string' && READER_ACCESS_REQUESTS.has(input)) {
        const body = await desktopErrorBody(response)
        void response.body?.cancel().catch(() => {})
        throw new DesktopWalletUnavailable(body?.code === 'WALLET_NOT_AUTHENTICATED')
      }
      if (input === `${LOCAL_WALLET}/createAction` && response.status === 400 && await isExplicitDesktopDenial(response)) {
        void response.body?.cancel().catch(() => {})
        throw Object.assign(new Error('The user has denied the request for permission.'), { code: 'ERR_PERMISSION_DENIED' })
      }
      return response
    }
  }
}
