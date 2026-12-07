import { HTTPWalletJSON } from '@bsv/sdk'
import { describe, expect, it } from 'vitest'
import { ReaderWalletClient } from './readerWalletClient'

describe('PaperTrade desktop wallet transport', () => {
  const denial = { code: 'ERR_PERMISSION_DENIED', message: 'The user has denied the request for permission.' }

  it.each([
    { status: 400, body: denial, explicit: true },
    { status: 400, body: { message: denial.message }, explicit: false },
    { status: 400, body: { ...denial, retryable: true }, explicit: false },
    { status: 400, body: { ...denial, extra: 'x'.repeat(4096) }, explicit: false },
    { status: 500, body: denial, explicit: false }
  ])('preserves only definite pre-signing denials on createAction ($status, $explicit)', async ({ status, body, explicit }) => {
    const request: typeof fetch = async () => Response.json(body, { status })
    const bridge = new HTTPWalletJSON('papertrade.example', 'https://localhost:2121', request)
    const client = new ReaderWalletClient(bridge, 'papertrade.example')
    const result = client.createAction({ description: 'Unlock PaperTrade page 5' })
    if (explicit) await expect(result).rejects.toMatchObject({ code: 'ERR_PERMISSION_DENIED' })
    else await expect(result).rejects.not.toMatchObject({ code: 'ERR_PERMISSION_DENIED' })
  })
})
