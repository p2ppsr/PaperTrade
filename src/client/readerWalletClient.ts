import { HTTPWalletJSON, WalletClient } from '@bsv/sdk'

const LOCAL_WALLET = 'https://localhost:2121'
const MAX_DENIAL_BODY = 4096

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
