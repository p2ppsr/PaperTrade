import { Utils, type CreateActionOutput } from '@bsv/sdk'
import type { ReaderChain } from './readerNetwork'

export interface ReaderPaymentScope {
  chain: ReaderChain
  origin: string
  peer: string
}

export interface QuotedPage {
  // The journal key scopes access to this publication, page and hashed profile.
  key: string
  scope: ReaderPaymentScope
}

export function requireQuotedPage (quote: QuotedPage, key: string, scope?: ReaderPaymentScope): void {
  if (scope == null || quote.key !== key || quote.scope.chain !== scope.chain || quote.scope.peer !== scope.peer || quote.scope.origin !== scope.origin) {
    throw new Error('The page or wallet changed. Check access again. Nothing was sent.')
  }
}

export interface SavedReaderPayment {
  id: string
  scope: ReaderPaymentScope
  header?: string
}

const STORE = 'purchases'
const MAX_TRANSACTION_BYTES = 16 * 1024 * 1024

async function journal<T> (mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('papertrade-reader-payments', 1)
    request.onupgradeneeded = () => { request.result.createObjectStore(STORE) }
    request.onsuccess = () => { resolve(request.result) }
    request.onerror = () => { reject(request.error) }
  })
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode)
      const request = operation(tx.objectStore(STORE))
      tx.oncomplete = () => { resolve(request.result) }
      tx.onabort = () => { reject(tx.error ?? request.error) }
    })
  } finally {
    db.close()
  }
}

export async function reserveReaderPayment (key: string, scope: ReaderPaymentScope): Promise<SavedReaderPayment> {
  const payment = { id: crypto.randomUUID(), scope }
  await journal('readwrite', store => store.add(payment, key))
  return payment
}

export async function readReaderPayment (key: string): Promise<SavedReaderPayment | undefined> {
  const saved: unknown = await journal('readonly', store => store.get(key))
  return saved as SavedReaderPayment | undefined
}

export async function clearReaderPayment (key: string, id: string): Promise<void> {
  await updateReaderPayment(key, id, (store) => { store.delete(key) })
}

export async function saveReaderPayment (key: string, id: string, header: string): Promise<void> {
  await updateReaderPayment(key, id, (store, payment) => { store.put({ ...payment, header }, key) })
}

async function updateReaderPayment (
  key: string,
  id: string,
  update: (store: IDBObjectStore, payment: SavedReaderPayment) => void
): Promise<void> {
  await journal('readwrite', store => {
    const request = store.get(key)
    request.onsuccess = () => {
      const current = request.result as SavedReaderPayment | undefined
      if (current?.id === id) update(store, current)
    }
    return request
  })
}

export function matchingReaderPayment (saved: SavedReaderPayment | undefined, scope: ReaderPaymentScope): string | undefined {
  if (saved?.scope?.chain !== scope.chain || saved.scope.origin !== scope.origin || saved.scope.peer !== scope.peer ||
      typeof saved.header !== 'string' || saved.header.length > MAX_TRANSACTION_BYTES * 2) return undefined
  return saved.header
}

export function matchingReaderIntent (saved: SavedReaderPayment | undefined, scope: ReaderPaymentScope): string | undefined {
  if (saved?.scope?.chain !== scope.chain || saved.scope.origin !== scope.origin || saved.scope.peer !== scope.peer ||
      typeof saved.id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(saved.id)) return undefined
  return saved.id
}

export function readerPaymentDerivation (recipient: CreateActionOutput, peer: string): { derivationPrefix: string, derivationSuffix: string } | undefined {
  try {
    const instruction = JSON.parse(recipient.customInstructions ?? '') as Record<string, unknown>
    const { derivationPrefix, derivationSuffix, payee } = instruction
    if (payee !== peer || typeof derivationPrefix !== 'string' || typeof derivationSuffix !== 'string' ||
        derivationPrefix.length === 0 || derivationSuffix.length === 0) return undefined
    return { derivationPrefix, derivationSuffix }
  } catch {
    return undefined
  }
}

export function readerPaymentHeader (recipient: CreateActionOutput, tx: number[] | Uint8Array, peer: string): string | undefined {
  if (tx.length === 0 || tx.length > MAX_TRANSACTION_BYTES) return undefined
  const derivation = readerPaymentDerivation(recipient, peer)
  return derivation == null ? undefined : JSON.stringify({ ...derivation, transaction: Utils.toBase64(Array.from(tx)) })
}
