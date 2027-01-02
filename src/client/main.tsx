import React, { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter, Link, Route, Routes, useLocation, useNavigate, useParams } from 'react-router-dom'
import { AuthFetch, Hash, Utils, type WalletClient } from '@bsv/sdk'
import { Activity, BookOpen, Check, ExternalLink, FileText, Github, HelpCircle, Home, Image, Info, Library, MessageCircle, Monitor, Palette, Pause, Play, RefreshCw, Search, Settings, Share2, SlidersHorizontal, Smartphone, Square, Upload, User, Volume2, X } from 'lucide-react'
import './styles.css'
import { listedPagePrice, pageTerms, ReaderAccess, readerReceipt, type PageOffer } from './ReaderAccessView'
import {
  buildUsercomFeedback,
  buildUsercomSignal,
  cleanUsercomContext,
  signalSeverity,
  type UsercomRuntime,
  type UsercomSignalPayload,
  USERCOM_SIGNAL_ENDPOINT,
  USERCOM_SUBMIT_ENDPOINT
} from './usercom'
import {
  buildPaidPageAccessStartedTelemetry,
  buildReaderPageLoadedTelemetry,
  normalizeReaderPageAccessMode,
  type ReaderPageAccessMode
} from './readerTelemetry'
import {
  normalizeWalletResult,
  walletFailureSeverity,
  walletHttpFailureSeverity,
  walletTransactionSummary
} from './walletCompatibility'
import {
  loadReaderSpeechPreferences,
  saveReaderSpeechPreferences,
  speechChunks,
  type ReaderSpeechPreferences
} from './readerSpeech'
import { shouldShowAdminNavigation } from './navigation'
import { assertPaperTradeWalletNetwork, checkReaderNetwork, readPaperTradeServerChain, readPaperTradeServerNetwork, readerWalletIsSwitchingProfiles, readerWalletNeedsSignIn, type ReaderChain } from './readerNetwork'
import { clearReaderSession, dispatchReaderAction, readerAccessSession, readerAccessWasDeclined, readerAuthFetch, readerCheckout, ReaderPaymentDeclinedError, ReaderReceiptDeclinedError, restoreReaderPaymentHeader, retryReaderPayment } from './readerCheckout'
import { clearReaderVisit, currentReaderVisit, fetchReaderVisitPage, startReaderVisit, WALLET_CONTEXT_CHANGED } from './readerAccess'
import { bindReaderPurchase, DesktopWalletUnavailable, ReaderWalletClient } from './readerWalletClient'
import {
  clearReaderPayment, matchingReaderIntent, matchingReaderPayment, readerPaymentDerivation, readerPaymentHeader, readReaderPayment,
  requireQuotedPage, reserveReaderPayment, saveReaderPayment, type QuotedPage, type ReaderPaymentScope, type SavedReaderPayment
} from './readerPaymentJournal'
import { READER_ACCESS_VERSION } from '../shared/readerAccess'

const IdentityCard = lazy(async () => {
  const library = await import('@bsv/identity-react')
  return { default: library.IdentityCard }
})

type WalletSubstrate = 'auto' | 'json-api' | 'secure-json-api' | 'react-native' | 'Cicada' | 'XDM' | 'window.CWI'

interface Status {
  setupComplete: boolean
  identityKey?: string
  isAdmin: boolean
  mode: 'private_publish' | 'public_submissions'
  pricePerPageSats: number
  commissionBps: number
  displayUnit: 'sats' | 'usd_cents'
  walletStorageUrl: string
  walletChain: ReaderChain
  serverPublicKey?: string
  appearance: Appearance
}

interface Appearance {
  serverName: string
  newsstandLabel: string
  tagline: string
  metaTitle: string
  metaDescription: string
  theme: {
    primary: string
    accent: string
    background: string
    surface: string
    text: string
    muted: string
    border: string
  }
  logoUrl?: string | null
  iconUrl?: string | null
  ogImageUrl?: string | null
}

interface Publication {
  id: string
  title: string
  description?: string
  authorName?: string
  authorIdentityKey: string
  pageCount: number
  publishedAt?: string
  coverUrl?: string
  isLibraryWork?: boolean
  sourceName?: string
  sourceUrl?: string
}

interface AuthorProfile {
  identity_key: string
  display_name: string
  bio?: string | null
  avatar_url?: string | null
  display_unit?: 'sats' | 'usd_cents' | null
}

function postNativeQaMarker (id: string, task: string): void {
  const nativeWebView = (window as Window & {
    ReactNativeWebView?: { postMessage?: (message: string) => void }
  }).ReactNativeWebView
  if (typeof nativeWebView?.postMessage !== 'function') return
  nativeWebView.postMessage(JSON.stringify({
    type: 'P0_QA_MARKER',
    id,
    task
  }))
}

interface AuthorPayoutPayload {
  payoutId: string
  amountSats: number
  txBase64: string
  outputIndex: number
  derivationPrefix: string
  derivationSuffix: string
  serverIdentityKey: string
  status: string
}

interface AdminPublication {
  id: string
  title: string
  description?: string | null
  display_name?: string | null
  author_identity_key: string
  status: string
  page_count: number
  updated_at?: string
  published_at?: string | null
}

interface AdminUser {
  identity_key: string
  added_by?: string | null
  created_at?: string
}

interface ServerWallet {
  serverPublicKey: string
  balanceSats: number
}

interface ClientEvent {
  id: string
  event_name: string
  severity: 'info' | 'warn' | 'error' | 'fatal'
  session_id?: string | null
  identity_key?: string | null
  route?: string | null
  path?: string | null
  platform?: string | null
  connection_type?: string | null
  duration_ms?: number | null
  request_id?: string | null
  received_at?: string
  context?: string | null
}

interface AdminSettings {
  mode: 'private_publish' | 'public_submissions'
  pricePerPageSats: number
  commissionBps: number
  displayUnit: 'sats' | 'usd_cents'
  walletStorageUrl: string
}

const API = '/api'
const WALLET_ORIGINATOR = (import.meta as any).env?.VITE_WALLET_ORIGINATOR ?? window.location.hostname
const WALLET_SUBSTRATE_OVERRIDE = (import.meta as any).env?.VITE_WALLET_SUBSTRATE as string | undefined
const APP_RELEASE = (import.meta as any).env?.VITE_APP_VERSION ?? 'browser'
const TELEMETRY_ENDPOINT = `${API}/telemetry`
const GET_METANET_DOWNLOADS_URL = 'https://getmetanet.com/downloads'
const METANET_EXPLORER_IOS_URL = 'https://apps.apple.com/us/app/metanet-explorer/id6752445658'
const METANET_EXPLORER_ANDROID_URL = 'https://play.google.com/store/apps/details?id=app.metanet.explorer'
const BSV_BROWSER_ANDROID_URL = 'https://play.google.com/store/apps/details?id=org.bsvassociation.browser'
const BSV_BROWSER_URL = 'https://desktop.bsvb.tech/'
const PAPERTRADE_GITHUB_URL = 'https://github.com/p2ppsr/PaperTrade'
let activeWalletRequestContext: Record<string, unknown> = {}
let activeWalletRequestContextToken = 0
let cachedWalletSubstrate: WalletSubstrate | null = null
const responsiveWallets = new WeakSet<WalletClient>()
let cachedWallet: ReaderWalletClient | null = null
let cachedAuthFetch: AuthFetch | null = null

function clearReaderConnections (): void {
  clearReaderVisit()
  clearReaderSession()
}

window.addEventListener(WALLET_CONTEXT_CHANGED, clearReaderConnections)
window.addEventListener('pagehide', clearReaderConnections)
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && hasEmbeddedWalletBridge()) clearReaderConnections()
})
interface ReaderPageImage {
  src: string
  revokeOnEvict: boolean
  accessMode: ReaderPageAccessMode
  text: string
}
const readerPageImageCache = new Map<string, ReaderPageImage>()
const READER_PAGE_BLOB_CACHE_LIMIT = 50
const TELEMETRIED_WALLET_METHODS = new Set([
  'getPublicKey',
  'createHmac',
  'verifyHmac',
  'createSignature',
  'verifySignature',
  'encrypt',
  'decrypt',
  'createAction',
  'signAction',
  'abortAction',
  'internalizeAction',
  'listActions',
  'listOutputs',
  'relinquishOutput',
  'acquireCertificate',
  'listCertificates',
  'proveCertificate',
  'relinquishCertificate',
  'discoverByIdentityKey',
  'discoverByAttributes',
  'isAuthenticated',
  'waitForAuthentication',
  'getHeight',
  'getHeaderForHeight',
  'getNetwork',
  'getVersion'
])
const DEFAULT_APPEARANCE: Appearance = {
  serverName: 'PaperTrade',
  newsstandLabel: 'Newsstand',
  tagline: 'Start reading free. Continue page by page when you are ready.',
  metaTitle: 'PaperTrade | BSV per-page publishing newsstand',
  metaDescription: 'PaperTrade is a reader-first BSV newsstand for independent writing, with free first-page previews and page-by-page access.',
  theme: {
    primary: '#1f4f46',
    accent: '#b2772c',
    background: '#f7f5ef',
    surface: '#ffffff',
    text: '#20231f',
    muted: '#5c6570',
    border: '#ddd8ca'
  },
  logoUrl: null,
  iconUrl: null,
  ogImageUrl: null
}

interface WalletOption {
  label: string
  description: string
  href: string
  icon: 'phone' | 'desktop'
}

function resetWalletClients (reason: string): void {
  cachedWallet = null
  cachedAuthFetch = null
  cachedWalletSubstrate = null
  clearReaderConnections()
  activeWalletRequestContext = {}
  activeWalletRequestContextToken += 1
  postTelemetry('wallet.client_reset', 'warn', { context: { reason } })
}

function getWallet (): ReaderWalletClient {
  const substrate = getWalletSubstrate()
  if (cachedWallet == null || cachedWalletSubstrate !== substrate) {
    cachedWalletSubstrate = substrate
    cachedWallet = instrumentWalletForTelemetry(new ReaderWalletClient(substrate, WALLET_ORIGINATOR))
    cachedAuthFetch = null
    postTelemetry('wallet.client_created', 'info', { context: { walletSubstrate: substrate } })
  }
  return cachedWallet
}

function getAuthFetch (): AuthFetch {
  if (cachedAuthFetch == null) {
    cachedAuthFetch = new AuthFetch(getWallet(), undefined, undefined, WALLET_ORIGINATOR)
    postTelemetry('wallet.auth_fetch_created', 'info', { context: { walletSubstrate: cachedWalletSubstrate ?? getWalletSubstrate() } })
  }
  return cachedAuthFetch
}

function summarizeWalletResult (result: unknown): Record<string, unknown> {
  if (result == null || typeof result !== 'object') return { resultType: typeof result }
  const value = result as Record<string, unknown>
  return cleanContext({
    resultType: 'object',
    accepted: typeof value.accepted === 'boolean' ? value.accepted : undefined,
    ...walletTransactionSummary(result),
    hasTransactionId: typeof value.txid === 'string',
    hasSignableTransaction: value.signableTransaction != null,
    outputCount: Array.isArray(value.outputs) ? value.outputs.length : undefined,
    actionCount: Array.isArray(value.actions) ? value.actions.length : undefined,
    certificateCount: Array.isArray(value.certificates) ? value.certificates.length : undefined,
    publicKeyLength: typeof value.publicKey === 'string' ? value.publicKey.length : undefined,
    network: typeof value.network === 'string' ? value.network : undefined,
    version: typeof value.version === 'string' ? value.version : undefined
  })
}

function instrumentWalletForTelemetry<T extends WalletClient> (wallet: T, purchaseSignal?: AbortSignal): T {
  const instrumented = new Proxy(wallet as unknown as Record<string, unknown>, {
    get (target, property, receiver) {
      const value = Reflect.get(target, property, receiver)
      if (typeof property !== 'string' || typeof value !== 'function' || !TELEMETRIED_WALLET_METHODS.has(property)) return value
      return async (...args: unknown[]) => {
        const startedAt = performance.now()
        const requestContext = { ...activeWalletRequestContext }
        postTelemetry('wallet.method_started', 'info', {
          context: {
            ...requestContext,
            walletMethod: property
          }
        })
        try {
          const check = async (): Promise<void> => {
            await assertPaperTradeWalletNetwork(await readPaperTradeServerChain(purchaseSignal), wallet)
          }
          let rawResult: unknown
          if (property === 'createAction' && purchaseSignal != null) {
            rawResult = await dispatchReaderAction(check, async () => value.apply(target, args), purchaseSignal)
          } else {
            if (property === 'createAction' || property === 'signAction') await check()
            rawResult = await value.apply(target, args)
          }
          const result = normalizeWalletResult(property, rawResult)
          if (property === 'getNetwork' || property === 'getPublicKey') responsiveWallets.add(instrumented)
          postTelemetry('wallet.method_finished', 'info', {
            durationMs: performance.now() - startedAt,
            context: {
              ...requestContext,
              walletMethod: property,
              ...summarizeWalletResult(result)
            }
          })
          return result
        } catch (err) {
          const message = err instanceof Error ? err.message : typeof err === 'string' ? err : 'Wallet method failed'
          const signedOut = err instanceof DesktopWalletUnavailable && err.signedOut
          postTelemetry('wallet.method_failed', signedOut ? 'info' : walletFailureSeverity(message, hasEmbeddedWalletBridge()), {
            durationMs: performance.now() - startedAt,
            context: {
              ...requestContext,
              walletMethod: property,
              message
            }
          })
          throw err
        }
      }
    }
  }) as unknown as T
  return instrumented
}

function hasReactNativeWalletBridge (): boolean {
  const maybeWindow = window as Window & { ReactNativeWebView?: { postMessage?: unknown } }
  return typeof maybeWindow.ReactNativeWebView?.postMessage === 'function'
}

function hasWindowCwiWalletBridge (): boolean {
  return typeof (window as Window & { CWI?: unknown }).CWI === 'object'
}

function hasEmbeddedWalletBridge (): boolean {
  return hasReactNativeWalletBridge() || hasWindowCwiWalletBridge()
}

function usesExternalMacWallet (): boolean {
  return getWalletSubstrate() === 'auto' && /Macintosh/i.test(window.navigator.userAgent) &&
    window.navigator.maxTouchPoints < 2
}

function hasResponsiveWallet (): boolean {
  return hasEmbeddedWalletBridge() || (cachedWallet != null && responsiveWallets.has(cachedWallet))
}

function getWalletSubstrate (): WalletSubstrate {
  if (WALLET_SUBSTRATE_OVERRIDE != null && WALLET_SUBSTRATE_OVERRIDE !== '') return WALLET_SUBSTRATE_OVERRIDE as WalletSubstrate
  if (hasWindowCwiWalletBridge()) return 'window.CWI'
  if (hasReactNativeWalletBridge()) return 'react-native'
  return 'auto'
}

function absoluteRequestUrl (url: string): string {
  return new URL(url, window.location.origin).toString()
}

async function fileToBase64 (file: File): Promise<string> {
  return await new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('Could not read file'))
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : ''
      resolve(result.includes(',') ? result.split(',')[1] : result)
    }
    reader.readAsDataURL(file)
  })
}

async function uploadJsonFile (url: string, file: File, extra?: Record<string, unknown>): Promise<Response> {
  return await authFetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      fileName: file.name,
      mimeType: file.type === '' ? 'application/octet-stream' : file.type,
      dataBase64: await fileToBase64(file),
      ...extra
    })
  })
}

function paymentUnitLabel (unit: 'sats' | 'usd_cents'): string {
  return unit === 'usd_cents' ? 'USD cents' : 'sats'
}

function setClientMeta (title: string, description: string): void {
  document.title = title
  const descriptionTag = document.querySelector<HTMLMetaElement>('meta[name="description"]')
  if (descriptionTag != null) descriptionTag.content = description
}

function appearanceFromStatus (status: Status | null): Appearance {
  return {
    ...DEFAULT_APPEARANCE,
    ...(status?.appearance ?? {}),
    theme: {
      ...DEFAULT_APPEARANCE.theme,
      ...(status?.appearance?.theme ?? {})
    }
  }
}
const mountedIdentityCardKeys = new Set<string>()

function appearanceStyle (appearance: Appearance): React.CSSProperties {
  const style: React.CSSProperties & Record<string, string> = {
    '--pt-primary': appearance.theme.primary,
    '--pt-accent': appearance.theme.accent,
    '--pt-background': appearance.theme.background,
    '--pt-surface': appearance.theme.surface,
    '--pt-text': appearance.theme.text,
    '--pt-muted': appearance.theme.muted,
    '--pt-border': appearance.theme.border
  }
  return style
}

async function sharePaperTrade ({ title, text, path }: { title: string, text: string, path: string }): Promise<string> {
  const url = new URL(path, window.location.origin).toString()
  if (typeof navigator.share === 'function') {
    await navigator.share({ title, text, url })
    return 'Shared.'
  }
  await navigator.clipboard.writeText(url)
  return 'Link copied.'
}

function isAbortError (err: unknown): boolean {
  return err instanceof DOMException
    ? err.name === 'AbortError'
    : err instanceof Error && err.name === 'AbortError'
}

type WalletRequestOptions = RequestInit & {
  paymentRetryAttempts?: number
  allowPayments?: boolean
  expectedIdentityKey?: string
}

async function authFetch (
  url: string,
  init?: WalletRequestOptions,
  action = 'complete this wallet request',
  fetchClient = getAuthFetch
): Promise<Response> {
  const request = async (): Promise<Response> => {
    const startedAt = performance.now()
    const requestUrl = absoluteRequestUrl(url)
    const method = init?.method ?? 'GET'
    postTelemetry('wallet.request_started', 'info', {
      context: { method, url: new URL(requestUrl).pathname }
    })
    const previousWalletContext = activeWalletRequestContext
    const contextToken = activeWalletRequestContextToken + 1
    activeWalletRequestContextToken = contextToken
    activeWalletRequestContext = { method, url: new URL(requestUrl).pathname, action }
    try {
      const fetcher = fetchClient()
      postSignal('wallet.prompt_shown', {
        surface: 'wallet',
        tags: [`action:${tagValue(action)}`, `method:${method.toLowerCase()}`],
        context: { action, method, path: new URL(requestUrl).pathname }
      })
      const response = await fetcher.fetch(requestUrl, init as any)
      postTelemetry(response.ok ? 'wallet.request_finished' : 'wallet.request_http_error', response.ok ? 'info' : walletHttpFailureSeverity(response.status), {
        durationMs: performance.now() - startedAt,
        requestId: response.headers.get('x-papertrade-request-id'),
        context: {
          method,
          url: new URL(requestUrl).pathname,
          status: response.status
        }
      })
      postSignal(response.ok ? 'wallet.action_succeeded' : 'wallet.action_failed', {
        surface: 'wallet',
        tags: [`action:${tagValue(action)}`, `method:${method.toLowerCase()}`, response.ok ? 'status:success' : 'status:http_error'],
        context: {
          action,
          method,
          path: new URL(requestUrl).pathname,
          status: response.status,
          durationMs: Math.round(performance.now() - startedAt),
          requestId: response.headers.get('x-papertrade-request-id')
        }
      })
      return response
    } catch (err) {
      if (isAbortError(err)) {
        postTelemetry('wallet.request_aborted', 'info', {
          durationMs: performance.now() - startedAt,
          context: {
            method,
            url: new URL(requestUrl).pathname,
            action
          }
        })
        throw err
      }
      const normalized = normalizeWalletTransportError(err)
      const failureSeverity = walletFailureSeverity(normalized.message, hasEmbeddedWalletBridge())
      postTelemetry('wallet.request_failed', failureSeverity, {
        durationMs: performance.now() - startedAt,
        context: {
          method,
          url: new URL(requestUrl).pathname,
          message: normalized.message
        }
      })
      postSignal('wallet.action_failed', {
        surface: 'wallet',
        tags: [`action:${tagValue(action)}`, `method:${method.toLowerCase()}`, failureSeverity === 'error' ? 'status:failed' : 'status:unavailable'],
        context: {
          action,
          method,
          path: new URL(requestUrl).pathname,
          message: normalized.message,
          durationMs: Math.round(performance.now() - startedAt)
        }
      })
      throw normalized
    } finally {
      if (activeWalletRequestContextToken === contextToken) activeWalletRequestContext = previousWalletContext
    }
  }
  const requestWithAuthRetry = async (): Promise<Response> => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await request()
      if (response.status !== 401 || attempt > 0 || init?.allowPayments === true || !hasEmbeddedWalletBridge()) return response

      postTelemetry('wallet.request_unauthenticated_retry', 'warn', {
        requestId: response.headers.get('x-papertrade-request-id'),
        context: {
          method: init?.method ?? 'GET',
          url: new URL(absoluteRequestUrl(url)).pathname,
          action
        }
      })
      resetWalletClients('unauthenticated_response_retry')
    }

    return await request()
  }
  return await requestWithAuthRetry()
}

async function withWalletTelemetryContext<T> (context: Record<string, unknown>, fn: () => Promise<T>): Promise<T> {
  const previousWalletContext = activeWalletRequestContext
  const contextToken = activeWalletRequestContextToken + 1
  activeWalletRequestContextToken = contextToken
  activeWalletRequestContext = context
  try {
    return await fn()
  } finally {
    if (activeWalletRequestContextToken === contextToken) activeWalletRequestContext = previousWalletContext
  }
}

function withFormatJson (url: string): string {
  return `${url}${url.includes('?') ? '&' : '?'}format=json`
}

function readerPageCacheKey (publicationId: string, pageNumber: number): string {
  return `${publicationId}:${pageNumber}`
}

function revokeReaderPageImage (image: ReaderPageImage | undefined): void {
  if (image?.revokeOnEvict === true) URL.revokeObjectURL(image.src)
}

function rememberReaderPageImage (publicationId: string, pageNumber: number, image: ReaderPageImage): void {
  const key = readerPageCacheKey(publicationId, pageNumber)
  revokeReaderPageImage(readerPageImageCache.get(key))
  readerPageImageCache.delete(key)
  readerPageImageCache.set(key, image)
  while (readerPageImageCache.size > READER_PAGE_BLOB_CACHE_LIMIT) {
    const oldest = readerPageImageCache.keys().next().value
    if (oldest == null) break
    revokeReaderPageImage(readerPageImageCache.get(oldest))
    readerPageImageCache.delete(oldest)
  }
}

function cachedReaderPageImage (publicationId: string, pageNumber: number): ReaderPageImage | undefined {
  const key = readerPageCacheKey(publicationId, pageNumber)
  const image = readerPageImageCache.get(key)
  if (image == null) return undefined
  readerPageImageCache.delete(key)
  readerPageImageCache.set(key, image)
  return image
}

async function pageFetch (
  url: string,
  publication: string,
  pageNumber: number,
  signal: AbortSignal,
  bindProfile: (identity: string, scope?: ReaderPaymentScope) => Promise<SavedReaderPayment | undefined>,
  request: { authorize?: ReturnType<typeof readerCheckout>, recheckIdentity?: boolean, standardWallet?: boolean, retryOriginal?: boolean }
): Promise<{ response: Response, chain?: ReaderChain }> {
  const pageUrl = withFormatJson(url)
  if (pageNumber === 1) return { response: await fetch(pageUrl, { signal }) }
  const { chain, peerIdentity, readerOrigin, accessVersion } = await readPaperTradeServerNetwork(signal)
  const { authorize, recheckIdentity, standardWallet, retryOriginal } = request
  const purchase = authorize != null
  const currentWallet = getWallet()
  const origin = window.location.origin
  const paymentScope = peerIdentity == null ? undefined : { chain, origin, peer: peerIdentity }
  const readerScope = !purchase && standardWallet !== true && peerIdentity != null && readerOrigin === origin && accessVersion === READER_ACCESS_VERSION
    ? { chain, peerIdentity, origin, publication }
    : undefined
  const observesWalletContext = (window as Window & { metanetWalletContextEvents?: boolean }).metanetWalletContextEvents === true
  if (readerScope != null && observesWalletContext && recheckIdentity !== true && retryOriginal !== true) {
    const visit = currentReaderVisit(currentWallet, readerScope)
    if (visit != null) {
      await bindProfile(visit.profile, paymentScope)
      return { chain, response: await fetchReaderVisitPage(pageUrl, visit, signal) }
    }
  }
  if (purchase || retryOriginal === true) await assertPaperTradeWalletNetwork(chain, currentWallet)
  else await checkReaderNetwork(chain, currentWallet, signal)
  const { publicKey: identity } = await currentWallet.getPublicKey({ identityKey: true })
  const original = await bindProfile(identity, paymentScope)
  signal.throwIfAborted()
  if (retryOriginal === true) {
    if (paymentScope == null) {
      throw new Error('No original payment is ready to retry. Check access with the original wallet.')
    }
    const url = absoluteRequestUrl(pageUrl)
    const scope = {
      chain, profile: identity, origin, peerIdentity: paymentScope.peer, originator: WALLET_ORIGINATOR
    }
    let header = matchingReaderPayment(original, paymentScope)
    if (header == null) {
      const intent = matchingReaderIntent(original, paymentScope)
      if (intent == null) throw new Error('No original payment is ready to retry. Check access with the original wallet.')
      header = await restoreReaderPaymentHeader(url, currentWallet, scope, intent, signal)
    }
    const response = await retryReaderPayment(url, currentWallet, scope, header, signal)
    return { chain, response }
  }
  if (readerScope != null) {
    const visit = currentReaderVisit(currentWallet, readerScope, identity) ??
      await startReaderVisit(currentWallet, readerScope, identity, API, WALLET_ORIGINATOR, signal)
    return { chain, response: await fetchReaderVisitPage(pageUrl, visit, signal) }
  }
  const wallet = purchase
    ? instrumentWalletForTelemetry(await bindReaderPurchase(currentWallet, identity, chain === 'main' ? 'mainnet' : 'testnet'), signal)
    : currentWallet
  signal.throwIfAborted()
  const response = await authFetch(purchase ? pageUrl : `${pageUrl}&purchase=check`,
    { signal, method: purchase ? 'POST' : 'GET', paymentRetryAttempts: 1, allowPayments: purchase, expectedIdentityKey: peerIdentity },
    purchase ? 'unlock this page' : 'check access to this page',
    () => {
      if (authorize == null) {
        return readerAccessSession(wallet, { chain, profile: identity, origin: window.location.origin, peerIdentity, originator: WALLET_ORIGINATOR })
      }
      const authorizeOnCurrentChain = (create: typeof wallet.createAction): typeof create => {
        const createPayment = authorize(create)
        return async (...args: Parameters<typeof create>) => {
          await assertPaperTradeWalletNetwork(chain, wallet)
          if ((await wallet.getPublicKey({ identityKey: true })).publicKey !== identity) {
            throw new Error('Your wallet changed. Check access again.')
          }
          return await createPayment(...args)
        }
      }
      return readerAuthFetch(wallet, { profile: identity, originator: WALLET_ORIGINATOR }, authorizeOnCurrentChain, async (input, init) => {
        signal.throwIfAborted()
        return await fetch(input, { ...init, signal, redirect: 'error' })
      })
    })
  if (!purchase && response.status !== 401 && peerIdentity != null && response.headers.get('x-bsv-auth-identity-key')?.toLowerCase() !== peerIdentity) {
    clearReaderSession()
    throw new Error('PaperTrade could not verify this reader connection. Check access again.')
  }
  return { response, chain }
}

async function responseToPageImage (res: Response, fallbackMessage: string, expectJson = false, signal?: AbortSignal): Promise<ReaderPageImage> {
  if (!res.ok) {
    const json = await res.json().catch(() => ({}))
    throw new Error(json.message ?? json.description ?? `${fallbackMessage} with HTTP ${res.status}`)
  }
  const contentType = res.headers.get('content-type') ?? ''
  if (expectJson || contentType.includes('application/json')) {
    postTelemetry('reader.page_json_parse_started', 'info', {
      context: { contentType }
    })
    const json = await res.json() as Record<string, unknown>
    postTelemetry('reader.page_json_parse_finished', 'info', {
      context: {
        hasImageUrl: typeof json.imageUrl === 'string',
        hasDataBase64: typeof json.dataBase64 === 'string' && json.dataBase64 !== ''
      }
    })
    const mimeType = typeof json.mimeType === 'string' ? json.mimeType : ''
    const dataBase64 = typeof json.dataBase64 === 'string' ? json.dataBase64 : ''
    const accessMode = normalizeReaderPageAccessMode(json.pageAccessMode ?? json.accessMode)
    const text = typeof json.text === 'string' ? json.text : ''
    if (typeof json.imageUrl === 'string') {
      postTelemetry('reader.page_image_url_fetch_started', 'info', {
        context: { path: new URL(absoluteRequestUrl(json.imageUrl)).pathname }
      })
      const imageResponse = await fetch(absoluteRequestUrl(json.imageUrl), { cache: 'no-store', signal })
      const image = await responseToPageImage(imageResponse, fallbackMessage)
      postTelemetry('reader.page_image_url_fetch_finished', 'info', {
        context: { path: new URL(absoluteRequestUrl(json.imageUrl)).pathname }
      })
      return { ...image, accessMode, text }
    }
    if (mimeType === 'image/png' && dataBase64 !== '') {
      return { src: `data:${mimeType};base64,${dataBase64}`, revokeOnEvict: false, accessMode, text }
    }
    throw new Error(`${fallbackMessage}: server did not return a rendered page image`)
  }
  const blob = await res.blob()
  const header = new Uint8Array(await blob.slice(0, 8).arrayBuffer())
  const isPng = header.length >= 8 &&
    header[0] === 0x89 &&
    header[1] === 0x50 &&
    header[2] === 0x4e &&
    header[3] === 0x47 &&
    header[4] === 0x0d &&
    header[5] === 0x0a &&
    header[6] === 0x1a &&
    header[7] === 0x0a
  if (!isPng) throw new Error(`${fallbackMessage}: server did not return a rendered page image`)
  return {
    src: URL.createObjectURL(blob),
    revokeOnEvict: true,
    accessMode: normalizeReaderPageAccessMode(res.headers.get('x-papertrade-page-access')),
    text: ''
  }
}

function randomId (): string {
  const bytes = new Uint8Array(12)
  crypto.getRandomValues(bytes)
  return Array.from(bytes).map(byte => byte.toString(16).padStart(2, '0')).join('')
}

function getStoredId (storage: Storage, key: string): string {
  const id = randomId()
  try {
    const existing = storage.getItem(key)
    if (existing != null && existing !== '') return existing
    storage.setItem(key, id)
  } catch {
    return id
  }
  return id
}

function anonymousId (): string {
  return getStoredId(window.localStorage, 'papertrade_anonymous_id')
}

function sessionId (): string {
  return getStoredId(window.sessionStorage, 'papertrade_session_id')
}

function tagValue (value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64)
}

function cleanContext (context: Record<string, unknown>): Record<string, unknown> {
  return cleanUsercomContext(context)
}

function connectionType (): string | undefined {
  const connection = (navigator as Navigator & { connection?: { effectiveType?: string, type?: string } }).connection
  return connection?.effectiveType ?? connection?.type
}

function postTelemetry (
  name: string,
  severity: 'info' | 'warn' | 'error' | 'fatal' = 'info',
  metadata: { durationMs?: number, requestId?: string | null, context?: Record<string, unknown> } = {}
): void {
  try {
    const payload = {
      name,
      severity,
      anonymousId: anonymousId(),
      sessionId: sessionId(),
      route: window.location.pathname,
      path: `${window.location.pathname}${window.location.search}`,
      referrer: document.referrer === '' ? undefined : document.referrer,
      userAgent: window.navigator.userAgent,
      platform: window.navigator.platform,
      connectionType: connectionType(),
      durationMs: metadata.durationMs,
      requestId: metadata.requestId,
      releaseVersion: APP_RELEASE,
      occurredAt: new Date().toISOString(),
      context: cleanContext({
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        devicePixelRatio: window.devicePixelRatio,
        online: navigator.onLine,
        walletSubstrate: getWalletSubstrate(),
        hasReactNativeWalletBridge: hasReactNativeWalletBridge(),
        hasWindowCwiWalletBridge: hasWindowCwiWalletBridge(),
        ...metadata.context
      })
    }
    const body = JSON.stringify(payload)
    if (navigator.sendBeacon != null && body.length < 64000) {
      const sent = navigator.sendBeacon(TELEMETRY_ENDPOINT, new Blob([body], { type: 'application/json' }))
      if (sent) return
    }
    void fetch(TELEMETRY_ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      keepalive: true
    }).catch(() => undefined)
  } catch {}
}

function normalizeWalletTransportError (err: unknown): Error {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  const lower = raw.toLowerCase()
  const isTransportFailure = lower === 'load failed' ||
    lower.includes('failed to fetch') ||
    lower.includes('networkerror') ||
    lower.includes('communication substrate') ||
    lower.includes('no wallet available') ||
    lower.includes('reactnativewebview property') ||
    lower.includes('window.cwi')
  if (!isTransportFailure) return err instanceof Error ? err : new Error(raw === '' ? 'Wallet request failed' : raw)
  if (hasResponsiveWallet()) {
    return new Error('The wallet connection was interrupted. Finish any open wallet request, then check access again.')
  }
  return new Error('PaperTrade couldn’t connect to a wallet. Open your wallet or check your browser connection, then try again.')
}

function usercomRuntime (): UsercomRuntime {
  const currentSessionId = sessionId()
  return {
    url: window.location.href,
    path: `${window.location.pathname}${window.location.search}`,
    referrer: document.referrer === '' ? undefined : document.referrer,
    anonymousId: anonymousId(),
    sessionId: currentSessionId,
    userAgent: window.navigator.userAgent,
    releaseVersion: APP_RELEASE,
    walletSubstrate: getWalletSubstrate(),
    diagnosticId: currentSessionId
  }
}

function usercomMetadata ({ name = 'event', surface, tags = [], context = {} }: { name?: string, surface: string, tags?: string[], context?: Record<string, unknown> }): UsercomSignalPayload {
  return buildUsercomSignal({ name, surface, tags, context }, usercomRuntime())
}

function postSignal (name: string, input: UsercomSignalPayload | { surface: string, tags?: string[], context?: Record<string, unknown> }): void {
  try {
    const metadata = 'source' in input ? { ...input, name } : usercomMetadata({ name, surface: input.surface, tags: input.tags, context: input.context })
    const tags = metadata.tags.map(String)
    const severity = signalSeverity(tags)
    postTelemetry(name, severity, {
      context: {
        surface: metadata.surface,
        tags,
        ...(typeof metadata.context === 'object' && metadata.context != null ? metadata.context : {})
      }
    })
    void fetch(USERCOM_SIGNAL_ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...metadata, name }),
      keepalive: true
    }).catch(() => undefined)
  } catch {}
}

function feedbackPayload (input: { surface: string, name?: string, email?: string, feedback: string, tags?: string[], context?: Record<string, unknown> }): Record<string, unknown> {
  return buildUsercomFeedback(input, usercomRuntime())
}

function friendlyErrorMessage (err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : fallback
  if (isWalletHelpMessage(raw)) {
    return `${raw}. PaperTrade needs a BRC100 wallet for protected actions and paid pages.`
  }
  return raw === '' ? fallback : raw
}

function isWalletHelpMessage (message: string): boolean {
  const lower = message.toLowerCase()
  return lower.includes('wallet connection') ||
    lower.includes('connect to a wallet') ||
    lower.includes('wallet request timed out') ||
    lower.includes('wallet setup is needed') ||
    lower.includes('no wallet available') ||
    lower.includes('communication substrate') ||
    lower.includes('brc100') ||
    lower.includes('payment') ||
    lower.includes('auth') ||
    lower.includes('identity') ||
    lower.includes('authenticate')
}

function platformWalletOptions (): WalletOption[] {
  const ua = window.navigator.userAgent.toLowerCase()
  const isIOS = /iphone|ipad|ipod/.test(ua)
  const isAndroid = ua.includes('android')
  const mobileOptions: WalletOption[] = [
    {
      label: 'Metanet Explorer for iOS',
      description: 'Best choice on iPhone and iPad. Browse PaperTrade inside the app and approve page payments there.',
      href: METANET_EXPLORER_IOS_URL,
      icon: 'phone'
    },
    {
      label: 'Metanet Explorer for Android',
      description: 'Android wallet browser for Metanet apps, identity, and micropayments.',
      href: METANET_EXPLORER_ANDROID_URL,
      icon: 'phone'
    },
    {
      label: 'BSV Browser',
      description: 'Compatible BRC100 browser with built-in identity and micropayments.',
      href: isAndroid ? BSV_BROWSER_ANDROID_URL : BSV_BROWSER_URL,
      icon: isAndroid ? 'phone' : 'desktop'
    }
  ]
  const desktopOptions: WalletOption[] = [
    {
      label: 'Get Metanet',
      description: 'Download the Metanet wallet/client for this device, then open PaperTrade again.',
      href: GET_METANET_DOWNLOADS_URL,
      icon: 'desktop'
    },
    {
      label: 'BSV Browser',
      description: 'Use a BRC100-compatible browser for wallet login, identity, and page payments.',
      href: BSV_BROWSER_URL,
      icon: 'desktop'
    }
  ]
  if (isIOS) return [mobileOptions[0], mobileOptions[2], desktopOptions[0]]
  if (isAndroid) return [mobileOptions[2], mobileOptions[1], desktopOptions[0]]
  return desktopOptions
}

function WalletHelp ({ message, freePageUrl, inline = false, onUseStandardWallet }: {
  message: string
  freePageUrl?: string
  inline?: boolean
  onUseStandardWallet?: () => void
}): JSX.Element | null {
  const [dismissed, setDismissed] = useState(false)
  useEffect(() => { setDismissed(false) }, [message])
  if (!inline && !isWalletHelpMessage(message)) return null
  if (!inline && dismissed) {
    return (
      <button className='button wallet-reopen' type='button' onClick={() => setDismissed(false)}>
        <Smartphone size={18} /> Wallet help
      </button>
    )
  }
  const options = platformWalletOptions()
  const hasWallet = hasResponsiveWallet()
  const externalMac = !hasWallet && usesExternalMacWallet()
  const macSetup = externalMac && (
    <>
      <p>Allow PaperTrade to connect to apps on your Mac if the browser asks. If you previously blocked it, allow local network access for this site in your browser’s site settings.</p>
      <p>In Metanet Client, choose <strong>Connect browser apps securely…</strong> from the app menu, then come back and select <strong>Check access</strong>.</p>
    </>
  )
  const walletOptions = !hasWallet && (
    <div className='wallet-options'>
      {options.map(option => (
        <a className='wallet-option' href={option.href} target='_blank' rel='noreferrer' key={option.label}>
          {option.icon === 'phone' ? <Smartphone size={20} /> : <Monitor size={20} />}
          <span>
            <strong>{option.label}</strong>
            <small>{option.description}</small>
          </span>
          <ExternalLink size={16} />
        </a>
      ))}
    </div>
  )
  if (inline) {
    return (
      <details className='page-text'>
        <summary>Wallet help</summary>
        <p>
          {hasWallet
            ? 'Sign in with the wallet profile you used for this page. If the wallet shows a request, review it there.'
            : 'Open PaperTrade in a compatible wallet browser to check your page access.'}
        </p>
        {macSetup}
        {walletOptions}
        {onUseStandardWallet != null && (
          <button className='button secondary' type='button' onClick={onUseStandardWallet}>Use standard wallet connection</button>
        )}
        {freePageUrl != null && <Link className='button secondary' to={freePageUrl}><BookOpen size={18} /> Read page 1 free</Link>}
      </details>
    )
  }
  return (
    <div className='wallet-popover-backdrop' role='presentation'>
      <section className='wallet-help' role='dialog' aria-label='Wallet help'>
        <button className='wallet-close' type='button' onClick={() => setDismissed(true)}>Close</button>
        <div className='wallet-help-copy'>
          <span className='step-label'>{hasWallet ? 'Wallet connected' : 'Wallet needed'}</span>
          <h2>{hasWallet ? 'Check your wallet' : 'Connect your wallet'}</h2>
          <p>
            {hasWallet
              ? 'Finish any open request in your wallet, then check access again.'
              : 'Open your wallet and allow your browser to connect. If you need a wallet, choose one below.'}
          </p>
        </div>
        {macSetup}
        {walletOptions}
        <div className='wallet-actions'>
          {freePageUrl != null && <Link className='button secondary' to={freePageUrl}><BookOpen size={18} /> Read page 1 free</Link>}
          <button type='button' onClick={() => window.location.reload()}><RefreshCw size={18} /> Retry</button>
        </div>
        <p className='hint'>Diagnostic ID: {sessionId()}</p>
      </section>
    </div>
  )
}

function looksLikeIdentityKey (value?: string | null): value is string {
  return typeof value === 'string' && /^[0-9a-fA-F]{66}$/.test(value)
}

function shortKey (value: string): string {
  return `${value.slice(0, 10)}...${value.slice(-6)}`
}

function IdentityPill ({ identityKey, label }: { identityKey?: string | null, label?: string | null }): JSX.Element {
  const canResolve = looksLikeIdentityKey(identityKey)
  const [renderCard, setRenderCard] = useState(false)
  useEffect(() => {
    setRenderCard(false)
    if (!canResolve) return
    const key = identityKey
    if (mountedIdentityCardKeys.has(key)) return
    mountedIdentityCardKeys.add(key)
    setRenderCard(true)
    return () => {
      mountedIdentityCardKeys.delete(key)
    }
  }, [canResolve, identityKey])
  if (!canResolve) return <span className='identity-fallback'>{label ?? 'Unknown identity'}</span>
  if (!renderCard) return <span className='identity-fallback'>{label ?? shortKey(identityKey)}</span>
  return (
    <div className='identity-card-wrap' title={label ?? shortKey(identityKey)}>
      <Suspense fallback={<span className='identity-fallback'>{label ?? shortKey(identityKey)}</span>}>
        <IdentityCard identityKey={identityKey} />
      </Suspense>
    </div>
  )
}

function PublicationByline ({ publication }: { publication: Publication }): JSX.Element {
  return (
    <span className='publication-byline'>
      <User size={16} />
      <span>By {publication.authorName ?? 'PaperTrade author'}</span>
      {publication.isLibraryWork === true && <em>Public-domain edition</em>}
    </span>
  )
}

function feedbackSurfaceForPath (pathname: string): string {
  if (pathname.startsWith('/publication/')) return 'publication'
  if (pathname.startsWith('/read/')) return 'reader'
  if (pathname.startsWith('/author')) return 'author'
  if (pathname.startsWith('/admin')) return 'admin'
  if (pathname.startsWith('/about')) return 'about'
  if (pathname.startsWith('/help')) return 'help'
  return 'newsstand'
}

function FeedbackPanel ({ surface, onClose }: { surface: string, onClose?: () => void }): JSX.Element {
  const [form, setForm] = useState({ name: '', email: '', feedback: '' })
  const [message, setMessage] = useState('')
  const [isSubmitting, setIsSubmitting] = useState(false)
  const submitInFlightRef = useRef(false)
  const submit = async (): Promise<void> => {
    if (submitInFlightRef.current) return
    const feedback = form.feedback.trim()
    if (feedback === '') {
      setMessage('Tell us what happened before sending feedback.')
      return
    }
    submitInFlightRef.current = true
    setIsSubmitting(true)
    setMessage('')
    try {
      const payload = feedbackPayload({
        surface,
        name: form.name,
        email: form.email,
        feedback,
        tags: ['feedback'],
        context: { surface }
      })
      const res = await fetch(USERCOM_SUBMIT_ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload)
      })
      if (!res.ok) throw new Error('Feedback could not be sent')
      postTelemetry('feedback.submitted', 'info', {
        context: {
          surface,
          tags: Array.isArray(payload.tags) ? payload.tags.map(String) : ['feedback'],
          ...(typeof payload.context === 'object' && payload.context != null ? payload.context : {})
        }
      })
      setForm({ name: '', email: '', feedback: '' })
      setMessage('Feedback sent.')
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : 'Feedback could not be sent'
      postSignal('feedback.failed', {
        surface: 'feedback',
        tags: ['feedback', 'status:failed'],
        context: { feedbackSurface: surface, message: errorMessage }
      })
      setMessage(errorMessage)
    } finally {
      submitInFlightRef.current = false
      setIsSubmitting(false)
    }
  }
  return (
    <section className='feedback-panel'>
      <div className='panel-title-row'>
        <h2><MessageCircle size={18} /> Feedback</h2>
        {onClose != null && (
          <button className='icon-button' type='button' aria-label='Close feedback' disabled={isSubmitting} onClick={onClose}>
            <X size={18} />
          </button>
        )}
      </div>
      <form aria-busy={isSubmitting} onSubmit={e => { e.preventDefault(); void submit() }}>
        <div className='feedback-grid'>
          <label>Name <input disabled={isSubmitting} value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} /></label>
          <label>Email <input disabled={isSubmitting} type='email' value={form.email} onChange={e => setForm({ ...form, email: e.target.value })} /></label>
        </div>
        <label>Message <textarea disabled={isSubmitting} value={form.feedback} onChange={e => setForm({ ...form, feedback: e.target.value })} /></label>
        <button className='button' type='submit' disabled={isSubmitting}>{isSubmitting ? 'Sending...' : 'Send feedback'}</button>
      </form>
      <p className='hint'>Diagnostic ID: {sessionId()}</p>
      {message !== '' && <p className='notice compact' aria-live='polite'>{message}</p>}
    </section>
  )
}

function FeedbackModal ({ surface, onClose }: { surface: string, onClose: () => void }): JSX.Element {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  return (
    <div className='feedback-modal-backdrop' role='presentation' onClick={event => { if (event.currentTarget === event.target) onClose() }}>
      <div className='feedback-modal' role='dialog' aria-modal='true' aria-label='Feedback'>
        <FeedbackPanel surface={surface} onClose={onClose} />
      </div>
    </div>
  )
}

function ShareButton ({ title, text, path }: { title: string, text: string, path: string }): JSX.Element {
  const [message, setMessage] = useState('')
  return (
    <span className='share-wrap'>
      <button
        className='button secondary'
        type='button'
        onClick={() => {
          void sharePaperTrade({ title, text, path }).then(setMessage).catch(err => setMessage(err instanceof Error ? err.message : 'Could not share link'))
        }}
      >
        <Share2 size={18} /> Share
      </button>
      {message !== '' && <small>{message}</small>}
    </span>
  )
}

function Analytics ({ status }: { status: Status | null }): null {
  const location = useLocation()
  useEffect(() => {
    postTelemetry('app.boot', 'info', {
      context: {
        userAgent: navigator.userAgent,
        standalone: window.matchMedia('(display-mode: standalone)').matches,
        storageAvailable: (() => {
          try {
            window.sessionStorage.setItem('papertrade_storage_probe', '1')
            window.sessionStorage.removeItem('papertrade_storage_probe')
            return true
          } catch {
            return false
          }
        })()
      }
    })
    const onError = (event: ErrorEvent): void => {
      postTelemetry('app.error', 'error', {
        context: {
          message: event.message,
          filename: event.filename,
          line: event.lineno,
          column: event.colno
        }
      })
    }
    const onUnhandled = (event: PromiseRejectionEvent): void => {
      const reason = event.reason instanceof Error ? event.reason.message : String(event.reason ?? 'Unhandled promise rejection')
      postTelemetry('app.unhandled_rejection', 'error', { context: { message: reason } })
    }
    const onOffline = (): void => postTelemetry('app.offline', 'warn')
    const onOnline = (): void => postTelemetry('app.online', 'info')
    const onVisibility = (): void => postTelemetry('app.visibility', 'info', { context: { visibilityState: document.visibilityState } })
    const onPageHide = (): void => postTelemetry('app.pagehide', 'info', { context: { visibilityState: document.visibilityState } })
    window.addEventListener('error', onError)
    window.addEventListener('unhandledrejection', onUnhandled)
    window.addEventListener('offline', onOffline)
    window.addEventListener('online', onOnline)
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pagehide', onPageHide)
    let observer: PerformanceObserver | undefined
    try {
      observer = new PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
          postTelemetry('app.long_task', 'warn', {
            durationMs: entry.duration,
            context: { entryType: entry.entryType, name: entry.name }
          })
        }
      })
      observer.observe({ entryTypes: ['longtask'] })
    } catch {}
    const heartbeat = window.setInterval(() => {
      postTelemetry('app.heartbeat', 'info', {
        context: {
          visibilityState: document.visibilityState,
          memory: (performance as Performance & { memory?: { usedJSHeapSize?: number, jsHeapSizeLimit?: number } }).memory
        }
      })
    }, 60000)
    return () => {
      window.removeEventListener('error', onError)
      window.removeEventListener('unhandledrejection', onUnhandled)
      window.removeEventListener('offline', onOffline)
      window.removeEventListener('online', onOnline)
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pagehide', onPageHide)
      observer?.disconnect()
      window.clearInterval(heartbeat)
    }
  }, [])

  useEffect(() => {
    postSignal('page.view', usercomMetadata({
      surface: 'app',
      tags: [`route:${tagValue(location.pathname)}`, status?.setupComplete === true ? 'setup:complete' : 'setup:pending', status?.mode != null ? `mode:${status.mode}` : 'mode:unknown'],
      context: { setupComplete: status?.setupComplete, mode: status?.mode }
    }))
  }, [location.pathname, location.search, status?.setupComplete, status?.mode])
  return null
}

function useStatus (): [Status | null, () => Promise<void>] {
  const [status, setStatus] = useState<Status | null>(null)
  const refresh = async (): Promise<void> => {
    const startedAt = performance.now()
    try {
      const res = await fetch(`${API}/status`)
      const json = await res.json()
      setStatus(json)
      postTelemetry('api.status_loaded', res.ok ? 'info' : 'warn', {
        durationMs: performance.now() - startedAt,
        requestId: res.headers.get('x-papertrade-request-id'),
        context: { status: res.status }
      })
    } catch (err) {
      postTelemetry('api.status_failed', 'error', {
        durationMs: performance.now() - startedAt,
        context: { message: err instanceof Error ? err.message : String(err) }
      })
      throw err
    }
  }
  useEffect(() => { void refresh().catch(() => undefined) }, [])
  return [status, refresh]
}

function Shell ({ children, status }: { children: React.ReactNode, status: Status | null }): JSX.Element {
  const appearance = appearanceFromStatus(status)
  const location = useLocation()
  const [feedbackOpen, setFeedbackOpen] = useState(false)
  const feedbackSurface = feedbackSurfaceForPath(location.pathname)
  const showStatusLine = status == null || !status.setupComplete || status.identityKey != null || status.isAdmin
  useEffect(() => setFeedbackOpen(false), [location.pathname])
  return (
    <div className='app-shell' style={appearanceStyle(appearance)}>
      <aside className='side'>
        <Link className='brand' to='/'>
          {appearance.logoUrl != null && appearance.logoUrl !== ''
            ? <img className='brand-logo' src={appearance.logoUrl} alt='' />
            : <BookOpen size={26} />}
          <span>{appearance.serverName}</span>
        </Link>
        <nav>
          <Link to='/'><Home size={18} /> {appearance.newsstandLabel}</Link>
          <Link to='/help'><HelpCircle size={18} /> Help</Link>
          <Link to='/about'><Info size={18} /> About</Link>
          <Link to='/settings'><SlidersHorizontal size={18} /> Reader settings</Link>
          <Link to='/author'><User size={18} /> Author</Link>
          {shouldShowAdminNavigation(status?.isAdmin) && <Link to='/admin'><Settings size={18} /> Admin</Link>}
        </nav>
        <button
          className='nav-feedback'
          type='button'
          onClick={() => {
            postSignal('feedback.opened', {
              surface: 'feedback',
              tags: ['feedback'],
              context: { feedbackSurface }
            })
            setFeedbackOpen(true)
          }}
        >
          <MessageCircle size={18} /> Feedback
        </button>
        {showStatusLine && (
          <div className='status-line'>
            <span>{status?.setupComplete === true ? 'Live server' : 'Setup required'}</span>
            <span>{status?.isAdmin === true ? 'Admin' : status?.identityKey != null ? 'Reader' : 'Guest'}</span>
          </div>
        )}
      </aside>
      <main>{children}</main>
      {feedbackOpen && <FeedbackModal surface={feedbackSurface} onClose={() => setFeedbackOpen(false)} />}
    </div>
  )
}

function Newsstand ({ status }: { status: Status | null }): JSX.Element {
  const appearance = appearanceFromStatus(status)
  const [publications, setPublications] = useState<Publication[]>([])
  const [query, setQuery] = useState('')
  const [loadMessage, setLoadMessage] = useState('')
  const loadPublications = async (): Promise<void> => {
    const startedAt = performance.now()
    try {
      setLoadMessage('')
      const res = await fetch(`${API}/publications`)
      const json = await res.json()
      if (!res.ok) throw new Error(json.message ?? 'Could not load publications')
      const rows = json.publications ?? []
      setPublications(rows)
      postSignal('newsstand.loaded', usercomMetadata({ name: 'newsstand.loaded', surface: 'newsstand', tags: ['reader'], context: { publicationCount: rows.length, durationMs: Math.round(performance.now() - startedAt) } }))
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not load publications'
      setLoadMessage(message)
      postSignal('newsstand.failed', usercomMetadata({ name: 'newsstand.failed', surface: 'newsstand', tags: ['error'], context: { message, durationMs: Math.round(performance.now() - startedAt) } }))
    }
  }
  useEffect(() => {
    setClientMeta(appearance.metaTitle, appearance.metaDescription)
    void loadPublications()
  }, [appearance.metaDescription, appearance.metaTitle])
  const normalizedQuery = query.trim().toLowerCase()
  const filteredPublications = normalizedQuery === ''
    ? publications
    : publications.filter(pub => {
      const haystack = `${pub.title} ${pub.description ?? ''} ${pub.authorName ?? ''}`.toLowerCase()
      return haystack.includes(normalizedQuery)
    })
  return (
    <section className='surface'>
      <header className='page-head newsstand-head'>
        <div>
          <h1>{appearance.serverName}</h1>
          <p>{appearance.tagline}</p>
        </div>
      </header>
      <div className='reader-controls'>
        <label className='search-field'>
          <span><Search size={18} /> Find a publication</span>
          <input value={query} onChange={e => setQuery(e.target.value)} placeholder='Title, author, or topic' />
        </label>
      </div>
      <div className='publication-grid'>
        {filteredPublications.map(pub => (
          <article className='publication' key={pub.id}>
            <Link className='publication-cover' to={`/publication/${pub.id}`} aria-label={`Open ${pub.title}`}>
              <img src={pub.coverUrl ?? `${API}/publications/${pub.id}/cover`} alt='' loading='lazy' />
              <span><FileText size={18} /> Preview</span>
            </Link>
            <div className='publication-body'>
              <h2>{pub.title}</h2>
              <p>{pub.description}</p>
              <footer>
                <PublicationByline publication={pub} />
                <span>{pub.pageCount} pages</span>
              </footer>
              <Link className='button' to={`/publication/${pub.id}`}>Open</Link>
            </div>
          </article>
        ))}
        {loadMessage !== '' && (
          <div className='empty'>
            <p>{loadMessage}</p>
            <button type='button' onClick={() => { void loadPublications() }}><RefreshCw size={18} /> Retry</button>
          </div>
        )}
        {publications.length === 0 && loadMessage === '' && <p className='empty'>No publications are live yet.</p>}
        {publications.length > 0 && filteredPublications.length === 0 && loadMessage === '' && <p className='empty'>No publications match that search.</p>}
      </div>
      <FeedbackPanel surface='newsstand' />
    </section>
  )
}

function PublicationDetail ({ status }: { status: Status | null }): JSX.Element {
  const { id = '' } = useParams()
  const [publication, setPublication] = useState<Publication | null>(null)
  const price = listedPagePrice(status)
  useEffect(() => {
    void fetch(`${API}/publications/${id}`).then(async res => await res.json()).then((json: { publication?: Publication | null }) => {
      const loaded = json.publication ?? null
      setPublication(loaded)
      if (loaded != null) {
        setClientMeta(`${loaded.title} | PaperTrade`, loaded.description ?? 'Read this publication on PaperTrade.')
        postSignal('publication.view', usercomMetadata({ name: 'publication.view', surface: 'publication', tags: ['reader'], context: { publicationId: id, pageCount: loaded.pageCount } }))
      }
    })
  }, [id])
  if (publication == null) return <section className='surface'><p>Loading publication...</p></section>
  return (
    <section className='surface publication-detail'>
      <header className='publication-hero'>
        <img className='publication-hero-cover' src={publication.coverUrl ?? `${API}/publications/${publication.id}/cover`} alt='' />
        <div className='publication-hero-copy'>
          <PublicationByline publication={publication} />
          <h1>{publication.title}</h1>
          <p>{publication.description}</p>
          <div className='publication-actions'>
            <Link className='button' to={`/read/${publication.id}/1`}><BookOpen size={18} /> Read first page free</Link>
            <ShareButton title={publication.title} text={publication.description ?? 'Read this PaperTrade publication.'} path={`/publication/${publication.id}`} />
          </div>
        </div>
      </header>
      <div className='facts'>
        <span>{publication.pageCount} pages</span>
        <span>Page 1 free</span>
        {publication.pageCount > 1 && price != null && <span>{price} per paid page</span>}
        {publication.sourceUrl != null && <a href={publication.sourceUrl} target='_blank' rel='noreferrer'>Source text</a>}
      </div>
      {publication.pageCount > 1 && price != null && <p>{pageTerms}</p>}
    </section>
  )
}

function browserVoices (): SpeechSynthesisVoice[] {
  return typeof window.speechSynthesis === 'undefined' ? [] : window.speechSynthesis.getVoices()
}

function ReaderSettings (): JSX.Element {
  const supported = typeof window.speechSynthesis !== 'undefined' && typeof window.SpeechSynthesisUtterance !== 'undefined'
  const [preferences, setPreferences] = useState<ReaderSpeechPreferences>(() => loadReaderSpeechPreferences(window.localStorage))
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>(browserVoices)
  const [saved, setSaved] = useState(false)

  useEffect(() => {
    if (!supported) return
    const refreshVoices = (): void => setVoices(browserVoices())
    refreshVoices()
    window.speechSynthesis.addEventListener('voiceschanged', refreshVoices)
    return () => window.speechSynthesis.removeEventListener('voiceschanged', refreshVoices)
  }, [supported])

  const save = (): void => {
    saveReaderSpeechPreferences(window.localStorage, preferences)
    setSaved(true)
    postSignal('reader.audio_preferences_saved', usercomMetadata({
      name: 'reader.audio_preferences_saved',
      surface: 'reader_settings',
      tags: [preferences.autoRead ? 'auto_read:on' : 'auto_read:off'],
      context: { rate: preferences.rate, voiceSelected: preferences.voiceURI !== '' }
    }))
  }

  return (
    <section className='surface reader-settings'>
      <header className='page-head'>
        <div>
          <h1>Reader settings</h1>
          <p>Choose how PaperTrade reads accessible page text aloud on this device.</p>
        </div>
        <Volume2 size={30} aria-hidden='true' />
      </header>
      {!supported && <p className='empty'>This browser does not provide a speech reader. You can still use your device screen reader with PaperTrade.</p>}
      <section className='tool-panel'>
        <label className='toggle-row'>
          <input
            type='checkbox'
            checked={preferences.autoRead}
            disabled={!supported}
            onChange={event => { setSaved(false); setPreferences({ ...preferences, autoRead: event.target.checked }) }}
          />
          <span><strong>Read each page automatically</strong><small>Start speaking after the opened page and its accessible text are ready.</small></span>
        </label>
        <label>Reading speed
          <select
            value={preferences.rate}
            disabled={!supported}
            onChange={event => { setSaved(false); setPreferences({ ...preferences, rate: Number(event.target.value) }) }}
          >
            <option value={0.75}>Slower (0.75×)</option>
            <option value={1}>Normal (1×)</option>
            <option value={1.25}>Faster (1.25×)</option>
            <option value={1.5}>Fast (1.5×)</option>
            <option value={2}>Very fast (2×)</option>
          </select>
        </label>
        <label>Voice
          <select
            value={preferences.voiceURI}
            disabled={!supported}
            onChange={event => { setSaved(false); setPreferences({ ...preferences, voiceURI: event.target.value }) }}
          >
            <option value=''>Device default</option>
            {voices.map(voice => <option key={voice.voiceURI} value={voice.voiceURI}>{voice.name} ({voice.lang})</option>)}
          </select>
        </label>
        <button className='button' type='button' disabled={!supported} onClick={save}><Check size={18} /> Save reader settings</button>
        {saved && <p className='success-message' role='status'>Reader settings saved on this device.</p>}
      </section>
      <p className='settings-note'>PaperTrade uses the voices built into your browser or device. Page text stays in the reader and is not sent to an external speech service.</p>
    </section>
  )
}

function Reader (): JSX.Element {
  const { id = '', pageNumber = '1' } = useParams()
  const currentPage = Number(pageNumber)
  const [imageUrl, setImageUrl] = useState<string | null>(null)
  const [message, setMessage] = useState('Loading page...')
  const [isLoading, setIsLoading] = useState(true)
  const [readOnlyAccessCheck, setReadOnlyAccessCheck] = useState(true)
  const [quotedPrice, setQuotedPrice] = useState<(PageOffer & QuotedPage) | null>(null)
  const [receipt, setReceipt] = useState('')
  const [paymentApproved, setPaymentApproved] = useState(false)
  const [paymentUnconfirmed, setPaymentUnconfirmed] = useState(false)
  const [canRetryPayment, setCanRetryPayment] = useState(false)
  const [readOnlyWalletHelp, setReadOnlyWalletHelp] = useState(false)
  const readerRequest = useRef<AbortController | null>(null)
  const [pageText, setPageText] = useState('')
  const [speechState, setSpeechState] = useState<'idle' | 'speaking' | 'paused'>('idle')
  const [speechMessage, setSpeechMessage] = useState('')
  const [preferences] = useState<ReaderSpeechPreferences>(() => loadReaderSpeechPreferences(window.localStorage))
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>(browserVoices)
  const speechRun = useRef(0)
  const lastAutoReadPage = useRef('')
  const navigate = useNavigate()
  const speechSupported = typeof window.speechSynthesis !== 'undefined' && typeof window.SpeechSynthesisUtterance !== 'undefined'

  useEffect(() => {
    if (!speechSupported) return
    const refreshVoices = (): void => setVoices(browserVoices())
    refreshVoices()
    window.speechSynthesis.addEventListener('voiceschanged', refreshVoices)
    return () => window.speechSynthesis.removeEventListener('voiceschanged', refreshVoices)
  }, [speechSupported])

  const stopSpeech = useCallback((): void => {
    speechRun.current += 1
    if (speechSupported) window.speechSynthesis.cancel()
    setSpeechState('idle')
  }, [speechSupported])

  const speakPage = useCallback((): void => {
    if (!speechSupported) {
      setSpeechMessage('This browser does not provide a speech reader.')
      return
    }
    const chunks = speechChunks(pageText)
    if (chunks.length === 0) {
      setSpeechMessage('No readable text was found on this page.')
      return
    }
    const run = speechRun.current + 1
    speechRun.current = run
    window.speechSynthesis.cancel()
    setSpeechMessage('')
    setSpeechState('speaking')
    const voice = voices.find(candidate => candidate.voiceURI === preferences.voiceURI)
    const speakChunk = (index: number): void => {
      if (speechRun.current !== run) return
      if (index >= chunks.length) {
        setSpeechState('idle')
        postSignal('reader.audio_finished', usercomMetadata({ name: 'reader.audio_finished', surface: 'reader', tags: ['accessibility'], context: { publicationId: id, pageNumber: currentPage } }))
        return
      }
      const utterance = new SpeechSynthesisUtterance(chunks[index])
      utterance.rate = preferences.rate
      if (voice != null) utterance.voice = voice
      utterance.onend = () => speakChunk(index + 1)
      utterance.onerror = event => {
        if (speechRun.current !== run || event.error === 'canceled' || event.error === 'interrupted') return
        setSpeechState('idle')
        setSpeechMessage('The device speech reader could not play this page.')
      }
      window.speechSynthesis.speak(utterance)
    }
    postSignal('reader.audio_started', usercomMetadata({ name: 'reader.audio_started', surface: 'reader', tags: ['accessibility'], context: { publicationId: id, pageNumber: currentPage, autoRead: preferences.autoRead } }))
    speakChunk(0)
  }, [currentPage, id, pageText, preferences.autoRead, preferences.rate, preferences.voiceURI, speechSupported, voices])

  useEffect(() => () => {
    speechRun.current += 1
    if (speechSupported) window.speechSynthesis.cancel()
  }, [speechSupported])

  useEffect(() => () => {
    if (currentPage > 1 && imageUrl?.startsWith('blob:') === true) URL.revokeObjectURL(imageUrl)
  }, [currentPage, imageUrl])

  useEffect(() => {
    const pageKey = `${id}:${currentPage}`
    if (!preferences.autoRead || pageText === '' || isLoading || lastAutoReadPage.current === pageKey) return
    lastAutoReadPage.current = pageKey
    speakPage()
  }, [currentPage, id, isLoading, pageText, preferences.autoRead, speakPage])

  useEffect(() => {
    // React Router preserves the publication page's scroll offset. On narrow
    // screens that can place the reader controls behind the sticky app header,
    // making their visible labels untappable. Every reader route is a new page
    // in the user's mental model, so start it at the top.
    window.scrollTo({ top: 0, left: 0, behavior: 'auto' })
  }, [id, currentPage])

  const loadPage = useCallback(async (options: { purchase?: PageOffer & QuotedPage, recheckIdentity?: boolean, standardWallet?: boolean, retryOriginal?: boolean } = {}): Promise<void> => {
    const { purchase, recheckIdentity, standardWallet, retryOriginal } = options
    const buying = purchase != null
    if (readerRequest.current != null) return
    const controller = new AbortController()
    readerRequest.current = controller
    const { signal } = controller
    const pendingPrefix = `papertrade.pendingPagePayment:${id}:${currentPage}:`
    let pendingKey: string | undefined
    let paymentScope: ReaderPaymentScope | undefined
    let savedPayment: SavedReaderPayment | undefined
    const bindProfile = async (identity: string, scope?: ReaderPaymentScope): Promise<SavedReaderPayment | undefined> => {
      pendingKey = pendingPrefix + Utils.toHex(Hash.sha256(Utils.toArray(identity, 'hex')))
      if (purchase != null) requireQuotedPage(purchase, pendingKey, scope)
      paymentScope = scope
      savedPayment = await readReaderPayment(pendingKey).catch(() => undefined)
      return savedPayment
    }
    const canRecoverOriginal = (): boolean => paymentScope != null &&
      (matchingReaderPayment(savedPayment, paymentScope) != null || matchingReaderIntent(savedPayment, paymentScope) != null)
    const paymentPending = (): boolean => {
      if (savedPayment != null) return true
      try {
        const storage = window.localStorage
        return pendingKey == null
          ? Object.keys(storage).some(key => key.startsWith(pendingPrefix))
          : storage.getItem(pendingKey) != null
      } catch { return false }
    }
    const clearPaymentPending = async (): Promise<void> => {
      if (pendingKey != null) {
        if (savedPayment != null) await clearReaderPayment(pendingKey, savedPayment.id).catch(() => {})
        savedPayment = undefined
        try { window.localStorage.removeItem(pendingKey) } catch {}
      }
    }
    const authorizedCheckout = purchase == null
      ? undefined
      : readerCheckout(purchase.sats, currentPage, signal, async recipient => {
        if (pendingKey == null || paymentScope == null || readerPaymentDerivation(recipient, paymentScope.peer) == null) {
          throw new Error('PaperTrade could not confirm the payment recipient. Nothing was sent.')
        }
        if (paymentPending()) throw new Error('Check access for the original payment.')
        try {
          savedPayment = await reserveReaderPayment(pendingKey, paymentScope)
        } catch {
          savedPayment = await readReaderPayment(pendingKey).catch(() => undefined)
          throw new Error(savedPayment == null ? 'This device could not save the purchase. Nothing was sent.' : 'Check access for the original payment.')
        }
        try { window.localStorage.setItem(pendingKey, '1') } catch {}
        return savedPayment.id
      }, clearPaymentPending, () => setPaymentApproved(true), async (recipient, tx) => {
        if (pendingKey == null || paymentScope == null || savedPayment == null) return
        const header = readerPaymentHeader(recipient, tx, paymentScope.peer)
        if (header != null) {
          try {
            await saveReaderPayment(pendingKey, savedPayment.id, header)
            savedPayment = { ...savedPayment, header }
          } catch {}
        }
      })
    const renderImage = async (image: ReaderPageImage, cacheHit: boolean): Promise<void> => {
      if (image.accessMode === 'owned' || image.accessMode === 'paid') await clearPaymentPending()
      signal.throwIfAborted()
      setImageUrl(image.src)
      setPageText(image.text)
      setReceipt(readerReceipt(image.accessMode))
      setMessage('')
      setPaymentApproved(false)
      setPaymentUnconfirmed(false)
      const event = buildReaderPageLoadedTelemetry({
        publicationId: id,
        pageNumber: currentPage,
        cacheHit,
        accessMode: image.accessMode
      })
      postSignal(event.name, usercomMetadata(event))
      if (currentPage > 1) {
        postNativeQaMarker(
          `papertrade-page-${currentPage}-rendered`,
          `PaperTrade page ${currentPage} rendered`
        )
      }
    }

    setImageUrl(null)
    setReceipt('')
    stopSpeech()
    setPageText('')
    setSpeechMessage('')
    setQuotedPrice(null)
    setPaymentApproved(false)
    setPaymentUnconfirmed(false)
    setCanRetryPayment(false)
    setReadOnlyWalletHelp(false)
    setReadOnlyAccessCheck(!buying && retryOriginal !== true)
    setMessage(currentPage === 1 ? 'Loading page…' : buying ? 'Waiting for your wallet…' : retryOriginal === true ? 'Checking the original payment…' : 'Checking access…')
    setIsLoading(true)
    try {
      if (currentPage > 1 && usesExternalMacWallet() && !hasResponsiveWallet() && recheckIdentity !== true && standardWallet !== true) {
        setMessage('Check access with your wallet. Checking is free.')
        return
      }
      if (recheckIdentity === true && usesExternalMacWallet()) await getWallet().connectDesktopWallet(signal)
      const cachedImage = currentPage === 1 ? cachedReaderPageImage(id, currentPage) : undefined
      if (cachedImage != null) {
        await renderImage(cachedImage, true)
        return
      }
      if (currentPage > 1) {
        const event = buildPaidPageAccessStartedTelemetry(id, currentPage)
        postSignal(event.name, usercomMetadata(event))
      }
      const { response: res, chain } = await pageFetch(`${API}/publications/${id}/pages/${currentPage}`, id, currentPage, signal, bindProfile, {
        authorize: authorizedCheckout,
        recheckIdentity,
        standardWallet,
        retryOriginal
      })
      signal.throwIfAborted()
      if (!buying && currentPage > 1 && res.status === 409) {
        const locked = await res.clone().json().catch(() => null)
        if (locked?.code === 'PAGE_LOCKED') {
          signal.throwIfAborted()
          const pending = paymentPending()
          const price: unknown = locked.priceSats
          setPaymentUnconfirmed(pending)
          setCanRetryPayment(canRecoverOriginal())
          setMessage(pending ? 'We couldn’t confirm access yet.' : 'This page is locked.')
          if (!pending && chain != null && typeof price === 'number' && Number.isSafeInteger(price) && price > 0) {
            const title = typeof locked.title === 'string' ? locked.title.trim() : ''
            if (pendingKey == null || paymentScope == null) throw new Error('The reader could not verify the seller. Check access again.')
            setQuotedPrice({ sats: price, chain, title: title === '' ? undefined : title, key: pendingKey, scope: paymentScope })
          }
          return
        }
      }
      if (currentPage > 1) setMessage('Loading rendered page…')
      const image = await responseToPageImage(res, 'Page request failed', currentPage > 1, signal)
      signal.throwIfAborted()
      if (currentPage === 1) rememberReaderPageImage(id, currentPage, image)
      await renderImage(image, false)
    } catch (err) {
      if (signal.aborted || (!buying && isAbortError(err))) return
      setPaymentApproved(false)
      if (err instanceof ReaderPaymentDeclinedError) {
        setMessage(err.message)
        return
      }
      const pending = currentPage > 1 && paymentPending()
      setPaymentUnconfirmed(pending)
      if (err instanceof ReaderReceiptDeclinedError) {
        setCanRetryPayment(canRecoverOriginal())
        setMessage(err.message)
        return
      }
      if (readerWalletNeedsSignIn(err)) {
        clearReaderConnections()
        setReadOnlyWalletHelp(true)
        setCanRetryPayment(canRecoverOriginal())
        setMessage(pending
          ? 'Sign in with the wallet profile you used for this page, then check access for the original payment. Don’t pay again.'
          : 'Sign in to your wallet, then return here and check access. Checking is free.')
        postSignal('reader.wallet_unavailable', usercomMetadata({
          name: 'reader.wallet_unavailable',
          surface: 'reader',
          tags: ['status:signed_out'],
          context: { publicationId: id, pageNumber: currentPage, pending }
        }))
        return
      }
      if (err instanceof DesktopWalletUnavailable) {
        clearReaderConnections()
        setMessage(err.message)
        postSignal('reader.wallet_unavailable', usercomMetadata({
          name: 'reader.wallet_unavailable',
          surface: 'reader',
          tags: [err.signedOut ? 'status:signed_out' : 'status:unavailable'],
          context: { publicationId: id, pageNumber: currentPage, pending }
        }))
        return
      }
      setCanRetryPayment(canRecoverOriginal())
      if (err instanceof Error && err.message === 'Timed out waiting for authenticated response.') {
        setReadOnlyWalletHelp(!pending)
        setMessage(pending
          ? 'We couldn’t confirm access yet. Check the original payment before paying again.'
          : 'The wallet took too long to respond. Finish any open wallet request, then check access again.')
        postSignal('reader.paid_page_failed', usercomMetadata({ name: 'reader.paid_page_failed', surface: 'reader', tags: ['error'], context: { publicationId: id, pageNumber: currentPage, reason: 'wallet_response_timeout' } }))
        return
      }
      const profileSwitch = currentPage > 1 && !buying && readerWalletIsSwitchingProfiles(err)
      const nextMessage = profileSwitch
        ? 'Your wallet is getting ready. Checking access is free.'
        : friendlyErrorMessage(err, 'Unable to load page')
      const declined = !buying && readerAccessWasDeclined(err)
      const helpInline = currentPage > 1 && (declined || isWalletHelpMessage(nextMessage))
      setReadOnlyWalletHelp(helpInline)
      if (helpInline) {
        setMessage(declined
          ? 'Reading access was declined. You can check again for free.'
          : pending
            ? 'We couldn’t confirm access yet.'
            : 'We couldn’t check access. Try again when your wallet is ready. Checking is free.')
      } else {
        setMessage(profileSwitch || !pending ? nextMessage : 'We couldn’t confirm access yet.')
      }
      const eventName = currentPage === 1 ? 'reader.first_page_failed' : 'reader.paid_page_failed'
      postSignal(eventName, usercomMetadata({ name: eventName, surface: 'reader', tags: ['error'], context: { publicationId: id, pageNumber: currentPage, message: nextMessage } }))
    } finally {
      if (readerRequest.current === controller) {
        readerRequest.current = null
        if (!signal.aborted) setIsLoading(false)
      }
    }
  }, [id, currentPage, stopSpeech])

  useEffect(() => {
    void loadPage()
    return () => { readerRequest.current?.abort(); readerRequest.current = null }
  }, [loadPage])

  useEffect(() => {
    if (currentPage <= 1) return
    const walletChanged = (): void => {
      readerRequest.current?.abort()
      readerRequest.current = null
      stopSpeech()
      setImageUrl(null)
      setReceipt('')
      setPageText('')
      setSpeechMessage('')
      setQuotedPrice(null)
      setPaymentApproved(false)
      setPaymentUnconfirmed(false)
      setCanRetryPayment(false)
      setReadOnlyWalletHelp(false)
      setIsLoading(false)
      setMessage('Check access to continue with your current wallet.')
    }
    window.addEventListener(WALLET_CONTEXT_CHANGED, walletChanged)
    // Switching to the separate Desktop wallet to respond to a prompt is part
    // of the journey. Native profile changes still invalidate the reader.
    const hidden = (): void => {
      if (document.visibilityState === 'hidden' && hasEmbeddedWalletBridge()) walletChanged()
    }
    document.addEventListener('visibilitychange', hidden)
    return () => {
      window.removeEventListener(WALLET_CONTEXT_CHANGED, walletChanged)
      document.removeEventListener('visibilitychange', hidden)
    }
  }, [currentPage, stopSpeech])

  const showAccessCheck = currentPage > 1 && imageUrl == null
  const readerStatus = paymentApproved ? 'Payment approved. Checking page access…' : message
  const showStatus = readerStatus !== '' && (paymentApproved || readOnlyWalletHelp || !isWalletHelpMessage(readerStatus))

  return (
    <section className='reader'>
      <div className='reader-toolbar'>
        <button type='button' disabled={isLoading && !readOnlyAccessCheck} onClick={() => { void navigate(`/read/${id}/${Math.max(1, currentPage - 1)}`) }}>Previous</button>
        <span>Page {currentPage}</span>
        <button type='button' disabled={isLoading} onClick={() => { void navigate(`/read/${id}/${currentPage + 1}`) }}>Next</button>
      </div>
      {(showAccessCheck || (imageUrl != null && receipt !== '')) && (
        <ReaderAccess
          receipt={imageUrl != null ? receipt : undefined}
          status={showStatus ? readerStatus : ''}
          loading={isLoading}
          quote={quotedPrice}
          paymentUnconfirmed={paymentUnconfirmed}
          canRetryPayment={canRetryPayment}
          checkAccess={() => { void loadPage({ recheckIdentity: true }) }}
          reviewPurchase={() => { if (quotedPrice != null) void loadPage({ purchase: quotedPrice }) }}
          retryOriginal={() => { void loadPage({ retryOriginal: true }) }}
          freePageUrl={readOnlyAccessCheck || !isLoading ? `/read/${id}/1` : undefined}
        />
      )}
      {imageUrl != null && (
        <div className='audio-toolbar' aria-label='Audio reader controls'>
          <button type='button' disabled={isLoading || pageText === '' || speechState === 'speaking'} onClick={speakPage}><Play size={18} /> Read aloud</button>
          {speechState === 'speaking' && <button type='button' className='secondary' onClick={() => { window.speechSynthesis.pause(); setSpeechState('paused') }}><Pause size={18} /> Pause</button>}
          {speechState === 'paused' && <button type='button' className='secondary' onClick={() => { window.speechSynthesis.resume(); setSpeechState('speaking') }}><Play size={18} /> Resume</button>}
          <button type='button' className='secondary' disabled={speechState === 'idle'} onClick={stopSpeech}><Square size={16} /> Stop</button>
          <Link to='/settings'><Settings size={18} /> Audio settings</Link>
        </div>
      )}
      {speechMessage !== '' && <p className='empty' role='status'>{speechMessage}</p>}
      {!showAccessCheck && showStatus && <p className='empty' role='status'>{readerStatus}</p>}
      <WalletHelp
        message={message} freePageUrl={currentPage > 1 ? `/read/${id}/1` : undefined}
        inline={readOnlyWalletHelp} onUseStandardWallet={readOnlyWalletHelp && !isLoading
          ? () => { void loadPage({ standardWallet: true }) }
          : undefined}
      />
      {imageUrl != null && <img className='page-image' src={imageUrl} alt={`Rendered page ${currentPage}`} />}
      {pageText !== '' && <details className='page-text'><summary>Accessible page text</summary><p>{pageText}</p></details>}
    </section>
  )
}

function AuthorPreview (): JSX.Element {
  const { id = '', pageNumber = '1' } = useParams()
  const currentPage = Number(pageNumber)
  const [imageUrl, setImageUrl] = useState<string | null>(null)
  const [message, setMessage] = useState('Loading preview...')
  const navigate = useNavigate()
  const location = useLocation()
  const isAdminPreview = location.pathname.startsWith('/admin/')
  const previewBase = isAdminPreview ? '/admin/read' : '/author/read'
  const backPath = isAdminPreview ? '/admin' : '/author'

  useEffect(() => {
    let live = true
    const controller = new AbortController()
    let previewImage: ReaderPageImage | undefined
    setImageUrl(null)
    setMessage('Loading preview...')
    void authFetch(withFormatJson(`${API}/me/publications/${id}/pages/${currentPage}`), { signal: controller.signal }, 'load publication preview')
      .then(async res => await responseToPageImage(res, 'Preview failed', true, controller.signal))
      .then(image => {
        if (!live) return
        previewImage = image
        setImageUrl(image.src)
        setMessage('')
        postSignal('author.preview_loaded', usercomMetadata({ surface: 'author_preview', tags: ['author'], context: { publicationId: id, pageNumber: currentPage } }))
      })
      .catch(err => {
        if (!live || isAbortError(err)) return
        const nextMessage = friendlyErrorMessage(err, 'Unable to load preview')
        setMessage(nextMessage)
        postSignal('author.preview_failed', usercomMetadata({ surface: 'author_preview', tags: ['error'], context: { publicationId: id, pageNumber: currentPage, message: nextMessage } }))
      })
    return () => {
      live = false
      controller.abort()
      revokeReaderPageImage(previewImage)
    }
  }, [id, currentPage])

  return (
    <section className='reader'>
      <div className='reader-toolbar'>
        <Link className='button secondary' to={backPath}>{isAdminPreview ? 'Back to admin' : 'Back to author'}</Link>
        <button type='button' onClick={() => { void navigate(`${previewBase}/${id}/${Math.max(1, currentPage - 1)}`) }}>Previous</button>
        <span>Preview page {currentPage}</span>
        <button type='button' onClick={() => { void navigate(`${previewBase}/${id}/${currentPage + 1}`) }}>Next</button>
      </div>
      {message !== '' && !isWalletHelpMessage(message) && <p className='empty'>{message}</p>}
      <WalletHelp message={message} />
      {imageUrl != null && <img className='page-image' src={imageUrl} alt={`Preview page ${currentPage}`} />}
    </section>
  )
}

function Setup ({ status, refresh }: { status: Status | null, refresh: () => Promise<void> }): JSX.Element {
  const currentAppearance = appearanceFromStatus(status)
  const [form, setForm] = useState({
    pricePerPageSats: status?.pricePerPageSats ?? 25,
    commissionBps: status?.commissionBps ?? 1000,
    displayUnit: status?.displayUnit ?? 'sats',
    walletStorageUrl: status?.walletStorageUrl ?? 'https://storage.babbage.systems',
    mode: status?.mode ?? 'private_publish',
    serverPrivateKey: '',
    appearance: {
      serverName: currentAppearance.serverName,
      newsstandLabel: currentAppearance.newsstandLabel,
      tagline: currentAppearance.tagline
    }
  })
  const [message, setMessage] = useState('')
  useEffect(() => {
    if (status != null) {
      setForm(f => ({
        ...f,
        pricePerPageSats: status.pricePerPageSats,
        commissionBps: status.commissionBps,
        displayUnit: status.displayUnit,
        mode: status.mode,
        walletStorageUrl: status.walletStorageUrl,
        appearance: {
          ...f.appearance,
          serverName: status.appearance.serverName,
          newsstandLabel: status.appearance.newsstandLabel,
          tagline: status.appearance.tagline
        }
      }))
    }
  }, [status])
  const submit = async (): Promise<void> => {
    const res = await authFetch(`${API}/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(form)
    })
    const json = await res.json()
    if (!res.ok) throw new Error(json.message ?? 'Setup failed')
    await refresh()
    setMessage('Setup saved.')
    postSignal('setup.saved', usercomMetadata({ surface: 'setup', tags: [`mode:${form.mode}`], context: { mode: form.mode, displayUnit: form.displayUnit, pricePerPageSats: form.pricePerPageSats } }))
  }
  return (
    <section className='surface setup-flow'>
      <header className='page-head'>
        <div>
          <h1>Server setup</h1>
          <p>{status?.setupComplete === true ? 'Review and update how this PaperTrade server operates.' : 'Configure publishing, payments, and wallet storage before the first publication.'}</p>
        </div>
      </header>
      <div className='wizard-grid'>
        <section className='tool-panel'>
          <span className='step-label'>1 Publishing</span>
          <div className='choice-grid'>
            <button className={form.mode === 'private_publish' ? 'choice selected' : 'choice'} type='button' onClick={() => setForm({ ...form, mode: 'private_publish' })}>
              <strong>Private server</strong>
              <span>Only admins can create and publish works.</span>
            </button>
            <button className={form.mode === 'public_submissions' ? 'choice selected' : 'choice'} type='button' onClick={() => setForm({ ...form, mode: 'public_submissions' })}>
              <strong>Public submissions</strong>
              <span>Any authenticated author can submit for admin review.</span>
            </button>
          </div>
        </section>
        <section className='tool-panel'>
          <span className='step-label'>2 Payments</span>
          <label>Price per paid page, charged in sats <input type='number' min='0' value={form.pricePerPageSats} onChange={e => setForm({ ...form, pricePerPageSats: Number(e.target.value) })} /></label>
          <label>Payment display unit for labels
            <select value={form.displayUnit} onChange={e => setForm({ ...form, displayUnit: e.target.value as 'sats' | 'usd_cents' })}>
              <option value='sats'>Satoshis</option>
              <option value='usd_cents'>USD cents</option>
            </select>
          </label>
          <label>Platform commission <input type='number' min='0' max='10000' value={form.commissionBps} onChange={e => setForm({ ...form, commissionBps: Number(e.target.value) })} /></label>
          <p className='hint'>{form.commissionBps / 100}% platform share. Reader payments are still settled in BSV.</p>
        </section>
        <section className='tool-panel'>
          <span className='step-label'>3 Identity</span>
          <label>Server name <input value={form.appearance.serverName} onChange={e => setForm({ ...form, appearance: { ...form.appearance, serverName: e.target.value } })} /></label>
          <label>Reader section label <input value={form.appearance.newsstandLabel} onChange={e => setForm({ ...form, appearance: { ...form.appearance, newsstandLabel: e.target.value } })} /></label>
          <label>Reader tagline <input value={form.appearance.tagline} onChange={e => setForm({ ...form, appearance: { ...form.appearance, tagline: e.target.value } })} /></label>
        </section>
        <section className='tool-panel'>
          <span className='step-label'>4 Wallet</span>
          <label>Wallet Storage URL <input value={form.walletStorageUrl} onChange={e => setForm({ ...form, walletStorageUrl: e.target.value })} /></label>
          <label>Server private key <input value={form.serverPrivateKey} onChange={e => setForm({ ...form, serverPrivateKey: e.target.value })} placeholder='Optional replacement key' /></label>
          <p className='hint'>The first BRC100 identity to save setup becomes an admin.</p>
        </section>
      </div>
      <button className='button primary-action' type='button' onClick={() => { void submit().catch(err => setMessage(err.message)) }}><Check size={18} /> Save setup</button>
      {message !== '' && !isWalletHelpMessage(message) && <p className='notice'>{message}</p>}
      <WalletHelp message={message} />
    </section>
  )
}

function Author ({ status }: { status: Status | null }): JSX.Element {
  const [profile, setProfile] = useState({ displayName: '', bio: '', displayUnit: 'server_default' })
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null)
  const [avatarFile, setAvatarFile] = useState<File | null>(null)
  const [canPublish, setCanPublish] = useState(false)
  const [publications, setPublications] = useState<any[]>([])
  const [balanceSats, setBalanceSats] = useState(0)
  const [payouts, setPayouts] = useState<any[]>([])
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [selectedFile, setSelectedFile] = useState<File | null>(null)
  const [message, setMessage] = useState('')
  const [payoutBusy, setPayoutBusy] = useState(false)
  const [showPayoutSupport, setShowPayoutSupport] = useState(false)
  const load = async (): Promise<void> => {
    const [profileRes, publicationsRes, ledgerRes] = await Promise.all([
      authFetch(`${API}/me/profile`, undefined, 'load your author profile'),
      authFetch(`${API}/me/publications`, undefined, 'load your publications'),
      authFetch(`${API}/me/ledger`, undefined, 'load your author ledger')
    ])
    const profileJson: { profile?: AuthorProfile, canPublish?: boolean, message?: string } = await profileRes.json()
    const publicationsJson = await publicationsRes.json()
    const ledgerJson = await ledgerRes.json()
    if (!profileRes.ok) throw new Error(profileJson.message ?? 'Could not load profile')
    if (!publicationsRes.ok) throw new Error(publicationsJson.message ?? 'Could not load publications')
    if (!ledgerRes.ok) throw new Error(ledgerJson.message ?? 'Could not load author ledger')
    const loaded = profileJson.profile
    setProfile({
      displayName: loaded?.display_name ?? '',
      bio: loaded?.bio ?? '',
      displayUnit: loaded?.display_unit ?? 'server_default'
    })
    setAvatarUrl(loaded?.avatar_url ?? null)
    setCanPublish(Boolean(publicationsJson.canPublish ?? profileJson.canPublish))
    setPublications(publicationsJson.publications ?? [])
    setBalanceSats(Number(ledgerJson.balanceSats ?? 0))
    setPayouts(ledgerJson.payouts ?? [])
  }
  useEffect(() => { void load().catch(err => setMessage(friendlyErrorMessage(err, 'Could not load author workspace'))) }, [])
  const save = async (): Promise<void> => {
    const res = await authFetch(`${API}/me/profile`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        displayName: profile.displayName,
        bio: profile.bio,
        displayUnit: profile.displayUnit
      })
    })
    const json = await res.json()
    if (!res.ok) throw new Error(json.message ?? 'Could not save profile')
    if (avatarFile != null) {
      const avatarRes = await uploadJsonFile(`${API}/me/profile/avatar`, avatarFile)
      const avatarJson = await avatarRes.json()
      if (!avatarRes.ok) throw new Error(avatarJson.message ?? 'Could not save avatar')
      setAvatarUrl(avatarJson.avatarUrl)
      setAvatarFile(null)
    }
    await load()
    setMessage('Profile saved.')
    postSignal('author.profile_saved', usercomMetadata({ surface: 'author', tags: ['author'], context: { hasAvatar: avatarUrl != null || avatarFile != null, displayUnit: profile.displayUnit } }))
  }
  const createAndUpload = async (): Promise<void> => {
    const create = await authFetch(`${API}/me/publications`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title, description })
    })
    const created: { publicationId?: string, message?: string } = await create.json()
    if (!create.ok || created.publicationId == null) throw new Error(created.message ?? 'Could not create publication')
    if (selectedFile != null) {
      const upload = await uploadJsonFile(`${API}/me/publications/${created.publicationId}/files`, selectedFile)
      const uploaded = await upload.json()
      if (!upload.ok) throw new Error(uploaded.message ?? 'Could not process file')
      const submit = await authFetch(`${API}/me/publications/${created.publicationId}/submit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}'
      })
      const submitted = await submit.json()
      if (!submit.ok) throw new Error(submitted.message ?? 'Could not submit publication')
      setMessage(submitted.statusValue === 'published' ? 'Publication uploaded and published.' : 'Publication uploaded and submitted for review.')
      postSignal('author.publication_uploaded', usercomMetadata({ surface: 'author', tags: [`status:${String(submitted.statusValue ?? 'draft')}`], context: { publicationId: created.publicationId } }))
    } else {
      setMessage('Draft created. Add a file before submitting.')
      postSignal('author.publication_created', usercomMetadata({ surface: 'author', tags: ['draft'], context: { publicationId: created.publicationId } }))
    }
    setTitle('')
    setDescription('')
    setSelectedFile(null)
    await load()
  }
  const updatePublication = async (pub: any): Promise<void> => {
    const res = await authFetch(`${API}/me/publications/${String(pub.id)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: pub.title, description: pub.description })
    })
    const json = await res.json()
    if (!res.ok) throw new Error(json.message ?? 'Could not update publication')
    await load()
    setMessage('Publication updated.')
    postSignal('author.publication_updated', usercomMetadata({ surface: 'author', tags: ['author'], context: { publicationId: String(pub.id) } }))
  }
  const unpublishPublication = async (id: string): Promise<void> => {
    const res = await authFetch(`${API}/me/publications/${id}/unpublish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}'
    })
    const json = await res.json()
    if (!res.ok) throw new Error(json.message ?? 'Could not unpublish publication')
    await load()
    setMessage('Publication unpublished.')
    postSignal('author.publication_unpublished', usercomMetadata({ surface: 'author', tags: ['author'], context: { publicationId: id } }))
  }
  const deletePublication = async (id: string): Promise<void> => {
    const res = await authFetch(`${API}/me/publications/${id}`, { method: 'DELETE' })
    const json = await res.json()
    if (!res.ok) throw new Error(json.message ?? 'Could not delete publication')
    await load()
    setMessage('Publication deleted.')
    postSignal('author.publication_deleted', usercomMetadata({ surface: 'author', tags: ['author'], context: { publicationId: id } }))
  }
  const requestPayout = async (): Promise<void> => {
    setPayoutBusy(true)
    setShowPayoutSupport(false)
    try {
      const res = await authFetch(`${API}/me/payouts`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ amountSats: balanceSats })
      })
      const json: { payout?: AuthorPayoutPayload, message?: string } = await res.json()
      if (!res.ok || json.payout == null) throw new Error(json.message ?? 'Could not create payout')

      const payout = json.payout
      const wallet = getWallet()
      try {
        const result = await withWalletTelemetryContext(
          { method: 'POST', url: `/api/me/payouts/${payout.payoutId}/internalize`, action: 'receive your payout' },
          async () => (wallet as any).internalizeAction({
            tx: Utils.toArray(payout.txBase64, 'base64'),
            outputs: [{
              outputIndex: payout.outputIndex,
              protocol: 'wallet payment',
              paymentRemittance: {
                derivationPrefix: payout.derivationPrefix,
                derivationSuffix: payout.derivationSuffix,
                senderIdentityKey: payout.serverIdentityKey
              }
            }],
            description: 'PaperTrade author payout',
            labels: ['papertrade-payout']
          }, WALLET_ORIGINATOR)
        )
        if (result?.accepted !== true) throw new Error('Wallet did not accept the payout')

        const ack = await authFetch(`${API}/me/payouts/${payout.payoutId}/ack`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ accepted: true })
        })
        const ackJson = await ack.json()
        if (!ack.ok) throw new Error(ackJson.message ?? 'Payout was received, but the server did not record the acknowledgement')
        await load()
        setMessage('Payout received by your BRC100 wallet.')
        postSignal('author.payout_internalized', usercomMetadata({ surface: 'author-payout', tags: ['success'], context: { amountSats: payout.amountSats, payoutId: payout.payoutId } }))
      } catch (err) {
        const failureReason = err instanceof Error ? err.message : 'Wallet did not acknowledge the payout'
        await authFetch(`${API}/me/payouts/${payout.payoutId}/ack`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ accepted: false, failureReason })
        }).catch(() => undefined)
        await load().catch(() => undefined)
        setShowPayoutSupport(true)
        setMessage(`Payout is ready but your wallet did not confirm receiving it: ${failureReason}. Retry payout from this panel.`)
        postSignal('author.payout_internalize_failed', usercomMetadata({ surface: 'author-payout', tags: ['wallet_failed'], context: { amountSats: payout.amountSats, payoutId: payout.payoutId, failureReason } }))
      }
    } finally {
      setPayoutBusy(false)
    }
  }
  const pendingPayout = payouts.find(payout => payout.status === 'pending_internalize' && payout.tx != null)
  return (
    <section className='surface'>
      <header className='page-head'>
        <div>
          <h1>Author</h1>
          <p>Profile and publications are tied to your BRC100 identity key.</p>
        </div>
      </header>
      <div className='admin-grid'>
        <section className='tool-panel'>
          <h2>Profile</h2>
          <div className='avatar-row'>
            {avatarUrl != null && <img src={avatarUrl} alt='' />}
            <label>Avatar image <input type='file' accept='image/png,image/jpeg,image/webp,image/gif' onChange={e => setAvatarFile(e.target.files?.[0] ?? null)} /></label>
          </div>
          <label>Display name <input value={profile.displayName} onChange={e => setProfile({ ...profile, displayName: e.target.value })} /></label>
          <label>Bio <textarea value={profile.bio} onChange={e => setProfile({ ...profile, bio: e.target.value })} /></label>
          <label>Payment display unit
            <select value={profile.displayUnit} onChange={e => setProfile({ ...profile, displayUnit: e.target.value })}>
              <option value='server_default'>Use server default ({paymentUnitLabel(status?.displayUnit ?? 'sats')})</option>
              <option value='sats'>Satoshis</option>
              <option value='usd_cents'>USD cents</option>
            </select>
          </label>
          <button className='button' type='button' onClick={() => { void save().catch(err => setMessage(err.message)) }}><Check size={18} /> Save profile</button>
        </section>
        <section className='tool-panel'>
          <h2>New work</h2>
          {!canPublish && <p className='empty'>This server is private. Only admins can create publications right now.</p>}
          <form onSubmit={e => { e.preventDefault(); void createAndUpload().catch(err => setMessage(err.message)) }}>
            <label>Title <input disabled={!canPublish} value={title} onChange={e => setTitle(e.target.value)} /></label>
            <label>Description <textarea disabled={!canPublish} value={description} onChange={e => setDescription(e.target.value)} /></label>
            <label>PDF, docx, or ePub <input disabled={!canPublish} type='file' accept='.pdf,.docx,.epub' onChange={e => setSelectedFile(e.target.files?.[0] ?? null)} /></label>
            <button className='button' disabled={!canPublish} type='submit'><Upload size={18} /> Upload work</button>
          </form>
        </section>
      </div>
      {message !== '' && !isWalletHelpMessage(message) && <p className='notice'>{message}</p>}
      <WalletHelp message={message} />
      <section className='tool-panel publication-list'>
        <h2>Your publications</h2>
        {publications.map(pub => (
          <div className='publication-editor' key={pub.id}>
            <label>Title <input value={pub.title ?? ''} onChange={e => setPublications(items => items.map(item => item.id === pub.id ? { ...item, title: e.target.value } : item))} /></label>
            <label>Description <textarea value={pub.description ?? ''} onChange={e => setPublications(items => items.map(item => item.id === pub.id ? { ...item, description: e.target.value } : item))} /></label>
            <div className='row'>
              <span>{pub.status} · {pub.page_count} pages</span>
              {Number(pub.page_count) > 0 && <Link className='button secondary' to={`/author/read/${String(pub.id)}/1`}>Preview</Link>}
              <button type='button' onClick={() => { void updatePublication(pub).catch(err => setMessage(err.message)) }}>Save</button>
              {pub.status === 'published' && <button type='button' onClick={() => { void unpublishPublication(pub.id).catch(err => setMessage(err.message)) }}>Unpublish</button>}
              <button type='button' className='danger' onClick={() => { void deletePublication(pub.id).catch(err => setMessage(err.message)) }}>Delete</button>
            </div>
          </div>
        ))}
        {publications.length === 0 && <p className='empty'>No drafts or publications yet.</p>}
      </section>
      <section className='tool-panel publication-list'>
        <h2>Payouts</h2>
        <p>Your payable author balance is {balanceSats} sats. Pay it directly into the BRC100 wallet you are using now.</p>
        <div className='payout-actions'>
          <button className='button primary-action' disabled={payoutBusy || (balanceSats <= 0 && pendingPayout == null)} type='button' onClick={() => { void requestPayout().catch(err => { setShowPayoutSupport(true); setMessage(err.message) }) }}>
            {pendingPayout != null ? <RefreshCw size={18} /> : <Check size={18} />}
            {pendingPayout != null ? 'Retry wallet receipt' : `Pay out ${balanceSats} sats`}
          </button>
          <button className='button secondary' type='button' onClick={() => setShowPayoutSupport(value => !value)}>
            <MessageCircle size={18} /> Payout support
          </button>
        </div>
        <p className='hint'>PaperTrade creates a BRC29 wallet payment to your identity key. Your PaperTrade balance is reduced only after your wallet confirms receipt.</p>
        {payouts.map(payout => (
          <div className='row' key={payout.id}>
            <span>{payout.amount_sats} sats</span>
            <span>{payout.status}</span>
            <span>{payout.destination_type}</span>
            {payout.failure_reason != null && payout.failure_reason !== '' && <span>{payout.failure_reason}</span>}
          </div>
        ))}
        {payouts.length === 0 && <p className='empty'>No payouts recorded yet.</p>}
        {showPayoutSupport && <FeedbackPanel surface='author-payout' />}
      </section>
    </section>
  )
}

function Admin ({ status, refreshStatus }: { status: Status | null, refreshStatus: () => Promise<void> }): JSX.Element {
  const [activeTab, setActiveTab] = useState<'review' | 'appearance' | 'wallet' | 'admins' | 'payouts' | 'telemetry'>('review')
  const [message, setMessage] = useState('')
  const [publications, setPublications] = useState<AdminPublication[]>([])
  const [authorBalances, setAuthorBalances] = useState<any[]>([])
  const [payouts, setPayouts] = useState<any[]>([])
  const [admins, setAdmins] = useState<AdminUser[]>([])
  const [telemetry, setTelemetry] = useState<ClientEvent[]>([])
  const [telemetrySummary, setTelemetrySummary] = useState<Array<{ event_name: string, severity: string, count: number }>>([])
  const [appearance, setAppearance] = useState<Appearance>(appearanceFromStatus(status))
  const [adminSettings, setAdminSettings] = useState<AdminSettings>({
    mode: status?.mode ?? 'private_publish',
    pricePerPageSats: status?.pricePerPageSats ?? 25,
    commissionBps: status?.commissionBps ?? 1000,
    displayUnit: status?.displayUnit ?? 'sats',
    walletStorageUrl: status?.walletStorageUrl ?? 'https://storage.babbage.systems'
  })
  const [newAdminKey, setNewAdminKey] = useState('')
  const [serverWallet, setServerWallet] = useState<ServerWallet | null>(null)
  const [fundAmountSats, setFundAmountSats] = useState(1000)
  const [payoutForm, setPayoutForm] = useState({
    authorIdentityKey: '',
    amountSats: 0,
    destinationType: 'legacy_address',
    destination: ''
  })
  const refresh = async (): Promise<void> => {
    const [pubRes, ledgerRes, paymentRes, settingsRes, walletRes] = await Promise.all([
      authFetch(`${API}/admin/publications`, undefined, 'load publication review'),
      authFetch(`${API}/admin/ledger`, undefined, 'load the ledger'),
      authFetch(`${API}/admin/payments`, undefined, 'load payments'),
      authFetch(`${API}/admin/settings`, undefined, 'load admin settings'),
      authFetch(`${API}/admin/wallet`, undefined, 'load the server wallet')
    ])
    const pubJson = await pubRes.json()
    const ledgerJson = await ledgerRes.json()
    const paymentJson = await paymentRes.json()
    const settingsJson = await settingsRes.json()
    const walletJson = await walletRes.json()
    if (!pubRes.ok) throw new Error(pubJson.message ?? 'Could not load publication review')
    if (!ledgerRes.ok) throw new Error(ledgerJson.message ?? 'Could not load ledger')
    if (!paymentRes.ok) throw new Error(paymentJson.message ?? 'Could not load payments')
    if (!settingsRes.ok) throw new Error(settingsJson.message ?? 'Could not load admin list')
    if (!walletRes.ok) throw new Error(walletJson.message ?? 'Could not load server wallet')
    setPublications(pubJson.publications ?? [])
    setAuthorBalances(ledgerJson.authorBalances ?? [])
    setPayouts(paymentJson.payouts ?? [])
    setAdmins(settingsJson.admins ?? [])
    const loadedSettings = settingsJson.settings ?? {}
    setAdminSettings({
      mode: loadedSettings.mode ?? 'private_publish',
      pricePerPageSats: Number(loadedSettings.price_per_page_sats ?? 25),
      commissionBps: Number(loadedSettings.commission_bps ?? 1000),
      displayUnit: loadedSettings.display_unit ?? 'sats',
      walletStorageUrl: loadedSettings.wallet_storage_url ?? 'https://storage.babbage.systems'
    })
    setAppearance({
      ...DEFAULT_APPEARANCE,
      ...(settingsJson.appearance ?? {}),
      theme: {
        ...DEFAULT_APPEARANCE.theme,
        ...(settingsJson.appearance?.theme ?? {})
      }
    })
    setServerWallet({ serverPublicKey: walletJson.serverPublicKey, balanceSats: Number(walletJson.balanceSats ?? 0) })
  }
  const loadTelemetry = async (): Promise<void> => {
    const res = await authFetch(`${API}/admin/telemetry`, undefined, 'load diagnostics')
    const json = await res.json()
    if (!res.ok) throw new Error(json.message ?? 'Could not load diagnostics')
    setTelemetry(json.events ?? [])
    setTelemetrySummary(json.summary ?? [])
  }
  useEffect(() => { void refresh().catch(err => setMessage(friendlyErrorMessage(err, 'Could not load admin workspace'))) }, [])
  useEffect(() => {
    if (activeTab === 'telemetry') void loadTelemetry().catch(err => setMessage(friendlyErrorMessage(err, 'Could not load diagnostics')))
  }, [activeTab])
  useEffect(() => {
    if (status == null) return
    setAppearance(appearanceFromStatus(status))
    setAdminSettings({
      mode: status.mode,
      pricePerPageSats: status.pricePerPageSats,
      commissionBps: status.commissionBps,
      displayUnit: status.displayUnit,
      walletStorageUrl: status.walletStorageUrl
    })
  }, [status])
  const saveAppearance = async (): Promise<void> => {
    const res = await authFetch(`${API}/admin/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: adminSettings.mode,
        pricePerPageSats: adminSettings.pricePerPageSats,
        commissionBps: adminSettings.commissionBps,
        displayUnit: adminSettings.displayUnit,
        walletStorageUrl: adminSettings.walletStorageUrl,
        appearance
      })
    })
    const json = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(json.message ?? 'Could not save appearance')
    await Promise.all([refresh(), refreshStatus()])
    setMessage('Appearance preferences saved.')
    postSignal('admin.appearance_saved', usercomMetadata({ surface: 'admin-appearance', tags: ['appearance'], context: { serverName: appearance.serverName, newsstandLabel: appearance.newsstandLabel } }))
  }
  const uploadAppearanceAsset = async (kind: 'logo' | 'icon' | 'og_image', file: File): Promise<void> => {
    const res = await uploadJsonFile(`${API}/admin/appearance/assets`, file, { kind })
    const json = await res.json().catch(() => ({}))
    if (!res.ok || typeof json.url !== 'string') throw new Error(json.message ?? 'Could not upload appearance image')
    const field = kind === 'logo' ? 'logoUrl' : kind === 'icon' ? 'iconUrl' : 'ogImageUrl'
    setAppearance(current => ({ ...current, [field]: json.url }))
    setMessage('Image uploaded. Save appearance to publish it.')
  }
  const review = async (id: string, action: 'publish' | 'reject' | 'unpublish' | 'return_to_review'): Promise<void> => {
    const res = await authFetch(`${API}/admin/publications/${id}/review`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action })
    })
    const json = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(json.message ?? 'Review failed')
    await refresh()
    const labels: Record<string, string> = {
      publish: 'Publication published.',
      reject: 'Publication rejected and deleted.',
      unpublish: 'Publication unpublished.',
      return_to_review: 'Publication returned to review.'
    }
    setMessage(labels[action])
    postSignal('admin.publication_reviewed', usercomMetadata({ surface: 'admin', tags: [`action:${action}`], context: { publicationId: id } }))
  }
  const addAdmin = async (): Promise<void> => {
    const identityKey = newAdminKey.trim()
    if (identityKey === '') throw new Error('Enter an identity key to add an admin.')
    const res = await authFetch(`${API}/admin/admins`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identityKey })
    })
    const json = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(json.message ?? 'Could not add admin')
    setNewAdminKey('')
    await refresh()
    setMessage('Admin added.')
  }
  const removeAdmin = async (identityKey: string): Promise<void> => {
    const res = await authFetch(`${API}/admin/admins/${encodeURIComponent(identityKey)}`, { method: 'DELETE' })
    const json = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(json.message ?? 'Could not remove admin')
    await refresh()
    setMessage('Admin removed.')
  }
  const fundServer = async (): Promise<void> => {
    if (fundAmountSats <= 0) throw new Error('Enter a funding amount greater than zero.')
    const res = await authFetch(`${API}/admin/funding`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amountSats: fundAmountSats })
    }, 'fund the server wallet')
    const json = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(json.message ?? 'Could not fund server wallet')
    await refresh()
    setMessage(`Server wallet funded with ${fundAmountSats} sats.`)
  }
  const createPayout = async (): Promise<void> => {
    const res = await authFetch(`${API}/admin/payouts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payoutForm)
    })
    const json: { message?: string, payoutStatus?: string, failureReason?: string | null } = await res.json()
    if (!res.ok) throw new Error(json.message ?? 'Could not create payout')
    await refresh()
    const payoutStatus = json.payoutStatus ?? 'created'
    setMessage(payoutStatus === 'failed' ? `Payout failed: ${json.failureReason ?? 'unknown error'}` : `Payout ${payoutStatus}.`)
    postSignal('admin.payout_created', usercomMetadata({ surface: 'admin', tags: [`status:${payoutStatus}`], context: { authorIdentityKey: payoutForm.authorIdentityKey, amountSats: payoutForm.amountSats, destinationType: payoutForm.destinationType } }))
  }
  const reviewCount = publications.filter(pub => pub.status === 'submitted' || pub.status === 'draft').length
  return (
    <section className='surface'>
      <header className='page-head'>
        <div>
          <h1>Admin</h1>
          <p>Review publications, tune the public experience, and manage server operations.</p>
        </div>
        <Link className='button secondary' to='/setup'>Server setup</Link>
      </header>
      <div className='admin-tabs' role='tablist' aria-label='Admin sections'>
        <button className={activeTab === 'review' ? 'tab active' : 'tab'} type='button' onClick={() => setActiveTab('review')}><FileText size={18} /> Review <span>{reviewCount}</span></button>
        <button className={activeTab === 'appearance' ? 'tab active' : 'tab'} type='button' onClick={() => setActiveTab('appearance')}><Palette size={18} /> Appearance</button>
        <button className={activeTab === 'wallet' ? 'tab active' : 'tab'} type='button' onClick={() => setActiveTab('wallet')}><Library size={18} /> Wallet</button>
        <button className={activeTab === 'admins' ? 'tab active' : 'tab'} type='button' onClick={() => setActiveTab('admins')}><User size={18} /> Admins</button>
        <button className={activeTab === 'payouts' ? 'tab active' : 'tab'} type='button' onClick={() => setActiveTab('payouts')}><Check size={18} /> Payouts</button>
        <button className={activeTab === 'telemetry' ? 'tab active' : 'tab'} type='button' onClick={() => setActiveTab('telemetry')}><Activity size={18} /> Diagnostics</button>
      </div>
      {activeTab === 'review' && (
        <section className='tool-panel'>
          <h2>Publication review</h2>
          {publications.map(pub => (
            <article className='review-card' key={pub.id}>
              <div className='review-main'>
                <div>
                  <span className={`status-pill status-${pub.status}`}>{pub.status}</span>
                  <h3>{pub.title}</h3>
                  <p>{pub.description ?? 'No description provided.'}</p>
                </div>
                <div className='review-meta'>
                  <IdentityPill identityKey={pub.author_identity_key} label={pub.display_name} />
                  <span>{Number(pub.page_count ?? 0)} pages</span>
                </div>
              </div>
              <div className='review-actions'>
                {Number(pub.page_count ?? 0) > 0 && <Link className='button secondary' to={`/admin/read/${String(pub.id)}/1`}>Preview</Link>}
                {pub.status === 'published'
                  ? (
                    <>
                      <button type='button' onClick={() => { void review(pub.id, 'unpublish').catch(err => setMessage(err.message)) }}>Unpublish</button>
                      <button type='button' className='secondary' onClick={() => { void review(pub.id, 'return_to_review').catch(err => setMessage(err.message)) }}>Return to review</button>
                    </>
                    )
                  : (
                    <>
                      <button type='button' disabled={Number(pub.page_count ?? 0) < 5} onClick={() => { void review(pub.id, 'publish').catch(err => setMessage(err.message)) }}>Publish</button>
                      <button type='button' className='danger' onClick={() => { void review(pub.id, 'reject').catch(err => setMessage(err.message)) }}>Reject and delete</button>
                    </>
                    )}
              </div>
            </article>
          ))}
          {publications.length === 0 && <p className='empty'>No publications to review yet.</p>}
        </section>
      )}
      {activeTab === 'appearance' && (
        <section className='tool-panel appearance-workspace'>
          <div className='appearance-form'>
            <div>
              <h2>Appearance preferences</h2>
              <p className='hint'>These settings change the server name, public labels, install manifest, link previews, and the theme everyone sees.</p>
            </div>
            <div className='form-grid two'>
              <label>Server name <input value={appearance.serverName} onChange={e => setAppearance({ ...appearance, serverName: e.target.value })} /></label>
              <label>{appearance.newsstandLabel} label <input value={appearance.newsstandLabel} onChange={e => setAppearance({ ...appearance, newsstandLabel: e.target.value })} /></label>
            </div>
            <label>Reader tagline <input value={appearance.tagline} onChange={e => setAppearance({ ...appearance, tagline: e.target.value })} /></label>
            <label>Meta title <input value={appearance.metaTitle} onChange={e => setAppearance({ ...appearance, metaTitle: e.target.value })} /></label>
            <label>Meta description <textarea value={appearance.metaDescription} onChange={e => setAppearance({ ...appearance, metaDescription: e.target.value })} /></label>
            <div className='theme-grid'>
              {([
                ['primary', 'Primary'],
                ['accent', 'Accent'],
                ['background', 'Background'],
                ['surface', 'Surface'],
                ['text', 'Text'],
                ['muted', 'Muted'],
                ['border', 'Border']
              ] as Array<[keyof Appearance['theme'], string]>).map(([key, label]) => (
                <label className='color-field' key={key}>
                  <span>{label}</span>
                  <input type='color' value={appearance.theme[key]} onChange={e => setAppearance({ ...appearance, theme: { ...appearance.theme, [key]: e.target.value } })} />
                  <input value={appearance.theme[key]} onChange={e => setAppearance({ ...appearance, theme: { ...appearance.theme, [key]: e.target.value } })} />
                </label>
              ))}
            </div>
            <div className='asset-grid'>
              <label><Image size={18} /> Logo <input type='file' accept='image/png,image/jpeg,image/webp,image/gif' onChange={e => { const file = e.target.files?.[0]; if (file != null) void uploadAppearanceAsset('logo', file).catch(err => setMessage(err.message)) }} /></label>
              <label><Image size={18} /> App icon <input type='file' accept='image/png,image/jpeg,image/webp,image/gif' onChange={e => { const file = e.target.files?.[0]; if (file != null) void uploadAppearanceAsset('icon', file).catch(err => setMessage(err.message)) }} /></label>
              <label><Image size={18} /> Share image <input type='file' accept='image/png,image/jpeg,image/webp,image/gif' onChange={e => { const file = e.target.files?.[0]; if (file != null) void uploadAppearanceAsset('og_image', file).catch(err => setMessage(err.message)) }} /></label>
            </div>
            <button className='button primary-action' type='button' onClick={() => { void saveAppearance().catch(err => setMessage(err.message)) }}><Check size={18} /> Save appearance</button>
          </div>
          <aside className='appearance-preview' style={appearanceStyle(appearance)}>
            <div className='preview-brand'>
              {appearance.logoUrl != null && appearance.logoUrl !== '' ? <img src={appearance.logoUrl} alt='' /> : <Library size={26} />}
              <strong>{appearance.serverName}</strong>
            </div>
            <span className='step-label'>{appearance.newsstandLabel}</span>
            <h2>{appearance.metaTitle}</h2>
            <p>{appearance.tagline}</p>
            <div className='preview-card'>
              <span>Primary action</span>
              <button type='button'>Open</button>
            </div>
          </aside>
        </section>
      )}
      {activeTab === 'wallet' && (
        <section className='tool-panel publication-list'>
          <h2>Server wallet</h2>
          <div className='wallet-summary'>
            <div>
              <span className='hint'>Spendable balance</span>
              <strong>{serverWallet?.balanceSats ?? 0} sats</strong>
            </div>
            <IdentityPill identityKey={serverWallet?.serverPublicKey} label='PaperTrade server' />
          </div>
          <form className='inline-form' onSubmit={e => { e.preventDefault(); void fundServer().catch(err => setMessage(friendlyErrorMessage(err, 'Could not fund server wallet'))) }}>
            <label>Amount in sats <input type='number' min='1' value={fundAmountSats} onChange={e => setFundAmountSats(Number(e.target.value))} /></label>
            <button className='button primary-action' type='submit'>Fund server wallet</button>
          </form>
          <p className='hint'>Funding uses the admin wallet you are using now. This gives the server wallet enough BSV to pay author withdrawals and cover fees.</p>
        </section>
      )}
      {activeTab === 'admins' && (
        <section className='tool-panel publication-list'>
          <h2>Admins</h2>
          <form className='inline-form' onSubmit={e => { e.preventDefault(); void addAdmin().catch(err => setMessage(err.message)) }}>
            <label>Identity key <input value={newAdminKey} onChange={e => setNewAdminKey(e.target.value)} placeholder='Admin identity key' /></label>
            <button className='button primary-action' type='submit'>Add admin</button>
          </form>
          <div className='admin-list'>
            {admins.map(admin => (
              <div className='admin-list-row' key={admin.identity_key}>
                <IdentityPill identityKey={admin.identity_key} />
                <button type='button' className='danger' disabled={admins.length <= 1} onClick={() => { void removeAdmin(admin.identity_key).catch(err => setMessage(err.message)) }}>Remove</button>
              </div>
            ))}
          </div>
        </section>
      )}
      {activeTab === 'payouts' && (
        <section className='tool-panel publication-list'>
          <h2>Payouts</h2>
          <p className='hint'>Select an author balance to fill the payout form. Failed payouts remain in history and do not reduce the author balance.</p>
          <div className='admin-grid compact'>
            <form onSubmit={e => { e.preventDefault(); void createPayout().catch(err => setMessage(err.message)) }}>
              <label>Author identity key <input value={payoutForm.authorIdentityKey} onChange={e => setPayoutForm({ ...payoutForm, authorIdentityKey: e.target.value })} /></label>
              <label>Amount in sats <input type='number' min='0' value={payoutForm.amountSats} onChange={e => setPayoutForm({ ...payoutForm, amountSats: Number(e.target.value) })} /></label>
              <label>Destination type
                <select value={payoutForm.destinationType} onChange={e => setPayoutForm({ ...payoutForm, destinationType: e.target.value })}>
                  <option value='legacy_address'>Legacy BSV address</option>
                  <option value='brc100_identity'>BRC100 identity key</option>
                </select>
              </label>
              <label>Destination <input value={payoutForm.destination} onChange={e => setPayoutForm({ ...payoutForm, destination: e.target.value })} /></label>
              <button className='button' type='submit'>Create payout</button>
            </form>
            <div>
              <h2>Author balances</h2>
              {authorBalances.map(balance => (
                <button className='balance-row' type='button' key={balance.account_identity_key} onClick={() => setPayoutForm({ ...payoutForm, authorIdentityKey: balance.account_identity_key, amountSats: Number(balance.balance_sats ?? 0) })}>
                  <IdentityPill identityKey={balance.account_identity_key} />
                  <strong>{Number(balance.balance_sats ?? 0)} sats</strong>
                </button>
              ))}
              {authorBalances.length === 0 && <p className='empty'>No author balances yet.</p>}
            </div>
          </div>
          <h2>Payout history</h2>
          {payouts.map(payout => (
            <div className='row' key={payout.id}>
              <span>{payout.amount_sats} sats</span>
              <span>{payout.status}</span>
              <span>{payout.destination_type}</span>
            </div>
          ))}
          {payouts.length === 0 && <p className='empty'>No payouts have been created yet.</p>}
        </section>
      )}
      {activeTab === 'telemetry' && (
        <section className='tool-panel publication-list'>
          <div className='page-head'>
            <div>
              <h2>Diagnostics</h2>
              <p className='hint'>Recent client events, wallet failures, mobile lifecycle changes, and slow or failed interactions captured by this PaperTrade server.</p>
            </div>
            <button className='button secondary' type='button' onClick={() => { void loadTelemetry().catch(err => setMessage(err.message)) }}><RefreshCw size={18} /> Refresh</button>
          </div>
          <div className='metric-grid'>
            {telemetrySummary.slice(0, 6).map(item => (
              <div className='metric-card' key={`${item.event_name}:${item.severity}`}>
                <strong>{Number(item.count ?? 0)}</strong>
                <span>{item.event_name}</span>
                <small>{item.severity}</small>
              </div>
            ))}
            {telemetrySummary.length === 0 && <p className='empty'>No client diagnostics recorded in the last 24 hours.</p>}
          </div>
          <div className='telemetry-list'>
            {telemetry.map(event => {
              const parsedContext = (() => {
                try {
                  return event.context != null ? JSON.parse(event.context) : {}
                } catch {
                  return {}
                }
              })()
              return (
                <div className={`telemetry-row telemetry-${event.severity}`} key={event.id}>
                  <div>
                    <strong>{event.event_name}</strong>
                    <span>{event.severity} · {event.route ?? event.path ?? 'unknown route'} · {event.received_at ?? ''}</span>
                    <small>session {event.session_id ?? 'unknown'}{event.request_id != null ? ` · request ${event.request_id}` : ''}</small>
                  </div>
                  <pre>{JSON.stringify(parsedContext, null, 2).slice(0, 1200)}</pre>
                </div>
              )
            })}
            {telemetry.length === 0 && <p className='empty'>No diagnostic events yet.</p>}
          </div>
        </section>
      )}
      {message !== '' && !isWalletHelpMessage(message) && <p className='notice'>{message}</p>}
      <WalletHelp message={message} />
    </section>
  )
}

function About ({ status }: { status: Status | null }): JSX.Element {
  const appearance = appearanceFromStatus(status)
  const walletOptions = platformWalletOptions()
  useEffect(() => {
    setClientMeta(`About ${appearance.serverName} | BSV per-page publishing`, appearance.metaDescription)
  }, [appearance.metaDescription, appearance.serverName])
  return (
    <section className='surface about-surface'>
      <header className='page-head about-head'>
        <div>
          <span className='step-label'>Open BSV newsstand</span>
          <h1>{appearance.serverName} lets writing sell one page at a time.</h1>
          <p>{appearance.metaDescription}</p>
        </div>
        <ShareButton title={appearance.serverName} text={appearance.tagline} path='/about' />
      </header>

      <div className='about-grid'>
        <section className='tool-panel about-panel'>
          <BookOpen size={24} />
          <h2>For readers</h2>
          <p>Start at the {appearance.newsstandLabel.toLowerCase()}, read page 1, then continue in a compatible wallet browser when a paid page asks for authentication and payment.</p>
          <Link className='button' to='/'>Open {appearance.newsstandLabel.toLowerCase()}</Link>
        </section>
        <section className='tool-panel about-panel'>
          <User size={24} />
          <h2>For authors</h2>
          <p>Your BRC100 identity key is your account. Create an author profile, upload a PDF, docx, or ePub, preview rendered pages, and manage payouts.</p>
          <Link className='button' to='/author'>Author workspace</Link>
        </section>
        <section className='tool-panel about-panel'>
          <Settings size={24} />
          <h2>For operators</h2>
          <p>Run a private or public-submission PaperTrade server with editorial review, server-wide pricing, commission settings, and audited wallet balances.</p>
          <a className='button secondary' href={PAPERTRADE_GITHUB_URL} target='_blank' rel='noreferrer'><Github size={18} /> Deploy your own</a>
        </section>
      </div>

      <section className='tool-panel publication-list'>
        <h2>Compatible wallets</h2>
        <div className='wallet-options'>
          {walletOptions.map(option => (
            <a className='wallet-option' href={option.href} target='_blank' rel='noreferrer' key={option.label}>
              {option.icon === 'phone' ? <Smartphone size={20} /> : <Monitor size={20} />}
              <span>
                <strong>{option.label}</strong>
                <small>{option.description}</small>
              </span>
              <ExternalLink size={16} />
            </a>
          ))}
        </div>
      </section>

      <section className='tool-panel publication-list'>
        <h2>Server contract</h2>
        <div className='contract-grid'>
          <a href='/manifest.json' target='_blank' rel='noreferrer'>Wallet and PWA manifest</a>
          <a href='/wallet-manifest.json' target='_blank' rel='noreferrer'>Compatibility alias</a>
          <a href='/.well-known/wallet-manifest.json' target='_blank' rel='noreferrer'>Well-known alias</a>
          <a href='/sitemap.xml' target='_blank' rel='noreferrer'>Sitemap</a>
        </div>
        <p className='hint'>{appearance.serverName} is {status?.setupComplete === true ? 'configured' : 'awaiting setup'} and currently runs in {status?.mode === 'public_submissions' ? 'public submission' : 'private publishing'} mode.</p>
      </section>
    </section>
  )
}

function Help ({ status }: { status: Status | null }): JSX.Element {
  const appearance = appearanceFromStatus(status)
  useEffect(() => {
    setClientMeta(`Help | ${appearance.serverName}`, `Answers about reading, sats, wallets, public-domain works, and feedback on ${appearance.serverName}.`)
  }, [appearance.serverName])
  const price = listedPagePrice(status)
  return (
    <section className='surface help-surface'>
      <header className='page-head help-head'>
        <div>
          <h1>Help</h1>
          <p>Answers for readers using {appearance.serverName} on mobile or desktop.</p>
        </div>
        <button className='button secondary' type='button' onClick={() => window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' })}>
          <MessageCircle size={18} /> Feedback
        </button>
      </header>

      <div className='faq-list'>
        <section className='faq-item'>
          <h2>What are sats?</h2>
          <p>Sats are satoshis, the smallest unit of Bitcoin. PaperTrade prices paid pages in sats so a reader can unlock one page at a time instead of buying a whole file up front.</p>
        </section>
        <section className='faq-item'>
          <h2>What does "page 1 free" mean?</h2>
          <p>You can read the first page without paying. {price == null ? 'Check each later page for its price.' : `Each paid page costs ${price}. Review the total in your wallet before paying.`}</p>
        </section>
        <section className='faq-item'>
          <h2>How long can I reread a paid page?</h2>
          <p>{pageTerms} Rereading costs nothing and doesn’t extend access. If a page is unpublished, you can’t open it until it’s published again. Deleting the publication ends access.</p>
        </section>
        <section className='faq-item'>
          <h2>Why do I need a wallet?</h2>
          <p>A wallet handles identity, authentication, and payments. PaperTrade does not take custody of your wallet. On mobile, opening PaperTrade in a compatible wallet browser usually gives the smoothest reading flow.</p>
        </section>
        <section className='faq-item'>
          <h2>Are the library books real public-domain works?</h2>
          <p>Yes. The default library works use public-domain Project Gutenberg text and cover art from the bundled public-domain catalog. Publication pages link to the source record when one is available.</p>
        </section>
        <section className='faq-item'>
          <h2>Why do I see author names instead of wallet identities?</h2>
          <p>Reader pages show the human author name first. Wallet identity cards are still used in author and admin workflows where account ownership matters.</p>
        </section>
        <section className='faq-item'>
          <h2>How do I leave feedback?</h2>
          <p>Use the Feedback button in the header, the form on the newsstand, or the form below. The diagnostic ID helps connect feedback to the session without requiring a login.</p>
        </section>
      </div>

      <FeedbackPanel surface='help' />
    </section>
  )
}

function AppRoutes ({ status, refresh }: { status: Status | null, refresh: () => Promise<void> }): JSX.Element {
  const location = useLocation()
  const needsSetup = useMemo(() => status != null && !status.setupComplete, [status])
  return (
    <Shell status={status}>
      <Analytics status={status} />
      {needsSetup && location.pathname !== '/setup' && (
        <div className='setup-banner'><Link to='/setup'>Complete first-run setup</Link></div>
      )}
      <Routes>
        <Route path='/' element={<Newsstand status={status} />} />
        <Route path='/publication/:id' element={<PublicationDetail status={status} />} />
        <Route path='/read/:id/:pageNumber' element={<Reader />} />
        <Route path='/settings' element={<ReaderSettings />} />
        <Route path='/author' element={<Author status={status} />} />
        <Route path='/author/read/:id/:pageNumber' element={<AuthorPreview />} />
        <Route path='/admin' element={<Admin status={status} refreshStatus={refresh} />} />
        <Route path='/admin/read/:id/:pageNumber' element={<AuthorPreview />} />
        <Route path='/setup' element={<Setup status={status} refresh={refresh} />} />
        <Route path='/help' element={<Help status={status} />} />
        <Route path='/about' element={<About status={status} />} />
      </Routes>
    </Shell>
  )
}

function App (): JSX.Element {
  const [status, refresh] = useStatus()
  return (
    <BrowserRouter>
      <AppRoutes status={status} refresh={refresh} />
    </BrowserRouter>
  )
}

const root = document.getElementById('root')
if (root == null) throw new Error('Root element not found')
createRoot(root).render(<App />)

if ('serviceWorker' in navigator && window.location.protocol === 'https:') {
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('/sw.js').catch(() => undefined)
  })
}
