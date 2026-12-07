import { HTTPWalletJSON, WalletClient } from '@bsv/sdk'

const LOCAL_WALLET = 'https://localhost:2121'
const DESKTOP_CONNECTION_TIMEOUT_MS = 20_000
const MAX_DENIAL_BODY = 4096

async function fetchLocalWallet (input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  // Explicit loopback addressing still requires the browser's site permission.
  const options: RequestInit & { targetAddressSpace: 'loopback' } = { ...init, targetAddressSpace: 'loopback' }
  return await fetch(new Request(input, options))
}

async function isExplicitDesktopDenial (response: Response): Promise<boolean> {
  const reader = response.clone().body?.getReader()
  if (reader == null) return false
  const decoder = new TextDecoder()
  let body = ''
  let bytes = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > MAX_DENIAL_BODY) return false
      body += decoder.decode(value, { stream: true })
    }
    const result: unknown = JSON.parse(body + decoder.decode())
    return result != null && typeof result === 'object' &&
      Object.getOwnPropertyDescriptor(result, 'code')?.value === 'ERR_PERMISSION_DENIED' &&
      Object.getOwnPropertyDescriptor(result, 'retryable')?.value !== true &&
      /^(permission denied|the user has denied the request for permission)\.?$/i.test(
        String(Object.getOwnPropertyDescriptor(result, 'message')?.value ?? '')
      )
  } catch {
    return false
  } finally {
    void reader.cancel().catch(() => {})
  }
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
      // The SDK only decodes numeric HTTP wallet error codes. Desktop's own
      // denial is a string code sent after the wallet rejects createAction.
      if (input === `${LOCAL_WALLET}/createAction` && init?.method === 'POST' &&
          response.status === 400 && !response.redirected && await isExplicitDesktopDenial(response)) {
        void response.body?.cancel().catch(() => {})
        throw Object.assign(new Error('The user has denied the request for permission.'), { code: 'ERR_PERMISSION_DENIED' })
      }
      return response
    }
  }
}
