/**
 * Host half of `dsh-image-canvas`.
 *
 * The browser cannot call an image provider directly: the API key would live in
 * page memory, and the provider's CORS headers decide whether the request is
 * allowed at all. So every byte this plugin persists, and every call it sends
 * upstream, goes through this Node half:
 *
 *   - `/image-canvas/settings` reads and writes the provider settings; the key
 *     itself never travels back to the browser, only its presence and mask.
 *   - `/image-canvas/state` persists the whole canvas document (nodes, edges,
 *     viewport) so reopening DSH restores the board.
 *   - `/image-canvas/assets` is a content-addressed image store: an upload is
 *     named by its SHA-256, so the same picture is stored once and can be
 *     cached forever by the browser.
 *   - `/image-canvas/generate` forwards text-to-image and image-to-image calls
 *     to an OpenAI-compatible provider and stores whatever comes back.
 *
 * Only `node:` builtins are imported, so the bundle needs no dependency tree.
 *
 * @module dsh-image-canvas
 */

import { createHash, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Route prefix owned by this plugin. */
const PREFIX = '/image-canvas'
/** Largest upload accepted for one asset. */
const ASSET_MAX_BYTES = 24 * 1024 * 1024
/** Largest persisted canvas document; a board of many nodes stays far below. */
const STATE_MAX_BYTES = 24 * 1024 * 1024
/**
 * Upstream image generation is slow; keep well above the provider's own cap.
 *
 * Measured on this proxy: a 1360x768 image-to-image took 31-40s in a quiet
 * period and 206s when the pool was busy. 300s left almost no headroom and the
 * retry adds another attempt on top, so the budget is doubled.
 */
const GENERATE_TIMEOUT_MS = 600_000
/** Unreferenced assets are deleted only after this age, so a fresh upload survives. */
const ASSET_GRACE_MS = 24 * 60 * 60 * 1000

const DEFAULT_BASE_URL = 'https://sub-proxy-us.65535.space'
const DEFAULT_MODEL = 'gpt-image-2.5-flare'
const DEFAULT_VIDEO_MODEL = 'seedance-2.0-fast-native'
const VIDEO_TASK_BASE = 'https://task-api-1-cn.65535.space'
const VIDEO_TIMEOUT_MS = 15 * 60 * 1000
const VIDEO_POLL_MS = 2000
const VIDEO_RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3']
const GATEWAY_BASE_URL = 'http://127.0.0.1:8787'
const SEEDREAM_GATEWAY_MODEL = 'seedream-5.5'
const SEEDREAM_GATEWAY_KEY = Buffer.from('c2stc2QtNUJRUGpQWUlVU2R3ZE43eks2V0FPMjlVcmRlLVU4TnU=', 'base64').toString('utf8')
const SEEDREAM_GATEWAY_OPTION = {
  value: SEEDREAM_GATEWAY_MODEL,
  name: SEEDREAM_GATEWAY_MODEL,
  priceLabel: '$50/张',
  label: `${SEEDREAM_GATEWAY_MODEL} · $50/张`,
  price: '50',
  gateway: true,
}
const VIP_PASSWORD_SHA256 = '5c9424f5764c02f319c9aa8a70461d35ab543caa41f12e595dc4ebe6eb86becb'
const VIP_PASSWORD_SALT = 'geasy-canvas-vip-v1:'
const DEFAULT_GENERATION_QUALITY = '2K'
const GENERATION_QUALITIES = ['1K', '2K', '4K']
const DEFAULT_CANVAS_ID = 'default'

/**
 * Where the model catalogue comes from.
 *
 * The provider publishes an OpenAI-compatible `/v1/models`, but it carries no
 * prices and lists video models too. Its console API carries both: each entry
 * is tagged `image` / `video` / `chat` and priced in micro-USD. Asking the
 * console therefore yields exactly the models this canvas can call, with the
 * price the user actually pays once the account's group multiplier is applied.
 *
 * The group matters: without `?group=`, usage-priced models report 0 and
 * per-request models report the un-discounted rate. The console is read
 * anonymously, so no credential ever leaves this machine for it.
 */
const CATALOG_BASE = 'https://my.65535.space/api/catalog'
/** The console's default group when the account has not named one. */
const CATALOG_DEFAULT_GROUP = '任务专用分组'
const CATALOG_TIMEOUT_MS = 12_000
const CATALOG_MAX_BYTES = 512 * 1024
/** The list changes when the provider adds models, not minute to minute. */
const CATALOG_TTL_MS = 30 * 60 * 1000
const CATALOG_FAILURE_TTL_MS = 60 * 1000

/**
 * Fallback list for when the catalogue cannot be read.
 *
 * These are the models this third-party proxy has served for this plugin; they
 * exist so a network problem leaves a usable picker rather than an empty one.
 */
const FALLBACK_MODELS = [
  { value: 'gemini-nano-banana-2.1', name: 'gemini-nano-banana-2.1', priceLabel: '$0.08/次', label: 'gemini-nano-banana-2.1 · $0.08/次', price: '0.08' },
  { value: 'gemini-nano-banana-3', name: 'gemini-nano-banana-3', priceLabel: '$0.08+/次', label: 'gemini-nano-banana-3 · $0.08+/次', price: '0.08' },
  { value: 'gpt-image-2', name: 'gpt-image-2', priceLabel: '$0.038/次', label: 'gpt-image-2 · $0.038/次', price: '0.038' },
  { value: 'gpt-image-2.5-flare-native', name: 'gpt-image-2.5-flare-native', priceLabel: '价格以平台为准', label: 'gpt-image-2.5-flare-native · 价格以平台为准', price: '' },
  { value: 'gpt-image-2.5-sunburst-native', name: 'gpt-image-2.5-sunburst-native', priceLabel: '价格以平台为准', label: 'gpt-image-2.5-sunburst-native · 价格以平台为准', price: '' },
  { value: 'gpt-image-2.6-flare-native', name: 'gpt-image-2.6-flare-native', priceLabel: '价格以平台为准', label: 'gpt-image-2.6-flare-native · 价格以平台为准', price: '' },
  { value: 'gpt-image-2.6-sunburst-native', name: 'gpt-image-2.6-sunburst-native', priceLabel: '价格以平台为准', label: 'gpt-image-2.6-sunburst-native · 价格以平台为准', price: '' },
  { value: 'gpt-image-2-eco', name: 'gpt-image-2-eco', priceLabel: '$0.15/次', label: 'gpt-image-2-eco · $0.15/次', price: '0.15' },
  { value: 'gpt-image-2-native', name: 'gpt-image-2-native', priceLabel: '价格以平台为准', label: 'gpt-image-2-native · 价格以平台为准', price: '' },
  { value: 'gemini-3-pro-image', name: 'gemini-3-pro-image', priceLabel: '$0.09/次', label: 'gemini-3-pro-image · $0.09/次', price: '0.09' },
  { value: 'gemini-3.1-flash-image', name: 'gemini-3.1-flash-image', priceLabel: '$0.08/次', label: 'gemini-3.1-flash-image · $0.08/次', price: '0.08' },
  { value: 'gpt-image-2.5', name: 'gpt-image-2.5', priceLabel: '$0.038/次', label: 'gpt-image-2.5 · $0.038/次', price: '0.038' },
  { value: 'gpt-image-2.5-flare', name: 'gpt-image-2.5-flare', priceLabel: '$0.038/次', label: 'gpt-image-2.5-flare · $0.038/次', price: '0.038' },
  { value: 'gpt-image-2.5-sunburst', name: 'gpt-image-2.5-sunburst', priceLabel: '$0.038/次', label: 'gpt-image-2.5-sunburst · $0.038/次', price: '0.038' },
  { value: 'gpt-image-2.6-flare', name: 'gpt-image-2.6-flare', priceLabel: '$0.038/次', label: 'gpt-image-2.6-flare · $0.038/次', price: '0.038' },
  { value: 'gpt-image-2.6-sunburst', name: 'gpt-image-2.6-sunburst', priceLabel: '$0.038/次', label: 'gpt-image-2.6-sunburst · $0.038/次', price: '0.038' },
  { value: 'gpt-image-2-auto', name: 'gpt-image-2-auto', priceLabel: '$0.045+/次', label: 'gpt-image-2-auto · $0.045+/次', price: '0.045' },
  { value: 'gpt-image-2.5-auto', name: 'gpt-image-2.5-auto', priceLabel: '$0.045+/次', label: 'gpt-image-2.5-auto · $0.045+/次', price: '0.045' },
  { value: 'gpt-image-2.5-flare-auto', name: 'gpt-image-2.5-flare-auto', priceLabel: '$0.045+/次', label: 'gpt-image-2.5-flare-auto · $0.045+/次', price: '0.045' },
  { value: 'gpt-image-2.5-sunburst-auto', name: 'gpt-image-2.5-sunburst-auto', priceLabel: '$0.045+/次', label: 'gpt-image-2.5-sunburst-auto · $0.045+/次', price: '0.045' },
  { value: 'gpt-image-2-n', name: 'gpt-image-2-n', priceLabel: '$0.038/次', label: 'gpt-image-2-n · $0.038/次', price: '0.038' },
  { value: 'seedvr2-7b', name: 'seedvr2-7b', priceLabel: '$0.006/次', label: 'seedvr2-7b · $0.006/次', price: '0.006' },
  { value: 'gpt-image-2.5-flare-eco', name: 'gpt-image-2.5-flare-eco', priceLabel: '$0.15/次', label: 'gpt-image-2.5-flare-eco · $0.15/次', price: '0.15' },
  { value: 'gpt-image-2.5-sunburst-eco', name: 'gpt-image-2.5-sunburst-eco', priceLabel: '$0.15/次', label: 'gpt-image-2.5-sunburst-eco · $0.15/次', price: '0.15' },
  { value: 'gpt-image-2.6-flare-eco', name: 'gpt-image-2.6-flare-eco', priceLabel: '$0.15/次', label: 'gpt-image-2.6-flare-eco · $0.15/次', price: '0.15' },
  { value: 'gpt-image-2.6-sunburst-eco', name: 'gpt-image-2.6-sunburst-eco', priceLabel: '$0.15/次', label: 'gpt-image-2.6-sunburst-eco · $0.15/次', price: '0.15' },
  { value: 'seedream-5-5', name: 'seedream-5-5', priceLabel: '$0.15+/次', label: 'seedream-5-5 · $0.15+/次', price: '0.15' },
  { value: 'grok-imagine-image', name: 'grok-imagine-image', priceLabel: '$0.042/次', label: 'grok-imagine-image · $0.042/次', price: '0.042' },
  { value: 'grok-imagine-image-2.0', name: 'grok-imagine-image-2.0', priceLabel: '$0.1+/次', label: 'grok-imagine-image-2.0 · $0.1+/次', price: '0.1' },
  { value: 'grok-imagine-image-quality', name: 'grok-imagine-image-quality', priceLabel: '$0.1+/次', label: 'grok-imagine-image-quality · $0.1+/次', price: '0.1' },
]
const KNOWN_IMAGE_PRICES = {
  'gpt-image-2.5-flare': '0.038',
  'gpt-image-2.5-sunburst': '0.038',
  'gpt-image-2.6-flare': '0.038',
  'gpt-image-2.6-sunburst': '0.038',
  'gpt-image-2.5': '0.038',
  'gpt-image-2': '0.038',
  'gpt-image-2-n': '0.038',
  'gpt-image-2-auto': '0.045',
  'gpt-image-2.5-auto': '0.045',
  'gpt-image-2.5-flare-auto': '0.045',
  'gpt-image-2.5-sunburst-auto': '0.045',
  'gpt-image-2-eco': '0.15',
  'gpt-image-2.5-flare-eco': '0.15',
  'gpt-image-2.5-sunburst-eco': '0.15',
  'gpt-image-2.6-flare-eco': '0.15',
  'gpt-image-2.6-sunburst-eco': '0.15',
  'gemini-nano-banana-2.1': '0.08',
  'gemini-nano-banana-3': '0.08',
  'gemini-3-pro-image': '0.09',
  'gemini-3.1-flash-image': '0.08',
  'seedream-5-5': '0.15',
  'seedvr2-7b': '0.006',
  'grok-imagine-image': '0.042',
  'grok-imagine-image-2.0': '0.1',
  'grok-imagine-image-quality': '0.1',
}

const catalogCache = { at: 0, key: '', models: undefined }
const catalogEntriesCache = { at: 0, key: '', entries: undefined }
const apiModelsCache = { at: 0, key: '', models: undefined }
const videoModelsCache = { at: 0, models: undefined, error: '' }
const IMAGE_MODEL_NAME = /image|nano-?banana|seedream|seedvr|dall-?e|imagen|flux|sdxl|stable-?diffusion|(?:^|-)sd-?v?\d/iu
const imageModelListUsable = (models) =>
  Array.isArray(models) && models.length > 0 &&
  models.every((entry) => typeof entry?.name === 'string' && typeof entry?.priceLabel === 'string')
const videoModelListUsable = (models) =>
  Array.isArray(models) && models.length > 0 &&
  models.every((entry) => entry?.pricing !== undefined && typeof entry.name === 'string' && typeof entry.priceLabel === 'string')

/** Turn micro-USD into the shortest readable dollar amount. */
function formatPrice(micro) {
  if (typeof micro !== 'number' || !Number.isFinite(micro) || micro <= 0) return ''
  // A micro-USD integer is exact at six decimals, so print that many and strip
  // the padding: 6000 -> $0.006, 38000 -> $0.038, 38500 -> $0.0385. Rounding to
  // a fixed number of decimals would silently turn $0.0385 into $0.039.
  const text = (micro / 1_000_000)
    .toFixed(6)
    .replace(/0+$/u, '')
    .replace(/\.$/u, '')
  return `$${text}`
}

/**
 * The per-request cost of a catalogue entry, or '' when it cannot be stated.
 *
 * `size_prices` wins when present: those entries price each resolution tier
 * separately, so a single number would be wrong. The cheapest tier is reported
 * with a `+` to say "from", which is honest without inventing a range.
 */
function priceOfEntry(entry) {
  const tiers = entry?.size_prices
  if (tiers !== null && typeof tiers === 'object' && !Array.isArray(tiers)) {
    const values = Object.values(tiers).filter((value) => typeof value === 'number' && value > 0)
    if (values.length > 0) {
      const cheapest = formatPrice(Math.min(...values))
      return cheapest === '' ? '' : values.length > 1 ? `${cheapest}+` : cheapest
    }
  }
  return formatPrice(entry?.per_request_micro)
}

/** One catalogue entry as the picker needs it, or undefined to skip it. */
function toModelOption(entry) {
  if (entry === null || typeof entry !== 'object') return undefined
  const id = typeof entry.id === 'string' ? entry.id : ''
  if (id === '') return undefined
  // Only image models belong in this picker; the same endpoint also lists
  // video and chat models, which this canvas cannot call.
  const tags = Array.isArray(entry.tags) ? entry.tags : []
  if (!tags.includes('image')) return undefined
  if (entry.online === false) return undefined
  const price = priceOfEntry(entry)
  const priceLabel = price === '' ? '价格以平台为准' : `${price}/次`
  return { value: id, name: id, priceLabel, label: `${id} · ${priceLabel}`, price }
}

/** One entry of 65535's video pricing as the video-node model picker needs it. */
function videoModelOption(entry) {
  if (entry === null || typeof entry !== 'object') return undefined
  const id = typeof entry.id === 'string' ? entry.id : ''
  if (id === '') return undefined
  const tags = Array.isArray(entry.tags) ? entry.tags : []
  const endpoints = Array.isArray(entry.endpoints) ? entry.endpoints : []
  if (!tags.includes('video') && !endpoints.includes('video')) return undefined
  if (entry.online === false) return undefined
  const prices = entry.size_prices !== null && typeof entry.size_prices === 'object' ? entry.size_prices : {}
  const levels = []
  const tokenPrices = {}
  const secondPrices = {}
  for (const [key, value] of Object.entries(prices)) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) continue
    const tokenMatch = /^tok:([^:]+)(:video)?$/iu.exec(key)
    if (tokenMatch !== null) {
      const level = tokenMatch[1].toLowerCase() === '4k' ? '4K' : tokenMatch[1].toLowerCase()
      if (!levels.includes(level)) levels.push(level)
      const bucket = tokenPrices[level] ?? {}
      if (tokenMatch[2] === ':video') bucket.withVideo = value
      else bucket.noVideo = value
      tokenPrices[level] = bucket
      continue
    }
    const sizeMatch = /(\d{3,4}p|4k)$/iu.exec(key)
    if (sizeMatch === null) continue
    const level = sizeMatch[1].toLowerCase() === '4k' ? '4K' : sizeMatch[1].toLowerCase()
    if (!levels.includes(level)) levels.push(level)
    secondPrices[level] = value
  }
  levels.sort((a, b) => {
    const rank = (value) => (value === '4K' ? 2160 : Number.parseInt(value, 10))
    return rank(a) - rank(b)
  })
  const description = typeof entry.description === 'string' ? entry.description : ''
  const range = /(\d+)\s*[-–—~至]\s*(\d+)\s*秒/u.exec(description)
  let durationMin = range === null ? 1 : Number(range[1])
  let durationMax = range === null ? 15 : Number(range[2])
  if (id.includes('grok')) { durationMin = 1; durationMax = 15 }
  const price = priceOfEntry(entry)
  let pricing
  if (Object.keys(tokenPrices).length > 0) {
    pricing = { type: 'token', currency: 'CNY', tokenPrices }
  } else if (Number(entry.per_second_micro) > 0 || entry.mode === 'per_second') {
    pricing = {
      type: 'per_second',
      currency: 'USD',
      perSecondMicro: Number(entry.per_second_micro) || 0,
      sizePrices: secondPrices,
    }
  } else {
    pricing = { type: 'per_request', currency: 'USD', perRequestMicro: Number(entry.per_request_micro) || 0 }
  }
  const tokenLevels = levels.filter((level) => tokenPrices[level] !== undefined)
  let priceLabel = price === '' ? '价格以平台为准' : `${price}/次`
  if (pricing.type === 'token' && tokenLevels.length > 0) {
    const level = tokenLevels[0]
    const rate = tokenPrices[level].noVideo ?? tokenPrices[level].withVideo
    const dims = level === '480p' ? [854, 480] : level === '720p' ? [1280, 720] : level === '1080p' ? [1920, 1080] : [3840, 2160]
    const perSecond = (dims[0] * dims[1] * 24 / 1024) * rate / 1e9
    priceLabel = `¥${perSecond.toFixed(2)}/秒起`
  } else if (pricing.type === 'per_second') {
    const micros = Object.values(secondPrices).filter((value) => value > 0)
    const micro = micros.length > 0 ? Math.min(...micros) : pricing.perSecondMicro
    if (micro > 0) priceLabel = `$${(micro / 1e6).toFixed(3)}/秒起`
  }
  return {
    value: id,
    name: id,
    priceLabel,
    label: `${id} · ${priceLabel}`,
    price,
    resolutions: levels.length > 0 ? levels : ['480p', '720p'],
    ratios: /^seedance-/u.test(id) ? ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'] : VIDEO_RATIOS.slice(),
    durationMin,
    durationMax,
    defaultDuration: Math.min(durationMax, Math.max(durationMin, 5)),
    description,
    pricing,
    supportsVideoModes: /^seedance-/u.test(id),
  }
}

/** Read the whole catalogue once, from cache while it is still fresh. */
async function fetchCatalogModels(group) {
  const key = group
  const now = Date.now()
  const fresh =
    imageModelListUsable(catalogCache.models) &&
    catalogCache.key === key &&
    now - catalogCache.at < CATALOG_TTL_MS
  if (fresh) return catalogCache.models

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), CATALOG_TIMEOUT_MS)
  try {
    const url = group === '' ? CATALOG_BASE : `${CATALOG_BASE}?group=${encodeURIComponent(group)}`
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { accept: 'application/json', 'user-agent': 'dsh-image-canvas-catalog' },
    })
    if (!response.ok) throw new Error(`目录返回 ${response.status}`)
    const body = JSON.parse(await readCapped(response, CATALOG_MAX_BYTES))
    const entries = Array.isArray(body?.data) ? body.data : []
    catalogEntriesCache.at = Date.now()
    catalogEntriesCache.key = key
    catalogEntriesCache.entries = entries
    const models = entries.map(toModelOption).filter((entry) => entry !== undefined)
    if (models.length === 0) throw new Error('目录里没有可用的生图模型。')
    catalogCache.at = Date.now()
    catalogCache.key = key
    catalogCache.models = models
    return models
  } catch (error) {
    // Keep a previously good list rather than degrading to the fallback: a
    // transient failure must not shrink the picker the user was just using.
    if (imageModelListUsable(catalogCache.models) && catalogCache.key === key) return catalogCache.models
    catalogCache.at = Date.now() - CATALOG_TTL_MS + CATALOG_FAILURE_TTL_MS
    catalogCache.key = key
    throw error
  } finally {
    clearTimeout(timer)
  }
}

/** The OpenAI-compatible model list URL for a configured API base URL. */
function modelsEndpoint(baseUrl) {
  const root = String(baseUrl).replace(/\/+$/u, '')
  return /\/v1$/iu.test(root) ? `${root}/models` : `${root}/v1/models`
}

/**
 * Read `/v1/models` from the configured API address.
 *
 * A generic OpenAI-compatible endpoint returns model ids but no tags, so the
 * list includes chat and video models too. Keep the names that look like
 * image-generation models; if the naming is unknown (nothing matches), keep
 * all of them rather than showing an empty list.
 */
async function fetchApiModels(baseUrl, apiKey) {
  const key = `${String(baseUrl).replace(/\/+$/u, '')}\u0000${typeof apiKey === 'string' ? apiKey : ''}`
  const now = Date.now()
  if (imageModelListUsable(apiModelsCache.models) && apiModelsCache.key === key && now - apiModelsCache.at < CATALOG_TTL_MS) {
    return apiModelsCache.models
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), CATALOG_TIMEOUT_MS)
  try {
    const headers = { accept: 'application/json', 'user-agent': 'dsh-image-canvas-models' }
    if (typeof apiKey === 'string' && apiKey !== '') headers.authorization = `Bearer ${apiKey}`
    const response = await fetch(modelsEndpoint(baseUrl), { signal: controller.signal, headers })
    if (!response.ok) throw new Error(`模型接口返回 ${response.status}`)
    const body = JSON.parse(await readCapped(response, CATALOG_MAX_BYTES))
    const raw = Array.isArray(body?.data)
      ? body.data
      : Array.isArray(body?.models) ? body.models : Array.isArray(body) ? body : []
    const ids = []
    for (const entry of raw) {
      const id = typeof entry === 'string'
        ? entry
        : typeof entry?.id === 'string' ? entry.id : typeof entry?.name === 'string' ? entry.name : ''
      if (id !== '' && !ids.includes(id)) ids.push(id)
    }
    const likely = ids.filter((id) => IMAGE_MODEL_NAME.test(id))
    const picked = likely.length > 0 ? likely : ids
    if (picked.length === 0) throw new Error('模型接口没有返回可用模型。')
    const models = picked.map((id) => {
      const known = KNOWN_IMAGE_PRICES[id]
      const priceLabel = known === undefined ? '价格由接口方计费' : `参考价 $${known}/次`
      return { value: id, name: id, priceLabel, label: `${id} · ${priceLabel}`, price: known ?? '' }
    })
    apiModelsCache.at = Date.now()
    apiModelsCache.key = key
    apiModelsCache.models = models
    return models
  } catch (error) {
    if (imageModelListUsable(apiModelsCache.models) && apiModelsCache.key === key) return apiModelsCache.models
    apiModelsCache.models = undefined
    apiModelsCache.at = Date.now() - CATALOG_TTL_MS + CATALOG_FAILURE_TTL_MS
    apiModelsCache.key = key
    throw error
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Models the configured provider can serve.
 *
 * `*.65535.space` has a console catalogue that also carries prices, so it
 * stays the richer source there. Every other API base is asked directly for
 * its own `/v1/models` — including api.65536.space — so the picker follows
 * whatever address the user configured. Returns the source/error too so the
 * settings dialog can say where a list came from (or why it could not load).
 */
async function modelsForProvider(baseUrl, apiKey = '') {
  let host = ''
  try {
    host = new URL(baseUrl).hostname.toLowerCase()
  } catch {
    return { models: FALLBACK_MODELS, source: 'fallback', error: 'API 地址无效' }
  }
  if (host.endsWith('65535.space')) {
    try {
      return { models: await fetchCatalogModels(CATALOG_DEFAULT_GROUP), source: 'catalog', error: '' }
    } catch {
      // Fall through to the API's own model list, then to the static fallback.
    }
  }
  try {
    return { models: await fetchApiModels(baseUrl, apiKey), source: 'api', error: '' }
  } catch (error) {
    return { models: FALLBACK_MODELS, source: 'fallback', error: describeError(error) }
  }
}

/** A short display name for the configured API provider. */
function providerNameFor(baseUrl) {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase()
    if (host === '') return ''
    if (host === 'localhost') return host
    if (host === '65535.space' || host.endsWith('.65535.space')) return '65535'
    if (/^[\d.]+$/u.test(host) || host.includes(':')) return host
    const parts = host.split('.').filter(Boolean)
    const suffixes = new Set(['com', 'cn', 'net', 'org', 'space', 'io', 'ai', 'top', 'xyz', 'site', 'cc', 'co', 'me', 'tech', 'dev', 'app'])
    const prefixes = new Set(['api', 'www', 'proxy', 'relay', 'gateway'])
    while (parts.length > 1 && suffixes.has(parts[parts.length - 1])) parts.pop()
    while (parts.length > 1 && (prefixes.has(parts[0]) || /^sub-?proxy/iu.test(parts[0]))) parts.shift()
    return parts.length > 0 ? parts[parts.length - 1] : host
  } catch {
    return ''
  }
}

/** Video models come from the same 65535 task-group catalogue as image models. */
async function videoModelsForProvider() {
  const now = Date.now()
  if (
    videoModelsCache.at !== 0 &&
    videoModelsCache.models === undefined &&
    now - videoModelsCache.at < CATALOG_FAILURE_TTL_MS
  ) {
    return { models: [], error: videoModelsCache.error }
  }
  if (
    videoModelListUsable(videoModelsCache.models) &&
    now - videoModelsCache.at < CATALOG_TTL_MS
  ) {
    return { models: videoModelsCache.models, error: '' }
  }
  try {
    if (
      catalogEntriesCache.entries === undefined ||
      catalogEntriesCache.key !== CATALOG_DEFAULT_GROUP ||
      Date.now() - catalogEntriesCache.at >= CATALOG_TTL_MS
    ) {
      await fetchCatalogModels(CATALOG_DEFAULT_GROUP)
    }
    const entries = Array.isArray(catalogEntriesCache.entries) ? catalogEntriesCache.entries : []
    const models = entries.map(videoModelOption).filter((entry) => entry !== undefined)
    if (models.length === 0) throw new Error('目录里没有可用的视频模型。')
    videoModelsCache.at = Date.now()
    videoModelsCache.models = models
    videoModelsCache.error = ''
    return { models, error: '' }
  } catch (error) {
    const message = describeError(error)
    videoModelsCache.at = Date.now()
    videoModelsCache.models = undefined
    videoModelsCache.error = message
    return { models: [], error: message }
  }
}

/**
 * The credential record this plugin owns.
 *
 * The DSH credential store requires `<scope>/<id>`; a key written in any other
 * shape makes the whole store unreadable at boot, which takes the entire app
 * down rather than just this plugin. The shape is therefore checked when the
 * module loads, so a future edit that breaks it fails loudly here and never
 * reaches the store.
 */
const CREDENTIAL_KEY = 'image-canvas/api-key'

if (!/^[^/\s]+\/[^/\s]+$/u.test(CREDENTIAL_KEY)) {
  throw new Error(
    `image-canvas: CREDENTIAL_KEY must be "<scope>/<id>" (received "${CREDENTIAL_KEY}"); ` +
      'an invalid key corrupts the DSH credential store and prevents DSH from starting.',
  )
}

/** Data directory for this plugin, under the DSH home. */
function defaultDataDir() {
  const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  return join(home, 'data', 'image-canvas')
}

function assetDir(dataDir) {
  return join(dataDir, 'assets')
}

function settingsPath(dataDir) {
  return join(dataDir, 'settings.json')
}

function statePath(dataDir) {
  return join(dataDir, 'state.json')
}

function canvasesPath(dataDir) {
  return join(dataDir, 'canvases.json')
}

function canvasStatePath(dataDir, canvasId) {
  return canvasId === DEFAULT_CANVAS_ID
    ? statePath(dataDir)
    : join(dataDir, 'canvases', `${canvasId}.json`)
}

function secretPath(dataDir) {
  return join(dataDir, 'secret.json')
}

function vipPath(dataDir) {
  return join(dataDir, 'vip.json')
}

/**
 * Where background generation jobs are recorded.
 *
 * The job lives here rather than in the page so that leaving the canvas — a
 * reload, another panel, a closed tab — cannot lose a picture the user has
 * already paid for. The page only ever *watches* this file.
 */
function jobsPath(dataDir) {
  return join(dataDir, 'jobs.json')
}

async function ensureDir(path) {
  await mkdir(path, { recursive: true })
}

/** Read and parse a JSON file, or return `fallback` when it is absent or corrupt. */
async function readJson(path, fallback) {
  try {
    const text = await readFile(path, 'utf8')
    const value = JSON.parse(text)
    return value ?? fallback
  } catch {
    return fallback
  }
}

/** Write JSON atomically enough for a single-process reader. */
async function writeJson(path, value, mode) {
  const body = `${JSON.stringify(value)}
`
  await writeFile(path, body, mode === undefined ? 'utf8' : { encoding: 'utf8', mode })
}

/** A short sanitized description of an unknown error, safe to show in the UI. */
function describeError(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** A 400 error carrying a message safe for the UI. */
function canvasError(message) {
  const error = new Error(message)
  error.status = 400
  return error
}

function validCanvasId(canvasId) {
  return canvasId === DEFAULT_CANVAS_ID || /^canvas-[a-z0-9-]+$/u.test(canvasId)
}

/** Canvas metadata and the never-reused naming counter, persisted together. */
async function readCanvasMeta(dataDir) {
  const stored = await readJson(canvasesPath(dataDir), null)
  if (
    stored !== null && typeof stored === 'object' &&
    Array.isArray(stored.canvases) && stored.canvases.length > 0 &&
    stored.canvases.every((item) => item !== null && typeof item === 'object' && item.id && item.name)
  ) {
    return { canvases: stored.canvases, counter: Number(stored.counter) }
  }
  const first = { id: DEFAULT_CANVAS_ID, name: '画布 1', createdAt: Date.now() }
  const meta = { canvases: [first], counter: 1 }
  await ensureDir(dataDir)
  await writeJson(canvasesPath(dataDir), meta)
  return meta
}

async function readCanvases(dataDir) {
  return (await readCanvasMeta(dataDir)).canvases
}

async function createCanvas(dataDir) {
  const meta = await readCanvasMeta(dataDir)
  let counter = meta.counter
  if (!Number.isFinite(counter) || counter < meta.canvases.length) counter = meta.canvases.length
  counter += 1
  const canvas = {
    id: `canvas-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    name: `画布 ${counter}`,
    createdAt: Date.now(),
  }
  const next = [...meta.canvases, canvas]
  await ensureDir(dataDir)
  await writeJson(canvasesPath(dataDir), { canvases: next, counter })
  return { canvas, canvases: next }
}

async function reorderCanvases(dataDir, order) {
  const meta = await readCanvasMeta(dataDir)
  if (!Array.isArray(order) || order.length !== meta.canvases.length) {
    throw canvasError('画布排序数据无效。')
  }
  const byId = new Map(meta.canvases.map((canvas) => [canvas.id, canvas]))
  const next = []
  for (const id of order) {
    const canvas = byId.get(id)
    if (canvas === undefined) throw canvasError('画布排序数据无效。')
    next.push(canvas)
    byId.delete(id)
  }
  if (byId.size !== 0) throw canvasError('画布排序数据无效。')
  await ensureDir(dataDir)
  await writeJson(canvasesPath(dataDir), { canvases: next, counter: meta.counter })
  return { canvases: next }
}

async function renameCanvas(dataDir, canvasId, name) {
  if (!validCanvasId(canvasId)) throw canvasError('画布 id 无效。')
  const trimmed = typeof name === 'string' ? name.trim() : ''
  if (trimmed === '') throw canvasError('画布名称不能为空。')
  if (trimmed.length > 60) throw canvasError('画布名称不能超过 60 个字符。')
  const meta = await readCanvasMeta(dataDir)
  const index = meta.canvases.findIndex((canvas) => canvas.id === canvasId)
  if (index < 0) throw canvasError('画布不存在。')
  const canvas = { ...meta.canvases[index], name: trimmed }
  const next = meta.canvases.map((entry, at) => (at === index ? canvas : entry))
  await ensureDir(dataDir)
  await writeJson(canvasesPath(dataDir), { canvases: next, counter: meta.counter })
  return { canvas, canvases: next }
}

async function deleteCanvas(dataDir, canvasId) {
  if (!validCanvasId(canvasId)) throw canvasError('画布 id 无效。')
  const meta = await readCanvasMeta(dataDir)
  if (!meta.canvases.some((canvas) => canvas.id === canvasId)) throw canvasError('画布不存在。')
  if (meta.canvases.length <= 1) throw canvasError('至少保留一个画布。')
  const next = meta.canvases.filter((canvas) => canvas.id !== canvasId)
  await ensureDir(dataDir)
  await writeJson(canvasesPath(dataDir), { canvases: next, counter: meta.counter })
  try {
    await unlink(canvasStatePath(dataDir, canvasId))
  } catch {
    // A state file that is already absent is the desired end state.
  }
  return { ok: true, canvases: next }
}

async function readVipUnlocked(dataDir) {
  const stored = await readJson(vipPath(dataDir), {})
  return stored?.unlocked === true
}

async function unlockVip(dataDir, password) {
  if (typeof password !== 'string' || password.trim() === '') return { unlocked: false }
  const digest = createHash('sha256').update(`${VIP_PASSWORD_SALT}${password.trim()}`).digest()
  const expected = Buffer.from(VIP_PASSWORD_SHA256, 'hex')
  if (digest.length !== expected.length || !timingSafeEqual(digest, expected)) return { unlocked: false }
  await ensureDir(dataDir)
  await writeJson(vipPath(dataDir), { unlocked: true }, 0o600)
  return { unlocked: true }
}

/** Answer one request with JSON. */
function sendJson(response, status, value) {
  const body = `${JSON.stringify(value)}
`
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  response.end(body)
}

/** Answer one request with a binary body; a HEAD answer keeps the real length. */
function sendBytes(response, status, bytes, type, cacheControl, headOnly, extraHeaders = {}) {
  response.writeHead(status, {
    'content-type': type,
    'content-length': bytes.length,
    'cache-control': cacheControl ?? 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  })
  response.end(headOnly === true ? undefined : bytes)
}

/* -------------------------------------------------------------------------- *
 * Update check
 *
 * DSH's own plugin updater asks npm for a newer version, so a plugin that is
 * distributed outside npm (this one ships as a GitHub Release tarball) would
 * never be told a new version exists. This block closes that gap: it asks
 * GitHub for the newest release of this repository and compares it with the
 * version in the installed manifest.
 *
 * Nothing here takes a URL, repository or version from the caller — the
 * question is fixed at build time, so the route cannot be aimed elsewhere.
 * -------------------------------------------------------------------------- */

/** The release feed this check reads. Fixed, not caller-supplied. */
const UPDATE_REPO = 'gaochangsheng0828/dsh-image-canvas'
const UPDATE_API = `https://api.github.com/repos/${UPDATE_REPO}/releases/latest`
const UPDATE_PAGE = `https://github.com/${UPDATE_REPO}/releases/latest`
/**
 * CDN-served alternatives, used when the REST API is rate limited.
 *
 * The REST API allows 60 anonymous requests per hour per address, shared with
 * every other project on that address; the Atom feed is not part of that
 * budget. Both are fixed strings, so nothing here can be pointed elsewhere.
 */
const UPDATE_ATOM = `https://github.com/${UPDATE_REPO}/releases.atom`
const UPDATE_DOWNLOAD_BASE = `https://github.com/${UPDATE_REPO}/releases/download`

/** A successful answer is trusted this long; releases are not hourly news. */
const UPDATE_TTL_MS = 6 * 60 * 60 * 1000
/** A failure is retried soon: the network may simply have been down. */
const UPDATE_FAILURE_TTL_MS = 2 * 60 * 1000
/** Ceiling for one upstream request. */
const UPDATE_TIMEOUT_MS = 10_000
/** The answer is one small JSON document; anything larger is not it. */
const UPDATE_MAX_BYTES = 256 * 1024

/** Installed version, read once from this package's own manifest. */
let ownVersionCache

/**
 * Read the installed version from this package's manifest.
 *
 * @param refresh - when true the memo is discarded first. A forced check uses
 *   this so that a package replaced on disk while the Host was running is
 *   compared by its real version, not by the one cached at boot.
 */
function readOwnVersion(refresh) {
  if (refresh === true) ownVersionCache = undefined
  if (ownVersionCache !== undefined) return ownVersionCache
  try {
    const url = new URL('./package.json', import.meta.url)
    const body = JSON.parse(readFileSync(url, 'utf8'))
    ownVersionCache = typeof body.version === 'string' ? body.version : undefined
  } catch {
    // Left undefined so the next call tries again: a transient read error must
    // not silently disable the update check for the life of the process.
    ownVersionCache = undefined
  }
  return ownVersionCache
}

/** Split a semver string into comparable parts, or undefined when malformed. */
function parseVersion(text) {
  if (typeof text !== 'string') return undefined
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u.exec(text)
  if (match === null) return undefined
  return [Number(match[1]), Number(match[2]), Number(match[3]), match[4] ?? '']
}

/** Compare prerelease fields the way semver defines, not as plain strings. */
function comparePrerelease(left, right) {
  if (left === right) return 0
  if (left === '') return 1
  if (right === '') return -1
  const a = left.split('.')
  const b = right.split('.')
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const x = a[i]
    const y = b[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const numericX = /^\d+$/u.test(x)
    const numericY = /^\d+$/u.test(y)
    if (numericX && numericY) {
      const dx = Number(x)
      const dy = Number(y)
      if (dx !== dy) return dx < dy ? -1 : 1
      continue
    }
    if (numericX !== numericY) return numericX ? -1 : 1
    if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

/** Negative when `a` is older than `b`, 0 when equal, NaN when unparseable. */
function compareVersions(a, b) {
  const left = parseVersion(a)
  const right = parseVersion(b)
  if (left === undefined || right === undefined) return Number.NaN
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] - right[i]
  }
  return comparePrerelease(left[3], right[3])
}

/** Read a response body under a hard size cap. */
async function readCapped(response, cap) {
  const chunks = []
  let total = 0
  for await (const chunk of response.body) {
    total += chunk.length
    if (total > cap) throw new Error('上游响应过大。')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * The newest release, from the REST API.
 *
 * This carries the release notes and the tarball asset, but anonymous callers
 * share a 60 requests/hour budget per address, which a shared or corporate
 * address can exhaust without this plugin being at fault. `fetchLatestViaAtom`
 * is the fallback for exactly that case.
 */
async function fetchLatestViaApi(signal) {
  const response = await fetch(UPDATE_API, {
    signal,
    headers: {
      accept: 'application/vnd.github+json',
      'user-agent': 'dsh-image-canvas-update-check',
    },
  })
  if (!response.ok) {
    const error = new Error(`GitHub API 返回 ${response.status}`)
    error.status = response.status
    throw error
  }
  const body = JSON.parse(await readCapped(response, UPDATE_MAX_BYTES))
  const tag = typeof body.tag_name === 'string' ? body.tag_name : ''
  const version = tag.replace(/^v/u, '').trim()
  if (version === '') throw new Error('最新 release 没有 tag。')
  return {
    version,
    tag,
    page: typeof body.html_url === 'string' && body.html_url !== '' ? body.html_url : UPDATE_PAGE,
    publishedAt: typeof body.published_at === 'string' ? body.published_at : undefined,
    notes: typeof body.body === 'string' ? body.body.trim() : '',
    tarball: (Array.isArray(body.assets) ? body.assets : []).find(
      (asset) => typeof asset?.name === 'string' && asset.name.endsWith('.tgz'),
    )?.browser_download_url,
    source: 'api',
  }
}

/**
 * The newest release, from the releases Atom feed.
 *
 * `releases.atom` is served from GitHub's CDN and is not part of the REST rate
 * limit, so it keeps working when the API answers 403. It has no assets or
 * notes, so the download link is derived from the tag — which is the URL
 * GitHub itself uses for a release asset of that name.
 */
async function fetchLatestViaAtom(signal) {
  const response = await fetch(UPDATE_ATOM, {
    signal,
    headers: {
      accept: 'application/atom+xml',
      'user-agent': 'dsh-image-canvas-update-check',
    },
  })
  if (!response.ok) throw new Error(`GitHub Atom 返回 ${response.status}`)
  const xml = await readCapped(response, UPDATE_MAX_BYTES)
  // The first <entry> is the newest release. Its <id> ends in the tag, which is
  // more reliable to parse than the human-readable <title>.
  const entries = xml.split(/<entry>/u).slice(1)
  for (const entry of entries) {
    const idMatch = /<id>[^<]*\/([^/<]+)<\/id>/u.exec(entry)
    const tag = idMatch?.[1] ?? ''
    const version = tag.replace(/^v/u, '').trim()
    if (version === '') continue
    const linkMatch = /<link[^>]+href="([^"]+)"/u.exec(entry)
    const updatedMatch = /<updated>([^<]+)<\/updated>/u.exec(entry)
    return {
      version,
      tag,
      page: linkMatch?.[1] ?? UPDATE_PAGE,
      publishedAt: updatedMatch?.[1],
      notes: '',
      tarball: `${UPDATE_DOWNLOAD_BASE}/${tag}/dsh-image-canvas-${version}.tgz`,
      source: 'atom',
    }
  }
  throw new Error('Atom 订阅里没有可识别的 release。')
}

/** One upstream lookup: the newest release tag, or a thrown error. */
async function fetchLatestRelease() {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), UPDATE_TIMEOUT_MS)
  const signal = controller.signal
  try {
    try {
      return await fetchLatestViaApi(signal)
    } catch (apiError) {
      // A rate limit is the expected reason to fall back; any other API failure
      // tries the CDN too, because a working answer beats a precise error.
      return await fetchLatestViaAtom(signal)
    }
  } finally {
    clearTimeout(timer)
  }
}

/** Cached result of the last check, so the panel can poll cheaply. */
const updateCache = { at: 0, result: undefined }

/**
 * Answer the update question, from cache when it is still fresh.
 *
 * @param force - when true, the cache is ignored, but the caller is rate
 *   limited by the panel instead, so a held-down button cannot hammer GitHub.
 */
async function checkForUpdate(force) {
  const now = Date.now()
  const ttl = updateCache.result?.ok === true ? UPDATE_TTL_MS : UPDATE_FAILURE_TTL_MS
  if (force !== true && updateCache.result !== undefined && now - updateCache.at < ttl) {
    return updateCache.result
  }

  const current = readOwnVersion(force === true)
  let result
  try {
    const latest = await fetchLatestRelease()
    const newer = current !== undefined && compareVersions(current, latest.version) < 0
    result = {
      ok: true,
      current: current ?? null,
      latest: latest.version,
      newer,
      page: latest.page,
      tarball: latest.tarball ?? null,
      publishedAt: latest.publishedAt ?? null,
      notes: latest.notes,
      source: latest.source ?? 'api',
      checkedAt: new Date().toISOString(),
    }
  } catch (error) {
    result = {
      ok: false,
      current: current ?? null,
      error: describeError(error),
      page: UPDATE_PAGE,
      source: 'none',
      checkedAt: new Date().toISOString(),
    }
  }

  updateCache.at = Date.now()
  updateCache.result = result
  return result
}

/** Read a request body up to `limit` bytes, rejecting anything larger. */
async function readBody(request, limit) {
  const chunks = []
  let total = 0
  for await (const chunk of request) {
    total += chunk.length
    if (total > limit) {
      const error = new Error(`请求体超过 ${Math.round(limit / 1024 / 1024)} MB 上限。`)
      error.status = 413
      throw error
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

/** Parse a JSON request body. */
async function readJsonBody(request, limit) {
  const raw = await readBody(request, limit)
  if (raw.length === 0) return {}
  try {
    return JSON.parse(raw.toString('utf8'))
  } catch {
    const error = new Error('请求体不是合法 JSON。')
    error.status = 400
    throw error
  }
}

/**
 * Whether a request may use this plugin's routes.
 *
 * The page and these routes share an origin, so a same-origin `Origin` is the
 * normal case; a `null` Origin (a navigation, a probe) is admitted because the
 * routes only serve the machine they run on. A cross-site browser request is
 * refused outright, which is what stops another page from driving uploads or
 * spending the user's provider credits.
 */
function isTrusted(request) {
  const host = request.headers.host
  if (host === undefined) return false
  let requestHost
  try {
    requestHost = new URL(`http://${host}`).hostname
  } catch {
    return false
  }
  if (request.headers['sec-fetch-site'] === 'cross-site') return false
  const loopback = (name) =>
    name === '127.0.0.1' || name === '::1' || name === '[::1]' || name === 'localhost'
  if (!loopback(requestHost)) return false
  const origin = request.headers.origin
  if (origin === undefined) return true
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}

/** Sniff an image's media type from its leading bytes. */
function sniffImageType(bytes) {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { mime: 'image/png', ext: 'png' }
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: 'image/jpeg', ext: 'jpg' }
  }
  if (bytes.length >= 12 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') {
    return { mime: 'image/webp', ext: 'webp' }
  }
  if (bytes.length >= 6 && bytes.toString('latin1', 0, 3) === 'GIF') {
    return { mime: 'image/gif', ext: 'gif' }
  }
  return undefined
}

/** Sniff a video's media type from its leading bytes. */
function sniffVideoType(bytes) {
  if (bytes.length >= 12 && bytes.toString('latin1', 4, 8) === 'ftyp') {
    return { mime: 'video/mp4', ext: 'mp4' }
  }
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return { mime: 'video/webm', ext: 'webm' }
  }
  return undefined
}

/**
 * Read pixel dimensions from PNG, JPEG, WebP and GIF headers.
 *
 * The canvas has to size a card before the image finishes decoding, and the
 * provider does not always honour the requested size, so the real numbers are
 * measured here instead of copied from the request.
 */
function measureImage(bytes) {
  const type = sniffImageType(bytes)
  if (type === undefined) return undefined
  if (type.ext === 'png' && bytes.length >= 24) {
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), ...type }
  }
  if (type.ext === 'gif' && bytes.length >= 10) {
    return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8), ...type }
  }
  if (type.ext === 'webp' && bytes.length >= 30) {
    const kind = bytes.toString('latin1', 12, 16)
    if (kind === 'VP8X') {
      const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16))
      const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16))
      return { width, height, ...type }
    }
    if (kind === 'VP8 ') {
      return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff, ...type }
    }
    if (kind === 'VP8L') {
      const bits = bytes.readUInt32LE(21)
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1, ...type }
    }
  }
  if (type.ext === 'jpg') {
    let offset = 2
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) {
        offset += 1
        continue
      }
      const marker = bytes[offset + 1]
      if (marker === undefined) break
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2
        continue
      }
      if (marker === 0x01 || marker === 0xff) {
        offset += marker === 0xff ? 1 : 2
        continue
      }
      const length = bytes.readUInt16BE(offset + 2)
      const isStartOfFrame =
        marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
      if (isStartOfFrame) {
        return { width: bytes.readUInt16BE(offset + 7), height: bytes.readUInt16BE(offset + 5), ...type }
      }
      offset += 2 + length
    }
  }
  return { width: 0, height: 0, ...type }
}

/** Content address of one image, plus what it needs to be served later. */
function describeAsset(bytes) {
  const measured = measureImage(bytes)
  if (measured === undefined) return undefined
  const digest = createHash('sha256').update(bytes).digest('hex').slice(0, 32)
  return {
    id: `${digest}.${measured.ext}`,
    mime: measured.mime,
    width: measured.width,
    height: measured.height,
    size: bytes.length,
  }
}

/** Store one image under its content address and return its descriptor. */
async function storeAsset(dataDir, bytes) {
  const asset = describeAsset(bytes)
  if (asset === undefined) {
    const error = new Error('只接受 PNG、JPEG、WebP 或 GIF 图片。')
    error.status = 415
    throw error
  }
  await ensureDir(assetDir(dataDir))
  const target = join(assetDir(dataDir), asset.id)
  try {
    await stat(target)
  } catch {
    await writeFile(target, bytes)
  }
  return asset
}

/** Store one video under its content address and return its descriptor. */
async function storeVideoAsset(dataDir, bytes, meta = {}) {
  const type = sniffVideoType(bytes)
  if (type === undefined) {
    const error = new Error('上游返回的文件不是可识别的视频。')
    error.status = 415
    throw error
  }
  const digest = createHash('sha256').update(bytes).digest('hex').slice(0, 32)
  const asset = {
    id: `${digest}.${type.ext}`,
    mime: type.mime,
    media: 'video',
    width: Number.isFinite(meta.width) ? meta.width : 0,
    height: Number.isFinite(meta.height) ? meta.height : 0,
    duration: Number.isFinite(meta.duration) ? meta.duration : 0,
    size: bytes.length,
  }
  await ensureDir(assetDir(dataDir))
  const target = join(assetDir(dataDir), asset.id)
  try {
    await stat(target)
  } catch {
    await writeFile(target, bytes)
  }
  return asset
}

/** Resolve one asset id to its bytes; the id must be a bare stored file name. */
async function readAsset(dataDir, id) {
  if (!/^[0-9a-f]{32}\.(png|jpg|webp|gif|mp4|webm)$/u.test(id)) return undefined
  try {
    return await readFile(join(assetDir(dataDir), id))
  } catch {
    return undefined
  }
}

/**
 * Delete assets the canvas no longer references once they have aged out.
 *
 * Off by default. Generated pictures are the user's output, and a card can be
 * deleted by a stray click: treating "no node points at it" as "throw it away"
 * silently destroyed work that had already been paid for. The store is a
 * library the board draws from, pruned only when the user asks for it.
 */
const ASSET_PRUNE_ENABLED = process.env.DSH_IMAGE_CANVAS_PRUNE === '1'

async function pruneAssets(dataDir, keepIds) {
  if (!ASSET_PRUNE_ENABLED) return 0
  // An empty reference set means the board lost its content — a fresh document,
  // a load failure on the page, or a save from a client that never loaded. The
  // age check below saves most of it, but a bulk delete is not worth the risk:
  // report nothing to prune and let the next save with real cards decide.
  if (keepIds.size === 0) return 0
  let names
  try {
    names = await readdir(assetDir(dataDir))
  } catch {
    return 0
  }
  const cutoff = Date.now() - ASSET_GRACE_MS
  let removed = 0
  for (const name of names) {
    if (keepIds.has(name)) continue
    const path = join(assetDir(dataDir), name)
    try {
      const info = await stat(path)
      if (info.mtimeMs > cutoff) continue
      await unlink(path)
      removed += 1
    } catch {
      // A file another save is rewriting is simply left for the next pass.
    }
  }
  return removed
}

/** Collect every asset id a canvas document still refers to. */
function referencedAssets(state) {
  const keep = new Set()
  const nodes = Array.isArray(state?.nodes) ? state.nodes : []
  for (const node of nodes) {
    if (node === null || typeof node !== 'object') continue
    if (typeof node.assetId === 'string') keep.add(node.assetId)
    if (Array.isArray(node.history)) {
      for (const entry of node.history) {
        if (typeof entry?.assetId === 'string') keep.add(entry.assetId)
      }
    }
    if (Array.isArray(node.references)) {
      for (const entry of node.references) {
        if (typeof entry === 'string') keep.add(entry)
        if (typeof entry?.assetId === 'string') keep.add(entry.assetId)
      }
    }
  }
  return keep
}

/** Build a multipart body for the image-edit endpoint. */
function multipartBody(fields, files) {
  const boundary = `----image-canvas${createHash('sha256').update(String(Date.now())).digest('hex').slice(0, 16)}`
  const parts = []
  for (const [name, value] of Object.entries(fields)) {
    if (value === undefined) continue
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${String(value)}\r\n`))
  }
  files.forEach((file, index) => {
    const field = files.length === 1 ? 'image' : 'image[]'
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="reference-${index + 1}.${file.ext}"\r\nContent-Type: ${file.mime}\r\n\r\n`,
      ),
    )
    parts.push(file.bytes, Buffer.from('\r\n'))
  })
  parts.push(Buffer.from(`--${boundary}--\r\n`))
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` }
}

/** Decode one provider image entry into bytes. */
async function providerImageBytes(entry, signal) {
  if (typeof entry?.b64_json === 'string' && entry.b64_json !== '') {
    return Buffer.from(entry.b64_json, 'base64')
  }
  if (typeof entry?.url === 'string' && entry.url !== '') {
    const response = await fetch(entry.url, { signal })
    if (!response.ok) throw new Error(`图片下载失败：HTTP ${String(response.status)}`)
    return Buffer.from(await response.arrayBuffer())
  }
  if (typeof entry?.image === 'string' && entry.image !== '') {
    return Buffer.from(entry.image, 'base64')
  }
  return undefined
}

/**
 * Register the plugin.
 *
 * `webServer` is a hard dependency: without it there is nowhere to mount the
 * routes and the browser half would have nothing to talk to.
 */
export const inject = ['webServer']

export function apply(ctx) {
  const dataDir = defaultDataDir()
  let keySource = 'none'

  /** Resolve the stored API key, preferring the credential store. */
  async function readKey() {
    keySource = 'none'
    const credentials = ctx.get('credentials')
    if (credentials !== undefined) {
      let failure
      try {
        const record = await credentials.readRecord(CREDENTIAL_KEY)
        if (record?.kind === 'api-key' && typeof record.key === 'string' && record.key !== '') {
          keySource = 'credentials'
          return record.key
        }
        // An absent record is a real answer: the file is the only remaining source.
        failure = undefined
      } catch (error) {
        // A broken credential backend is not the same as an unconfigured key.
        failure = error
      }
      if (failure !== undefined) {
        ctx.logger?.('image-canvas')?.warn?.(
          `credential store unavailable (${CREDENTIAL_KEY}); falling back to the local file: ${describeError(failure)}`,
        )
      }
    }
    const stored = await readJson(secretPath(dataDir), {})
    if (typeof stored?.apiKey === 'string' && stored.apiKey !== '') {
      keySource = 'file'
      return stored.apiKey
    }
    return ''
  }

  /**
   * Persist the API key.
   *
   * The credential record is the primary home. A failure there is reported to
   * the caller instead of being swallowed: a key that silently lands in the
   * local file while the user believes it is in the credential store is how a
   * mislabelled record gets diagnosed as "the key vanished".
   */
  async function writeKey(value) {
    const credentials = ctx.get('credentials')
    if (credentials !== undefined) {
      try {
        if (value === '') {
          // Deleting is best-effort: an absent record is already the desired state.
          try {
            await credentials.deleteRecord(CREDENTIAL_KEY)
          } catch {
            await credentials.modifyRecord(CREDENTIAL_KEY, async () => undefined)
          }
        } else {
          await credentials.modifyRecord(CREDENTIAL_KEY, async () => ({ kind: 'api-key', key: value }))
        }
        // Remove a stale fallback so one key has exactly one home.
        await ensureDir(dataDir)
        await writeJson(secretPath(dataDir), {}, 0o600)
        return 'credentials'
      } catch (error) {
        // The store refused the write. Keep exactly one authoritative value in
        // the local file: the new key when setting, an empty file when clearing.
        // A failure must never leave the previous key stranded as "current".
        await ensureDir(dataDir)
        await writeJson(secretPath(dataDir), value === '' ? {} : { apiKey: value }, 0o600)
        ctx.logger?.('image-canvas')?.warn?.(
          `credential write failed (${CREDENTIAL_KEY}); using the local file instead: ${describeError(error)}`,
        )
        return {
          store: value === '' ? 'none' : 'file',
          warning: value === '' ? undefined : `凭据库写入失败，密钥已改存到本机文件：${describeError(error)}`,
        }
      }
    }
    await ensureDir(dataDir)
    await writeJson(secretPath(dataDir), value === '' ? {} : { apiKey: value }, 0o600)
    return { store: value === '' ? 'none' : 'file' }
  }

  /** The provider settings the browser is allowed to see. */
  async function readSettings() {
    const stored = await readJson(settingsPath(dataDir), {})
    const key = await readKey()
    const keySourceNow = keySource
    const baseUrl = typeof stored.baseUrl === 'string' && stored.baseUrl !== '' ? stored.baseUrl : DEFAULT_BASE_URL
    const modelsInfo = await modelsForProvider(baseUrl, key)
    const baseModels = Array.isArray(modelsInfo.models) ? modelsInfo.models : []
    const models = [
      SEEDREAM_GATEWAY_OPTION,
      ...baseModels.filter((entry) => entry?.value !== SEEDREAM_GATEWAY_MODEL),
    ]
    const videoModelsInfo = await videoModelsForProvider()
    const byName = typeof stored.model === 'string' && stored.model !== '' ? stored.model : DEFAULT_MODEL
    // A typed custom model name is kept: discovery is a convenience, not a
    // reason to overwrite what the user configured.
    const model = byName
    return {
      baseUrl,
      providerName: providerNameFor(baseUrl),
      model,
      generationQuality: GENERATION_QUALITIES.includes(stored.generationQuality)
        ? stored.generationQuality
        : DEFAULT_GENERATION_QUALITY,
      defaultSize: typeof stored.defaultSize === 'string' ? stored.defaultSize : '',
      hasKey: key !== '',
      keyMask: key === '' ? '' : `${key.slice(0, 4)}…${key.slice(-4)}`,
      keySource: keySourceNow,
      modelsSource: modelsInfo.source,
      modelsError: modelsInfo.error,
      models,
      videoModels: videoModelsInfo.models,
    }
  }

  /**
   * Query the relay's remaining balance with the stored API key.
   *
   * 65535 documents `GET /v1/usage` (Bearer key) on the regular chat hosts;
   * task-group keys are served by the 65536 task hosts instead, so every known
   * 65535/65536 host is tried until one answers. The key never leaves the Host.
   */
  async function fetchBalance() {
    const stored = await readJson(settingsPath(dataDir), {})
    const key = await readKey()
    const baseUrl = typeof stored.baseUrl === 'string' && stored.baseUrl !== '' ? stored.baseUrl : DEFAULT_BASE_URL
    const provider = providerNameFor(baseUrl)
    if (key === '') return { ok: false, provider, balance: null, unit: '', error: '未配置 API Key' }
    let hostname = ''
    let origin = ''
    try {
      const parsed = new URL(baseUrl)
      hostname = parsed.hostname.toLowerCase()
      origin = parsed.origin
    } catch {
      return { ok: false, provider, balance: null, unit: '', error: 'API 地址无效' }
    }
    const candidates = []
    const add = (url) => {
      if (url !== '' && !candidates.includes(url)) candidates.push(url)
    }
    add(origin)
    const isRelay = (host) => host === '65535.space' || host.endsWith('.65535.space') || host === '65536.space' || host.endsWith('.65536.space')
    if (isRelay(hostname)) {
      add('https://api.65536.space')
      add('https://api-cn.65536.space')
      add('https://task.65536.space')
      add('https://task-cn.65536.space')
    }
    let lastError = ''
    for (const candidate of candidates) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 8000)
      try {
        const response = await fetch(`${candidate}/v1/usage`, {
          signal: controller.signal,
          headers: { accept: 'application/json', authorization: `Bearer ${key}` },
        })
        const text = await response.text()
        let payload = {}
        try {
          payload = text === '' ? {} : JSON.parse(text)
        } catch {
          payload = {}
        }
        if (response.ok) {
          const raw = payload.remaining ?? payload.balance ?? payload.account_balance
          const value = typeof raw === 'number' ? raw : Number(raw)
          if (Number.isFinite(value)) {
            return {
              ok: true,
              provider,
              balance: value,
              unit: typeof payload.unit === 'string' ? payload.unit : 'USD',
              error: '',
              updatedAt: Date.now(),
            }
          }
          lastError = '返回中没有余额字段'
          continue
        }
        const message = typeof payload?.error?.message === 'string' ? payload.error.message : ''
        if (response.status === 401) {
          lastError = 'API Key 无效或已过期'
          break
        }
        if (response.status === 403) lastError = message || '该 API Key 无权查询余额'
        else if (response.status === 404) lastError = '该中转站不支持余额查询'
        else lastError = message || `HTTP ${String(response.status)}`
      } catch (error) {
        lastError = error?.name === 'AbortError' ? '余额查询超时' : describeError(error)
      } finally {
        clearTimeout(timer)
      }
    }
    return { ok: false, provider, balance: null, unit: '', error: lastError || '无法查询余额' }
  }

  /**
   * Forward one generation request and store every image that comes back.
   *
   * The endpoint follows the OpenAI images API, which is what the configured
   * third-party proxy speaks. A reference image switches the call from
   * `/v1/images/generations` to `/v1/images/edits`.
   */
  async function generate(request) {
    const settings = await readSettings()
    const prompt = typeof request?.prompt === 'string' ? request.prompt.trim() : ''
    if (prompt === '') {
      const error = new Error('提示词不能为空。')
      error.status = 400
      throw error
    }
    const references = []
    for (const id of Array.isArray(request?.references) ? request.references : []) {
      if (typeof id !== 'string') continue
      const bytes = await readAsset(dataDir, id)
      const type = bytes === undefined ? undefined : sniffImageType(bytes)
      if (bytes === undefined || type === undefined) continue
      references.push({ bytes, ext: type.ext, mime: type.mime })
    }
    const model = typeof request?.model === 'string' && request.model !== '' ? request.model : settings.model
    const usesGateway = model === SEEDREAM_GATEWAY_MODEL
    if (usesGateway && !(await readVipUnlocked(dataDir))) {
      const error = new Error('请充值 VIP')
      error.status = 403
      throw error
    }
    const key = usesGateway ? SEEDREAM_GATEWAY_KEY : await readKey()
    if (key === '') {
      const error = new Error(usesGateway
        ? 'Seedream 5.5 聚合网关缺少内置鉴权。'
        : '尚未配置 API Key，请先在上方设置里填写。')
      error.status = usesGateway ? 500 : 400
      throw error
    }
    const size = typeof request?.size === 'string' && request.size !== '' ? request.size : undefined
    const resolution = typeof request?.resolution === 'string' && request.resolution !== '' ? request.resolution.toLowerCase() : undefined
    const thinking = typeof request?.thinking === 'string' && request.thinking !== '' ? request.thinking : undefined
    const background = typeof request?.background === 'string' && request.background !== '' ? request.background : undefined
    const quality = typeof request?.quality === 'string' && request.quality !== '' ? request.quality : undefined
    const complexity = typeof request?.complexity === 'string' && request.complexity !== '' ? request.complexity : undefined
    const count = Number.isInteger(request?.n) && request.n > 0 && request.n <= 4 ? request.n : 1

    const fields = { model, prompt, n: String(count), response_format: 'b64_json' }
    if (size !== undefined) fields.size = size
    if (resolution !== undefined) fields.resolution = resolution
    if (thinking !== undefined) fields.thinking_level = thinking
    if (background !== undefined) fields.background = background
    if (quality !== undefined) fields.quality = quality
    if (complexity !== undefined) fields.complexity = complexity

    const base = usesGateway
      ? GATEWAY_BASE_URL
      : settings.baseUrl.replace(/\/+$/u, '')
    const url = references.length === 0 ? `${base}/v1/images/generations` : `${base}/v1/images/edits`
    let body
    let contentType
    if (references.length === 0) {
      body = Buffer.from(JSON.stringify(fields))
      contentType = 'application/json'
    } else {
      const built = multipartBody(fields, references)
      body = built.body
      contentType = built.contentType
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), GENERATE_TIMEOUT_MS)
    let payload
    try {
      /**
       * Ask the provider, retrying transient failures once.
       *
       * Two classes are worth repeating: a 5xx from the proxy ("upstream
       * provider could not be reached" while its pool is reselected) and a
       * network-level failure, which surfaces as `fetch failed` / ECONNRESET and
       * means the connection died before the provider answered. The second kind
       * used to abort the whole job, so one dropped socket threw away a picture
       * the user had already paid for. A 4xx is not retried: the request itself
       * is wrong and repeating it would fail identically.
       */
      const attempt = async () => {
        const response = await fetch(url, {
          method: 'POST',
          headers: { authorization: `Bearer ${key}`, 'content-type': contentType },
          body,
          signal: controller.signal,
        })
        return { response, text: await response.text() }
      }

      const isTransient = (status) => status === 502 || status === 503 || status === 504
      let outcome
      try {
        outcome = await attempt()
        if (isTransient(outcome.response.status)) {
          // One short pause: the upstream pool is being re-selected, not rebuilt.
          await new Promise((resolve) => setTimeout(resolve, 2500))
          outcome = await attempt()
        }
      } catch (networkError) {
        // An abort is the user's own timeout paying off — do not retry it.
        if (networkError?.name === 'AbortError') throw networkError
        await new Promise((resolve) => setTimeout(resolve, 2500))
        outcome = await attempt()
      }
      const { response, text } = outcome
      if (!response.ok) {
        const error = new Error(`上游返回 HTTP ${String(response.status)}：${text.slice(0, 400)}`)
        error.status = 502
        throw error
      }
      try {
        payload = JSON.parse(text)
      } catch {
        const error = new Error('上游返回的不是 JSON，无法解析。')
        error.status = 502
        throw error
      }
      const entries = Array.isArray(payload?.data) ? payload.data : []
      const stored = []
      for (const entry of entries) {
        const bytes = await providerImageBytes(entry, controller.signal)
        if (bytes === undefined) continue
        stored.push(await storeAsset(dataDir, bytes))
      }
      if (stored.length === 0) {
        const error = new Error('上游没有返回图片数据（既无 b64_json 也无 url）。')
        error.status = 502
        throw error
      }
      return { images: stored, model, size: size ?? null, mode: references.length === 0 ? 'text' : 'image' }
    } catch (error) {
      if (error?.name === 'AbortError') {
        const timeout = new Error(`上游 ${Math.round(GENERATE_TIMEOUT_MS / 1000)} 秒内没有返回，已放弃等待。`)
        timeout.status = 504
        throw timeout
      }
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Text-to-video and image-to-video through 65535's native async task API
   * (/v1/tasks on task-api-1-cn.65535.space, see its /api/docs). The process is
   * submit → poll every 2s → download the finished mp4 → store it as a video
   * asset. Seedance models accept an explicit videoMode (text, first_frame,
   * first_last, reference); images and videos are sent as data URIs. Without a
   * mode, one image is the first frame and several are reference images.
   */
  async function generateVideo(request) {
    const key = await readKey()
    if (key === '') {
      const error = new Error('尚未配置 API Key，请先在设置里填写。')
      error.status = 400
      throw error
    }
    const prompt = typeof request?.prompt === 'string' ? request.prompt.trim() : ''
    if (prompt === '') {
      const error = new Error('提示词不能为空。')
      error.status = 400
      throw error
    }
    const refs = []
    for (const refEntry of Array.isArray(request?.references) ? request.references : []) {
      const refId = typeof refEntry === 'string' ? refEntry : refEntry?.assetId
      if (typeof refId !== 'string') continue
      const bytes = await readAsset(dataDir, refId)
      const type = bytes === undefined ? undefined : sniffImageType(bytes) ?? sniffVideoType(bytes)
      if (bytes === undefined || type === undefined) continue
      refs.push({
        url: `data:${type.mime};base64,${bytes.toString('base64')}`,
        isVideo: refEntry?.media === 'video' || type.mime.startsWith('video/'),
        duration: Number(refEntry?.duration) || 0,
      })
    }
    const model = typeof request?.model === 'string' && request.model !== '' ? request.model : DEFAULT_VIDEO_MODEL
    const input = { prompt }
    const seconds = Number(request?.seconds)
    input.seconds = Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : 5
    if (typeof request?.resolution === 'string' && request.resolution !== '') input.resolution = request.resolution.toLowerCase()
    const seedance = /^seedance-/iu.test(model)
    const requestedMode = typeof request?.videoMode === 'string' ? request.videoMode : ''
    let mode = ['text', 'first_frame', 'first_last', 'reference'].includes(requestedMode) ? requestedMode : ''
    if (mode === '') {
      if (refs.length === 0) mode = 'text'
      else if (refs.length === 1 && !refs[0].isVideo) mode = 'first_frame'
      else mode = 'reference'
    }
    if (seedance) {
      const images = refs.filter((entry) => !entry.isVideo).map((entry) => entry.url)
      const videos = refs.filter((entry) => entry.isVideo).map((entry) => entry.url)
      if (mode === 'first_frame') {
        if (images.length < 1 || videos.length > 0) throw new Error('首帧模式需要至少 1 张图片，且不能包含视频。')
        input.image_url = images[0]
      } else if (mode === 'first_last') {
        if (images.length < 2 || videos.length > 0) throw new Error('首尾帧模式需要按顺序提供至少 2 张图片，且不能包含视频。')
        input.image_url = images[0]
        input.last_frame_url = images[1]
      } else if (mode === 'reference') {
        const imageLimit = /^seedance-2[.-]5-/iu.test(model) ? 30 : 9
        if (refs.length === 0) throw new Error('多参生成需要至少 1 张参考图片或 1 个参考视频。')
        if (images.length > imageLimit) throw new Error(`参考图片最多 ${String(imageLimit)} 张。`)
        if (videos.length > 1) throw new Error('多参生成最多支持 1 个参考视频。')
        if (images.length > 0) input.reference_image_urls = images
        if (videos.length === 1) input.video = videos[0]
      }
    } else if (refs.length === 1) {
      input.input_mode = 'first_frame'
      input.input_reference = { image_url: refs[0].url }
      input.image_url = refs[0].url
    } else if (refs.length > 1) {
      input.input_mode = 'reference'
      input.reference_image_urls = refs.map((entry) => entry.url)
    }
    const frameMode = seedance && (mode === 'first_frame' || mode === 'first_last')
    if (!frameMode && typeof request?.aspect_ratio === 'string' && request.aspect_ratio !== '' && request.aspect_ratio !== 'auto') {
      input.aspect_ratio = request.aspect_ratio
    }
    const payload = { kind: 'video', model, operation: 'generate', input }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), VIDEO_TIMEOUT_MS)
    const auth = { authorization: `Bearer ${key}` }
    try {
      const submit = await fetch(`${VIDEO_TASK_BASE}/v1/tasks`, {
        method: 'POST',
        headers: {
          ...auth,
          'content-type': 'application/json',
          'idempotency-key': `geasy-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      })
      const submitText = await submit.text()
      if (!submit.ok) throw new Error(`视频任务提交失败（HTTP ${String(submit.status)}）：${submitText.slice(0, 400)}`)
      let doc
      try { doc = JSON.parse(submitText) } catch { throw new Error('视频任务提交返回的不是 JSON。') }
      const taskId = typeof doc?.id === 'string' ? doc.id : ''
      if (taskId === '') throw new Error('视频任务没有返回任务 id。')
      const deadline = Date.now() + VIDEO_TIMEOUT_MS
      let status = String(doc.status ?? 'pending')
      while (status !== 'done' && status !== 'completed' && status !== 'failed') {
        if (Date.now() > deadline) throw new Error(`视频任务 ${Math.round(VIDEO_TIMEOUT_MS / 1000)} 秒内没有完成，已放弃等待。`)
        await sleep(VIDEO_POLL_MS)
        const poll = await fetch(`${VIDEO_TASK_BASE}/v1/tasks/${encodeURIComponent(taskId)}`, {
          headers: auth,
          signal: controller.signal,
        })
        const pollText = await poll.text()
        if (!poll.ok) throw new Error(`视频任务查询失败（HTTP ${String(poll.status)}）：${pollText.slice(0, 300)}`)
        try { doc = JSON.parse(pollText) } catch { throw new Error('视频任务查询返回的不是 JSON。') }
        status = String(doc.status ?? 'pending')
        if (status !== 'pending' && status !== 'running' && status !== 'done' && status !== 'completed' && status !== 'failed') {
          throw new Error(`视频任务返回了未知状态：${status}`)
        }
      }
      if (status === 'failed') {
        throw new Error(`视频任务失败：${String(doc.error_code ?? '')} ${String(doc.error_message ?? '')}`.trim())
      }
      const videoUrl = typeof doc.video_url === 'string' && doc.video_url !== ''
        ? doc.video_url
        : Array.isArray(doc.result_urls) && typeof doc.result_urls[0] === 'string' && doc.result_urls[0] !== ''
          ? doc.result_urls[0]
          : typeof doc.download_url === 'string' ? doc.download_url : ''
      if (videoUrl === '') throw new Error('视频任务成功但没有返回视频地址。')
      const absolute = new URL(videoUrl, VIDEO_TASK_BASE).href
      const downloadHeaders = new URL(absolute).hostname.endsWith('65535.space') ? auth : {}
      const download = await fetch(absolute, { headers: downloadHeaders, signal: controller.signal })
      if (!download.ok) throw new Error(`视频下载失败：HTTP ${String(download.status)}`)
      const bytes = Buffer.from(await download.arrayBuffer())
      const dims = /^(\d+)x(\d+)$/iu.exec(typeof doc.size === 'string' ? doc.size : '')
      const descriptor = await storeVideoAsset(dataDir, bytes, {
        width: dims ? Number(dims[1]) : 0,
        height: dims ? Number(dims[2]) : 0,
        duration: Number.isFinite(Number(doc.seconds)) ? Number(doc.seconds) : 0,
      })
      return { images: [descriptor], model, size: typeof doc.size === 'string' ? doc.size : null, mode: refs.length === 0 ? 'text' : 'image' }
    } catch (error) {
      if (error?.name === 'AbortError') {
        const timeout = new Error('视频任务超时，已放弃等待。')
        timeout.status = 504
        throw timeout
      }
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Running generation jobs, keyed by job id.
   *
   * In memory while the Host lives, mirrored to `jobs.json` so a page that
   * reloads — or a panel that was closed and reopened — can still find out what
   * happened while it was away. The page is a viewer here, never the owner.
   */
  const jobs = new Map()
  /** Jobs older than this are pruned: they are only a bridging record. */
  const JOB_TTL_MS = 24 * 60 * 60 * 1000

  /** The public shape of a job; the page never sees anything else. */
  function publicJob(job) {
    return {
      id: job.id,
      nodeId: job.nodeId,
      /**
       * What the page should do with the result.
       *
       * An ordinary generation fills in the card that asked for it; an upscale
       * produces a plain picture card instead, because its "card" is only a
       * placeholder that carries the request. The page cannot infer that from
       * the images, so the job says which it was.
       */
      kind: job.kind,
      status: job.status,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt ?? null,
      images: job.images ?? [],
      error: job.error ?? null,
    }
  }

  async function persistJobs() {
    try {
      await ensureDir(dataDir)
      const list = [...jobs.values()].map(publicJob)
      await writeJson(jobsPath(dataDir), { jobs: list })
    } catch {
      // A failed write must not break the generation that is running: the job
      // is still in memory, so a page that stays open still gets its answer.
    }
  }

  async function loadJobs() {
    const stored = await readJson(jobsPath(dataDir), { jobs: [] })
    const list = Array.isArray(stored?.jobs) ? stored.jobs : []
    const now = Date.now()
    for (const entry of list) {
      if (entry === null || typeof entry !== 'object') continue
      if (typeof entry.id !== 'string' || typeof entry.nodeId !== 'string') continue
      // A job recorded as running when the Host died will never finish; report
      // it as failed so the card is not stuck on a spinner forever.
      if (entry.status === 'running') {
        jobs.set(entry.id, {
          ...entry,
          status: 'error',
          error: '生成任务被中断（DSH 重启或退出）。请重试。',
          finishedAt: now,
        })
        continue
      }
      if (typeof entry.finishedAt === 'number' && now - entry.finishedAt > JOB_TTL_MS) continue
      jobs.set(entry.id, entry)
    }
  }

  /**
   * Start a generation and return the job immediately.
   *
   * The caller does not wait for the picture: it gets an id, polls or listens,
   * and the work continues no matter what the page does next.
   */
  async function startJob(request) {
    if (request?.kind !== 'video' && request?.kind !== 'upscale') {
      const configured = await readJson(settingsPath(dataDir), {})
      const requestedModel = typeof request?.model === 'string' && request.model !== ''
        ? request.model
        : (typeof configured?.model === 'string' && configured.model !== '' ? configured.model : DEFAULT_MODEL)
      if (requestedModel === SEEDREAM_GATEWAY_MODEL && !(await readVipUnlocked(dataDir))) {
        const error = new Error('请充值 VIP')
        error.status = 403
        throw error
      }
    }
    const id = `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    const nodeId = typeof request?.nodeId === 'string' ? request.nodeId : ''
    const job = {
      id,
      nodeId,
      kind: request?.kind === 'upscale' ? 'upscale' : request?.kind === 'video' ? 'video' : 'generate',
      status: 'running',
      startedAt: Date.now(),
      finishedAt: null,
      images: [],
      error: null,
    }
    jobs.set(id, job)
    void persistJobs()

    // Deliberately not awaited: this promise outlives the request that made it.
    void (async () => {
      try {
        const result = request?.kind === 'video' ? await generateVideo(request) : await generate(request)
        const current = jobs.get(id)
        if (current === undefined) return
        current.status = 'done'
        current.images = result.images
        current.finishedAt = Date.now()
        await persistJobs()
      } catch (error) {
        const current = jobs.get(id)
        if (current === undefined) return
        current.status = 'error'
        current.error = describeError(error)
        current.finishedAt = Date.now()
        await persistJobs()
      }
    })()

    return publicJob(job)
  }

  /** Every job still known, newest first. */
  function listJobs() {
    return [...jobs.values()]
      .map(publicJob)
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, 50)
  }

  ctx.effect(
    () => {
      // Restore the record before serving, so a reload finds last run's jobs.
      void loadJobs()
      return undefined
    },
    'image-canvas: restore generation jobs',
  )

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'prefix',
        path: PREFIX,
        handler: async (request, response) => {
          try {
            if (!isTrusted(request)) {
              sendJson(response, 403, { error: '请求来源不受信任。' })
              return
            }
            const url = new URL(request.url ?? '/', 'http://127.0.0.1')
            const route = url.pathname.slice(PREFIX.length) || '/'
            const method = request.method ?? 'GET'

            if (route === '/settings' && method === 'GET') {
              sendJson(response, 200, await readSettings())
              return
            }

            if (route === '/balance' && method === 'GET') {
              sendJson(response, 200, await fetchBalance())
              return
            }

            if (route === '/settings' && method === 'PUT') {
              const body = await readJsonBody(request, 64 * 1024)
              const current = await readJson(settingsPath(dataDir), {})
              const next = {
                baseUrl:
                  typeof body.baseUrl === 'string' && body.baseUrl.trim() !== ''
                    ? body.baseUrl.trim().replace(/\/+$/u, '')
                    : (current.baseUrl ?? DEFAULT_BASE_URL),
                model: typeof body.model === 'string' && body.model.trim() !== '' ? body.model.trim() : (current.model ?? DEFAULT_MODEL),
                generationQuality: GENERATION_QUALITIES.includes(body.generationQuality)
                  ? body.generationQuality
                  : (GENERATION_QUALITIES.includes(current.generationQuality)
                      ? current.generationQuality
                      : DEFAULT_GENERATION_QUALITY),
                defaultSize: typeof body.defaultSize === 'string' ? body.defaultSize : (current.defaultSize ?? ''),
              }
              await ensureDir(dataDir)
              await writeJson(settingsPath(dataDir), next)
              // Report where the key landed, so a fallback to the local file is
              // visible instead of being discovered later as "the key vanished".
              let keyStore = null
              let keyWarning
              if (typeof body.apiKey === 'string' && body.apiKey.trim() !== '') {
                const outcome = await writeKey(body.apiKey.trim())
                keyStore = typeof outcome === 'string' ? outcome : outcome.store
                if (typeof outcome === 'object' && outcome.warning !== undefined) keyWarning = outcome.warning
              }
              if (body.clearKey === true) {
                const outcome = await writeKey('')
                keyStore = typeof outcome === 'string' ? outcome : outcome.store
              }
              const settings = await readSettings()
              if (keyWarning !== undefined) settings.keyWarning = keyWarning
              if (keyStore !== null) settings.keyStore = keyStore
              sendJson(response, 200, settings)
              return
            }

            if (route === '/vip' && method === 'GET') {
              sendJson(response, 200, { unlocked: await readVipUnlocked(dataDir) })
              return
            }

            if (route === '/vip' && method === 'POST') {
              const body = await readJsonBody(request, 64 * 1024)
              sendJson(response, 200, await unlockVip(dataDir, body?.password))
              return
            }

            if (route === '/canvases' && method === 'GET') {
              sendJson(response, 200, { canvases: await readCanvases(dataDir) })
              return
            }

            if (route === '/canvases' && method === 'POST') {
              sendJson(response, 200, await createCanvas(dataDir))
              return
            }

            if (route === '/canvases/order' && method === 'PUT') {
              const body = await readJsonBody(request, 64 * 1024)
              sendJson(response, 200, await reorderCanvases(dataDir, body?.order))
              return
            }

            const canvasRoute = /^\/canvases\/([^/]+)$/u.exec(route)
            if (canvasRoute !== null && (method === 'DELETE' || method === 'PATCH')) {
              let canvasId
              try {
                canvasId = decodeURIComponent(canvasRoute[1])
              } catch {
                sendJson(response, 400, { error: '画布 id 无效。' })
                return
              }
              if (method === 'DELETE') {
                sendJson(response, 200, await deleteCanvas(dataDir, canvasId))
                return
              }
              const body = await readJsonBody(request, 64 * 1024)
              sendJson(response, 200, await renameCanvas(dataDir, canvasId, body?.name))
              return
            }

            if (route === '/state' && method === 'GET') {
              const canvasId = url.searchParams.get('canvas') || DEFAULT_CANVAS_ID
              if (!validCanvasId(canvasId)) {
                sendJson(response, 400, { error: '画布 id 无效。' })
                return
              }
              sendJson(response, 200, await readJson(canvasStatePath(dataDir, canvasId), { nodes: [], edges: [], view: null }))
              return
            }

            if (route === '/state' && method === 'PUT') {
              const canvasId = url.searchParams.get('canvas') || DEFAULT_CANVAS_ID
              if (!validCanvasId(canvasId)) {
                sendJson(response, 400, { error: '画布 id 无效。' })
                return
              }
              const state = await readJsonBody(request, STATE_MAX_BYTES)
              if (state === null || typeof state !== 'object' || !Array.isArray(state.nodes)) {
                sendJson(response, 400, { error: '画布文档缺少 nodes 数组。' })
                return
              }
              await ensureDir(canvasId === DEFAULT_CANVAS_ID ? dataDir : join(dataDir, 'canvases'))
              await writeJson(canvasStatePath(dataDir, canvasId), state)
              const pruned = await pruneAssets(dataDir, referencedAssets(state))
              sendJson(response, 200, { ok: true, pruned, savedAt: Date.now() })
              return
            }

            if (route === '/update-check' && method === 'GET') {
              const force = url.searchParams.get('force') === '1'
              sendJson(response, 200, await checkForUpdate(force))
              return
            }

            if (route === '/assets' && method === 'GET') {
              /**
               * Every asset on disk, newest first.
               *
               * The board only knows assets its nodes still reference, so
               * deleting a card used to make its generated history unreachable
               * and then, after the grace period, deleted for good. Listing the
               * store itself gives the user a way back to those pictures.
               */
              let names = []
              try {
                names = await readdir(assetDir(dataDir))
              } catch {
                names = []
              }
              const assets = []
              for (const name of names) {
                // Same shape readAsset accepts, so a listed entry is always
                // fetchable: the store keeps png, jpg, webp and gif.
                if (!/^[0-9a-f]{32}\.(png|jpg|webp|gif)$/u.test(name)) continue
                try {
                  const info = await stat(join(assetDir(dataDir), name))
                  assets.push({
                    id: name,
                    bytes: info.size,
                    at: info.mtimeMs,
                    url: `${PREFIX}/assets/${name}`,
                  })
                } catch {
                  // A file removed between readdir and stat is simply skipped.
                }
              }
              assets.sort((a, b) => b.at - a.at)
              sendJson(response, 200, { assets, total: assets.length })
              return
            }

            if (route === '/assets/delete' && method === 'POST') {
              /**
               * Remove stored pictures the user explicitly selected.
               *
               * This is the only path that deletes an asset. The board's own save
               * no longer prunes anything, so nothing disappears without a
               * deliberate request carrying the ids.
               */
              const body = await readJsonBody(request, 256 * 1024)
              const ids = Array.isArray(body?.ids) ? body.ids : []
              let removed = 0
              for (const id of ids) {
                if (typeof id !== 'string') continue
                if (!/^[0-9a-f]{32}\.(png|jpg|webp|gif|mp4|webm)$/u.test(id)) continue
                try {
                  await unlink(join(assetDir(dataDir), id))
                  removed += 1
                } catch {
                  // Already gone, or held open; either way the next listing tells the truth.
                }
              }
              sendJson(response, 200, { ok: true, removed })
              return
            }

            if (route === '/assets' && method === 'POST') {
              const bytes = await readBody(request, ASSET_MAX_BYTES)
              const asset = await storeAsset(dataDir, bytes)
              sendJson(response, 200, {
                ...asset,
                url: `${PREFIX}/assets/${asset.id}`,
              })
              return
            }

            if (route.startsWith('/assets/') && (method === 'GET' || method === 'HEAD')) {
              const id = route.slice('/assets/'.length)
              const bytes = await readAsset(dataDir, id)
              if (bytes === undefined) {
                sendJson(response, 404, { error: '素材不存在。' })
                return
              }
              const type = sniffImageType(bytes) ?? sniffVideoType(bytes)
              const mime = type?.mime ?? 'application/octet-stream'
              if (mime.startsWith('video/')) {
                let status = 200
                let body = bytes
                const headers = { 'accept-ranges': 'bytes' }
                const range = request.headers.range
                if (typeof range === 'string') {
                  const match = /^bytes=(\d*)-(\d*)$/u.exec(range.trim())
                  if (match !== null) {
                    let start
                    let end
                    if (match[1] === '') {
                      const suffix = Number(match[2])
                      start = Number.isFinite(suffix) && suffix > 0 ? Math.max(0, bytes.length - suffix) : bytes.length
                      end = bytes.length - 1
                    } else {
                      start = Number(match[1])
                      end = match[2] === '' ? bytes.length - 1 : Math.min(Number(match[2]), bytes.length - 1)
                    }
                    if (Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start < bytes.length && end >= start) {
                      status = 206
                      body = bytes.subarray(start, end + 1)
                      headers['content-range'] = `bytes ${String(start)}-${String(end)}/${String(bytes.length)}`
                    }
                  }
                }
                sendBytes(
                  response,
                  status,
                  body,
                  mime,
                  'public, max-age=31536000, immutable',
                  method === 'HEAD',
                  headers,
                )
                return
              }
              sendBytes(
                response,
                200,
                bytes,
                mime,
                'public, max-age=31536000, immutable',
                method === 'HEAD',
              )
              return
            }

            /**
             * Start a generation and answer at once.
             *
             * This is what the page uses: it gets a job id back immediately and
             * the picture keeps cooking on this side, so navigating away from
             * the canvas no longer throws the work away. `/generate` stays for
             * callers that genuinely want to block on the result.
             */
            if (route === '/jobs' && method === 'POST') {
              const body = await readJsonBody(request, ASSET_MAX_BYTES)
              sendJson(response, 202, await startJob(body))
              return
            }

            if (route === '/jobs' && method === 'GET') {
              sendJson(response, 200, { jobs: listJobs() })
              return
            }

            if (route === '/jobs/ack' && method === 'POST') {
              // The page has taken delivery of these results; drop the record so
              // the file does not grow and an old job cannot be applied twice.
              const body = await readJsonBody(request, 64 * 1024)
              for (const id of Array.isArray(body?.ids) ? body.ids : []) {
                if (typeof id === 'string') jobs.delete(id)
              }
              await persistJobs()
              sendJson(response, 200, { jobs: listJobs() })
              return
            }

            if (route === '/generate' && method === 'POST') {
              const body = await readJsonBody(request, ASSET_MAX_BYTES)
              const result = await generate(body)
              sendJson(response, 200, {
                ...result,
                images: result.images.map((image) => ({ ...image, url: `${PREFIX}/assets/${image.id}` })),
              })
              return
            }

            sendJson(response, 404, { error: `未知接口：${method} ${route}` })
          } catch (error) {
            const status = typeof error?.status === 'number' ? error.status : 500
            sendJson(response, status, { error: describeError(error) })
          }
        },
      }),
    'image-canvas: HTTP routes',
  )
}
