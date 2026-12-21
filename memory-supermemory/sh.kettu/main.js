// @ts-check
/// <reference path="../../types/index.d.ts" />

/**
 * @typedef {import('../../types/index.d.ts').FetchInit} FetchInit
 * @typedef {import('../../types/index.d.ts').FetchResponse} FetchResponse
 * @typedef {import('../../types/index.d.ts').DetailViewData} DetailViewData
 * @typedef {import('../../types/index.d.ts').ViewBadge} ViewBadge
 * @typedef {import('../../types/index.d.ts').MemoryBackendErrorCode} PluginMemoryErrorCode
 * @typedef {import('../../types/index.d.ts').MemoryBackendScope} PluginMemoryScope
 * @typedef {import('../../types/index.d.ts').MemoryBackendSource} PluginMemorySource
 * @typedef {import('../../types/index.d.ts').MemoryBackendDraft} PluginMemoryDraft
 * @typedef {import('../../types/index.d.ts').MemoryBackendEntry} PluginMemoryEntry
 * @typedef {import('../../types/index.d.ts').MemoryBackendStatusResult} PluginMemoryBackendStatus
 * @typedef {import('../../types/index.d.ts').MemoryBackendSessionContextRequest} PluginMemoryBackendSessionContextRequest
 * @typedef {import('../../types/index.d.ts').MemoryBackendSessionContextResult} PluginMemoryBackendSessionContextResult
 * @typedef {import('../../types/index.d.ts').MemoryBackendListRequest} PluginMemoryBackendListRequest
 * @typedef {import('../../types/index.d.ts').MemoryBackendListResult} PluginMemoryBackendListResult
 * @typedef {import('../../types/index.d.ts').MemoryBackendGetRequest} PluginMemoryBackendGetRequest
 * @typedef {import('../../types/index.d.ts').MemoryBackendCreateRequest} PluginMemoryBackendCreateRequest
 * @typedef {import('../../types/index.d.ts').MemoryBackendWriteResult} PluginMemoryBackendWriteResult
 * @typedef {import('../../types/index.d.ts').MemoryBackendUpdateRequest} PluginMemoryBackendUpdateRequest
 * @typedef {import('../../types/index.d.ts').MemoryBackendDeleteRequest} PluginMemoryBackendDeleteRequest
 * @typedef {import('../../types/index.d.ts').MemoryBackendDeleteResult} PluginMemoryBackendDeleteResult
 */

// supermemory pluggable memory backend for Kettu.
// Works with supermemory's cloud API (https://api.supermemory.ai) and self-hosted supermemory servers.
// Runs inside Kettu's QuickJS sandbox: no Node or Web globals.
//
// Each Kettu memory layer is its own supermemory namespace: global memory is the namespace named in
// the settings, and every project and Bot gets `<namespace>:p:<hash>` or `<namespace>:b:<hash>`,
// where the hash is the SHA-256 of the portable project key or the Bot ID. Every machine that
// opens the same project reaches the same namespace, and no local path is ever sent.

'use strict'

const DEFAULT_ENDPOINT = 'https://api.supermemory.ai'
const CLOUD_HOST = 'api.supermemory.ai'
const DEFAULT_NAMESPACE = 'kettu'
const NAMESPACE_RE = /^[A-Za-z0-9_-]{1,60}$/
const PROJECT_NS_INFIX = ':p:'
const BOT_NS_INFIX = ':b:'
const SCOPE_HASH_CHARS = 32
const ENTRY_ID_PREFIX = 'kt-'
const ENTRY_ID_RANDOM_BYTES = 12

const MEMORY_ID_RE = /^[A-Za-z0-9._:/-]{1,128}$/
const PATH_TRAVERSAL_RE = /(?:^|\/)\.\.(?:\/|$)/
const WINDOWS_ABS_PATH_RE = /^[A-Za-z]:[\\/]|^\\\\/
const UNSAFE_CHARS_RE = /[\r\n\u0000-\u001f\u007f]/

const MAX_TITLE_CHARS = 80
const MAX_DESCRIPTION_CHARS = 200
const MAX_BODY_CHARS = 8000
const MAX_SOURCE_CHARS = 128
const MAX_SUMMARY_CHARS = 500
const MAX_ERROR_MESSAGE_CHARS = 500
const MAX_CONTEXT_TEXT_CHARS = 32000
const MAX_CONTEXT_LINE_CHARS = 200
const MAX_LIST_LIMIT = 100
const DEFAULT_CONTEXT_LIMIT = 20
const DEFAULT_CONTEXT_BYTES = 4000
// Kettu takes at most 256 KB per response, and an entry holds up to 8,000 characters, so a list
// page with full text asks for 20 documents, and for 5 when 20 would not fit.
const LIST_PAGE_SIZE = 20
const SMALL_PAGE_SIZE = 5
const MAX_SEARCH_RESULTS = 100
const MAX_QUERY_CHARS = 200
const MAX_NAMESPACE_PAGES = 5
const MAX_RECENT_WRITES = 50

const DEFAULT_FETCH_TIMEOUT_MS = 15000
const STATUS_FETCH_TIMEOUT_MS = 4500
const CONTEXT_FETCH_TIMEOUT_MS = 1300

const PROFILE_HEADING = 'Profile (what supermemory learned from this memory):'
const ENTRIES_HEADING = 'Entries:'

/** @type {{ ok: boolean; at: number; summary: string } | null} */
let lastCheckResult = null

/**
 * What this plugin wrote lately, by endpoint, namespace and entry id. supermemory processes a
 * document in the background and serves its text once processing ends, so a read right after a
 * write uses the text written here, for the version the metadata names.
 * @type {Map<string, { content: string; updatedAt: number }>}
 */
const recentWrites = new Map()

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

class SupermemoryError extends Error {
  /**
   * @param {PluginMemoryErrorCode} code
   * @param {string} message
   * @param {number} [status]
   */
  constructor(code, message, status) {
    super(code + ': ' + message)
    this.name = 'SupermemoryError'
    this.code = code
    this.rawMessage = message
    this.status = status
  }
}

/**
 * Turns anything thrown into a SupermemoryError with a Kettu error code, without the API key.
 * @param {unknown} err
 * @param {string | null} [secretToRedact]
 * @returns {SupermemoryError}
 */
function toSupermemoryError(err, secretToRedact) {
  if (err instanceof SupermemoryError) return err
  // A host call's error can come from outside the sandbox, where `instanceof Error` is false.
  const raw = isObject(err) && typeof err.message === 'string' ? err.message : String(err || 'Unknown error')
  let msg = raw.replace(/^Error:\s*/, '') || 'Unknown error'
  if (secretToRedact) msg = redactSecret(msg, secretToRedact)
  if (/larger than/i.test(msg)) {
    return new SupermemoryError(
      'failed',
      'supermemory sent back more than Kettu takes in one response (' + msg + ').',
    )
  }
  if (/timeout|timed out|abort/i.test(msg)) return new SupermemoryError('timeout', msg)
  if (/not among the domains|permission|origin/i.test(msg)) {
    return new SupermemoryError('needs_setup', msg)
  }
  return new SupermemoryError('failed', msg)
}

/**
 * @param {string} text
 * @param {string | null | undefined} secret
 * @returns {string}
 */
function redactSecret(text, secret) {
  if (!secret || secret.length < 4 || !text) return text
  return text.split(secret).join('[REDACTED]')
}

/**
 * @param {unknown} err
 * @returns {boolean}
 */
function isTooLarge(err) {
  return err instanceof SupermemoryError && /larger than/i.test(err.rawMessage)
}

// ---------------------------------------------------------------------------
// Text helpers (no TextEncoder or URL in the sandbox)
// ---------------------------------------------------------------------------

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** @param {string} value @returns {boolean} */
function hasUnsafeChars(value) {
  return UNSAFE_CHARS_RE.test(value)
}

/**
 * Counts UTF-8 bytes without TextEncoder or Buffer.
 * @param {string} str
 * @returns {number}
 */
function utf8ByteLength(str) {
  let bytes = 0
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i)
    if (code < 0x80) {
      bytes += 1
    } else if (code < 0x800) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        i++
      } else {
        bytes += 3
      }
    } else {
      bytes += 3
    }
  }
  return bytes
}

/**
 * Cuts a string to at most `max` UTF-16 code units without splitting a surrogate pair.
 * @param {string} text
 * @param {number} max
 * @returns {string}
 */
function safeSlice(text, max) {
  if (text.length <= max) return text
  if (max <= 0) return ''
  let end = max
  const last = text.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end -= 1
  return text.slice(0, end)
}

/**
 * Shortens text to `max` characters with an ellipsis, at a word break when one is near.
 * @param {string} text
 * @param {number} max
 * @returns {string}
 */
function truncateClean(text, max) {
  if (text.length <= max) return text
  if (max <= 1) return safeSlice(text, max)
  const budget = max - 1
  const raw = safeSlice(text, budget)
  const lastSpace = raw.lastIndexOf(' ')
  if (lastSpace >= Math.floor(budget * 0.55)) return raw.slice(0, lastSpace).trimEnd() + '…'
  return raw.trimEnd() + '…'
}

/**
 * Puts text on one line and shortens it to `max` characters.
 * @param {unknown} text
 * @param {number} max
 * @returns {string}
 */
function oneLine(text, max) {
  const collapsed = String(text || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
  return truncateClean(collapsed, max)
}

/**
 * Normalizes line endings, trims, and caps the length of a body.
 * @param {unknown} text
 * @param {number} max
 * @returns {string}
 */
function clampBody(text, max) {
  const normalized = String(text || '')
    .replace(/\r\n?/g, '\n')
    .trim()
  return safeSlice(normalized, max)
}

/**
 * Encodes one path segment, keeping `:` as namespace names use it.
 * @param {string} value
 * @returns {string}
 */
function pathSegment(value) {
  return encodeURIComponent(value).replace(/%3A/gi, ':')
}

/**
 * @param {Record<string, string | number | undefined | null>} params
 * @returns {string}
 */
function buildQueryString(params) {
  /** @type {string[]} */
  const parts = []
  for (const key of Object.keys(params)) {
    const value = params[key]
    if (value === undefined || value === null || value === '') continue
    parts.push(encodeURIComponent(key) + '=' + encodeURIComponent(String(value)))
  }
  return parts.length > 0 ? '?' + parts.join('&') : ''
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/**
 * @typedef {{
 *   host: string
 *   origin: string
 *   basePath: string
 *   isCloud: boolean
 * }} ParsedEndpoint
 */

/**
 * Parses the API URL without the URL global.
 * @param {string} raw
 * @returns {ParsedEndpoint}
 */
function parseEndpointUrl(raw) {
  const trimmed = String(raw || '').trim()
  if (/[\\?#]/.test(trimmed)) {
    throw new SupermemoryError(
      'invalid_params',
      'The supermemory API URL must not contain backslashes, a query string or a fragment.',
    )
  }
  const match = /^(https?):\/\/([^/?#\\]+)([^?#\\]*)$/i.exec(trimmed)
  if (!match) {
    throw new SupermemoryError(
      'invalid_params',
      'The supermemory API URL must start with http:// or https:// followed by a host.',
    )
  }
  const scheme = match[1].toLowerCase()
  const authority = match[2]
  if (authority.indexOf('@') !== -1) {
    throw new SupermemoryError(
      'invalid_params',
      'The supermemory API URL must not contain a user name or password.',
    )
  }

  let hostname = ''
  let port = ''
  if (authority.startsWith('[')) {
    const close = authority.indexOf(']')
    if (close === -1) {
      throw new SupermemoryError('invalid_params', 'The supermemory API URL has an invalid IPv6 host.')
    }
    hostname = authority.slice(0, close + 1).toLowerCase()
    const rest = authority.slice(close + 1)
    if (rest.startsWith(':')) port = rest.slice(1)
    else if (rest !== '') {
      throw new SupermemoryError('invalid_params', 'The supermemory API URL has an invalid host.')
    }
  } else {
    const colon = authority.lastIndexOf(':')
    if (colon !== -1) {
      hostname = authority.slice(0, colon).toLowerCase()
      port = authority.slice(colon + 1)
    } else {
      hostname = authority.toLowerCase()
    }
  }
  if (!hostname || hasUnsafeChars(hostname) || /\s/.test(hostname)) {
    throw new SupermemoryError('invalid_params', 'The supermemory API URL has no valid host.')
  }
  if (port !== '' && (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535)) {
    throw new SupermemoryError('invalid_params', 'The supermemory API URL has an invalid port.')
  }

  if (hostname === CLOUD_HOST && scheme !== 'https') {
    throw new SupermemoryError('invalid_params', "Use https:// for supermemory's cloud API.")
  }
  const defaultPort = (scheme === 'https' && port === '443') || (scheme === 'http' && port === '80')
  const host = port && !defaultPort ? hostname + ':' + port : hostname
  const rawPath = (match[3] || '').replace(/\/+$/, '')
  if (rawPath.split('/').some((segment) => segment === '.' || segment === '..')) {
    throw new SupermemoryError(
      'invalid_params',
      'The supermemory API URL path must not contain "." or ".." segments.',
    )
  }
  return {
    host,
    origin: scheme + '://' + host,
    basePath: rawPath === '/' ? '' : rawPath,
    isCloud: hostname === CLOUD_HOST,
  }
}

/**
 * @typedef {{
 *   endpoint: ParsedEndpoint
 *   apiKey: string | null
 *   namespace: string
 *   contextLimit: number
 * }} SupermemoryConfig
 */

/**
 * Reads and checks the settings and the API key.
 * @returns {Promise<SupermemoryConfig>}
 */
async function readConfig() {
  const endpointRaw = String((await kettu.call('settings.get', 'endpoint')) || '').trim()
  const namespaceRaw = String((await kettu.call('settings.get', 'namespace')) || '').trim()
  const contextLimitRaw = String((await kettu.call('settings.get', 'contextLimit')) || '').trim()
  const secret = await kettu.call('settings.secret', 'apiKey')
  const apiKey = secret && String(secret).trim() ? String(secret).trim() : null

  if (!endpointRaw) {
    throw new SupermemoryError('needs_setup', 'The supermemory API URL is not set.')
  }
  const endpoint = parseEndpointUrl(endpointRaw)
  if (endpoint.isCloud && !apiKey) {
    throw new SupermemoryError(
      'needs_setup',
      'Add your supermemory API key. The cloud API (api.supermemory.ai) needs one.',
    )
  }
  if (apiKey && hasUnsafeChars(apiKey)) {
    throw new SupermemoryError('invalid_params', 'The supermemory API key contains control characters.')
  }
  const namespace = namespaceRaw || DEFAULT_NAMESPACE
  if (!NAMESPACE_RE.test(namespace)) {
    throw new SupermemoryError(
      'needs_setup',
      'The namespace may use only letters, numbers, hyphens and underscores, up to 60 characters.',
    )
  }
  const parsedLimit = parseInt(contextLimitRaw, 10)
  const contextLimit =
    Number.isFinite(parsedLimit) && parsedLimit >= 1
      ? Math.min(MAX_LIST_LIMIT, parsedLimit)
      : DEFAULT_CONTEXT_LIMIT
  return { endpoint, apiKey, namespace, contextLimit }
}

// ---------------------------------------------------------------------------
// Scopes and namespaces
// ---------------------------------------------------------------------------

/** @param {string} value @returns {boolean} */
function looksLikeFilesystemPath(value) {
  return value.startsWith('/') || value.startsWith('~') || WINDOWS_ABS_PATH_RE.test(value)
}

/** @param {unknown} value @returns {value is string} */
function isValidEntryId(value) {
  return (
    typeof value === 'string' &&
    MEMORY_ID_RE.test(value) &&
    !PATH_TRAVERSAL_RE.test(value) &&
    value !== '.' &&
    value !== '..'
  )
}

/**
 * Checks the scope Kettu sends. A project is named by its portable key, never a local path.
 * @param {unknown} raw
 * @returns {PluginMemoryScope}
 */
function normalizeScope(raw) {
  if (!isObject(raw)) throw new SupermemoryError('invalid_params', 'Memory scope must be an object.')
  if (raw.layer === 'global') return { layer: 'global' }
  if (raw.layer === 'project') {
    const projectKey = typeof raw.projectKey === 'string' ? raw.projectKey.trim() : ''
    if (!projectKey || hasUnsafeChars(projectKey) || looksLikeFilesystemPath(projectKey)) {
      throw new SupermemoryError('invalid_params', 'Project scope needs a portable projectKey.')
    }
    const projectName =
      typeof raw.projectName === 'string' && raw.projectName.trim() ? oneLine(raw.projectName, 200) : ''
    return { layer: 'project', projectKey, projectName }
  }
  if (raw.layer === 'bot') {
    const botId = typeof raw.botId === 'string' ? raw.botId.trim() : ''
    if (!botId || hasUnsafeChars(botId)) {
      throw new SupermemoryError('invalid_params', 'Bot scope needs a valid botId.')
    }
    const botName = typeof raw.botName === 'string' && raw.botName.trim() ? oneLine(raw.botName, 200) : ''
    return { layer: 'bot', botId, botName }
  }
  throw new SupermemoryError('invalid_params', 'Unsupported memory layer: ' + String(raw.layer))
}

/**
 * The supermemory namespace that holds a layer.
 * @param {SupermemoryConfig} cfg
 * @param {PluginMemoryScope} scope
 * @returns {Promise<string>}
 */
async function namespaceFor(cfg, scope) {
  if (scope.layer === 'global') return cfg.namespace
  const key = scope.layer === 'project' ? scope.projectKey : scope.botId
  const digest = await kettu.call('crypto.sha256', { data: key })
  const hex = isObject(digest) && typeof digest.hex === 'string' ? digest.hex.toLowerCase() : ''
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    throw new SupermemoryError('failed', 'Kettu could not hash the ' + scope.layer + ' key.')
  }
  const infix = scope.layer === 'project' ? PROJECT_NS_INFIX : BOT_NS_INFIX
  return cfg.namespace + infix + hex.slice(0, SCOPE_HASH_CHARS)
}

/**
 * The typed filter that matches this layer's Kettu entries.
 * @param {PluginMemoryScope} scope
 * @returns {Record<string, unknown>}
 */
function scopeFilter(scope) {
  const layer = { field: 'kettu_layer', operator: 'eq', value: scope.layer }
  if (scope.layer === 'project') {
    return {
      operator: 'and',
      operands: [layer, { field: 'kettu_project_key', operator: 'eq', value: scope.projectKey }],
    }
  }
  if (scope.layer === 'bot') {
    return {
      operator: 'and',
      operands: [layer, { field: 'kettu_bot_id', operator: 'eq', value: scope.botId }],
    }
  }
  return layer
}

/**
 * Whether metadata marks a document Kettu wrote.
 * @param {Record<string, unknown>} meta
 * @returns {boolean}
 */
function isKettuDocument(meta) {
  return (
    isValidEntryId(meta.kettu_id) &&
    typeof meta.kettu_title === 'string' &&
    meta.kettu_title.trim() !== ''
  )
}

/**
 * Whether a Kettu document belongs to this scope.
 * @param {Record<string, unknown>} meta
 * @param {PluginMemoryScope} scope
 * @returns {boolean}
 */
function belongsToScope(meta, scope) {
  if (meta.kettu_layer !== scope.layer) return false
  if (scope.layer === 'project') return meta.kettu_project_key === scope.projectKey
  if (scope.layer === 'bot') return meta.kettu_bot_id === scope.botId
  return true
}

// ---------------------------------------------------------------------------
// Entries
// ---------------------------------------------------------------------------

/**
 * @param {unknown} rawId
 * @returns {string}
 */
function validateMemoryId(rawId) {
  const id = typeof rawId === 'string' ? rawId.trim() : ''
  if (!isValidEntryId(id)) throw new SupermemoryError('invalid_params', 'Invalid memory entry id.')
  return id
}

/**
 * @param {unknown} rawDraft
 * @returns {PluginMemoryDraft}
 */
function validateDraft(rawDraft) {
  if (!isObject(rawDraft)) throw new SupermemoryError('invalid_params', 'Memory draft must be an object.')
  const title = typeof rawDraft.title === 'string' ? oneLine(rawDraft.title, MAX_TITLE_CHARS) : ''
  const description =
    typeof rawDraft.description === 'string' ? oneLine(rawDraft.description, MAX_DESCRIPTION_CHARS) : ''
  const body = typeof rawDraft.body === 'string' ? clampBody(rawDraft.body, MAX_BODY_CHARS) : ''
  if (!title) throw new SupermemoryError('invalid_params', 'The memory title must not be empty.')
  return { title, description, body }
}

/**
 * @param {unknown} rawSource
 * @returns {PluginMemorySource}
 */
function normalizeSource(rawSource) {
  if (!isObject(rawSource)) return { agentId: null, sessionId: null }
  return { agentId: sourcePart(rawSource.agentId), sessionId: sourcePart(rawSource.sessionId) }
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function sourcePart(value) {
  return typeof value === 'string' && value.trim() ? safeSlice(value.trim(), MAX_SOURCE_CHARS) : null
}

/**
 * The document text: the title, the description on the next line, then the body.
 * @param {PluginMemoryDraft} draft
 * @returns {string}
 */
function encodeContent(draft) {
  const header = draft.description ? draft.title + '\n' + draft.description : draft.title
  return draft.body ? header + '\n\n' + draft.body : header
}

/**
 * The body inside a document's text, which starts with its title and description.
 * @param {string} content
 * @param {string} title
 * @param {string} description
 * @param {boolean} [stored] true when `content` is the document's own text rather than an excerpt
 * @returns {string}
 */
function bodyFromContent(content, title, description, stored) {
  const text = String(content || '').replace(/\r\n?/g, '\n').trim()
  const header = description ? title + '\n' + description : title
  if (text === header) return ''
  if (text.startsWith(header + '\n')) return clampBody(text.slice(header.length), MAX_BODY_CHARS)
  if (stored) {
    // For a moment after an edit supermemory serves the new metadata with the text it last
    // processed. That text has the same layout (a title line, a description line when there is
    // one, then a blank line before the body), so its body starts after the first blank line.
    const blank = text.indexOf('\n\n')
    const head = blank === -1 ? text : text.slice(0, blank)
    if (head.split('\n').length <= 2) return blank === -1 ? '' : clampBody(text.slice(blank + 2), MAX_BODY_CHARS)
  }
  return clampBody(text, MAX_BODY_CHARS)
}

/**
 * Kettu's fields as document metadata. Every key is sent on every write, so an update replaces the
 * old values whether supermemory merges metadata or replaces it.
 * @param {string} id
 * @param {PluginMemoryScope} scope
 * @param {PluginMemoryDraft} draft
 * @param {PluginMemorySource} source
 * @param {number} createdAt
 * @param {number} updatedAt
 * @returns {Record<string, string | number>}
 */
function buildMetadata(id, scope, draft, source, createdAt, updatedAt) {
  /** @type {Record<string, string | number>} */
  const meta = {
    kettu_id: id,
    kettu_layer: scope.layer,
    kettu_title: draft.title,
    kettu_description: draft.description,
    kettu_created_at: createdAt,
    kettu_updated_at: updatedAt,
    kettu_source_agent: source.agentId || '',
    kettu_source_session: source.sessionId || '',
  }
  if (scope.layer === 'project') {
    meta.kettu_project_key = scope.projectKey
    meta.kettu_project_name = scope.projectName
  } else if (scope.layer === 'bot') {
    meta.kettu_bot_id = scope.botId
    meta.kettu_bot_name = scope.botName
  }
  return meta
}

/**
 * Tells supermemory's memory step that a project's entries are facts about that project. Without it,
 * supermemory keeps some plain project notes, such as a build command, as documents only, and the
 * project's profile stays empty. Global and Bot entries are sent without it.
 * @param {PluginMemoryScope} scope
 * @returns {string}
 */
function supportingContextFor(scope) {
  if (scope.layer !== 'project') return ''
  const named = Boolean(scope.projectName)
  return (
    'Notes that coding agents saved in Kettu about ' +
    (named ? 'the software project "' + scope.projectName + '"' : 'one software project') +
    '. Each note is a fact about this project, such as a command to run, a convention, a decision or where something lives. ' +
    'Remember each one as a fact about ' +
    (named ? 'the project "' + scope.projectName + '"' : 'this project') +
    '.'
  )
}

/**
 * The body of a create or edit: the entry's text and metadata, the project note when there is one,
 * and processing right away so the next session can use it.
 * @param {string} content
 * @param {Record<string, string | number>} metadata
 * @param {PluginMemoryScope} scope
 * @returns {Record<string, unknown>}
 */
function writeBody(content, metadata, scope) {
  const supportingContext = supportingContextFor(scope)
  return { content, ...(supportingContext ? { supportingContext } : {}), metadata, dreaming: 'instant' }
}

/**
 * A timestamp in ms from Kettu's metadata, else from supermemory's ISO time, else the fallback.
 * @param {unknown} metaValue
 * @param {unknown} isoValue
 * @param {number} fallback
 * @returns {number}
 */
function timestampOf(metaValue, isoValue, fallback) {
  if (typeof metaValue === 'number' && Number.isSafeInteger(metaValue) && metaValue >= 0) {
    return metaValue
  }
  if (typeof isoValue === 'string' && isoValue.trim()) {
    const ms = Date.parse(isoValue.trim())
    if (Number.isFinite(ms) && ms >= 0) return Math.floor(ms)
  }
  return Math.max(0, Math.floor(fallback))
}

/**
 * A short title for a document another app saved, from its text.
 * @param {string} text
 * @param {string} id
 * @returns {string}
 */
function deriveTitle(text, id) {
  const first = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/^#+\s*/, '').replace(/^[-*]\s+/, '').trim())
    .find(Boolean)
  if (!first) return 'Document ' + id.slice(0, 16)
  if (first.length <= MAX_TITLE_CHARS) return oneLine(first, MAX_TITLE_CHARS)
  const sentence = /^(.{12,79}?[.!?。！？])(?:\s|$)/.exec(first)
  return oneLine(sentence ? sentence[1] : first, MAX_TITLE_CHARS)
}

/**
 * @param {SupermemoryConfig} cfg
 * @param {string} namespace
 * @param {string} id
 * @returns {string}
 */
function recentKey(cfg, namespace, id) {
  return cfg.endpoint.origin + '\n' + namespace + '\n' + id
}

/**
 * @param {SupermemoryConfig} cfg
 * @param {string} namespace
 * @param {string} id
 * @param {string} content
 * @param {number} updatedAt
 */
function rememberWrite(cfg, namespace, id, content, updatedAt) {
  const key = recentKey(cfg, namespace, id)
  recentWrites.delete(key)
  recentWrites.set(key, { content, updatedAt })
  while (recentWrites.size > MAX_RECENT_WRITES) {
    const oldest = recentWrites.keys().next()
    if (oldest.done) break
    recentWrites.delete(oldest.value)
  }
}

/**
 * Turns a supermemory document into a Kettu entry: one Kettu wrote, or a read-only document
 * another app saved in the same namespace. Returns null for a Kettu document of another scope and
 * for an id Kettu cannot use.
 * @param {SupermemoryConfig} cfg
 * @param {string} namespace
 * @param {PluginMemoryScope} scope
 * @param {Record<string, unknown>} doc
 * @param {string} [excerpt] text to use when the document's own text is not at hand
 * @returns {PluginMemoryEntry | null}
 */
function decodeDocument(cfg, namespace, scope, doc, excerpt) {
  const meta = isObject(doc.metadata) ? doc.metadata : {}
  const system = isObject(doc.system) ? doc.system : {}
  const now = Date.now()

  if (isKettuDocument(meta)) {
    if (!belongsToScope(meta, scope)) return null
    const id = /** @type {string} */ (meta.kettu_id)
    const title = oneLine(meta.kettu_title, MAX_TITLE_CHARS)
    const description =
      typeof meta.kettu_description === 'string' ? oneLine(meta.kettu_description, MAX_DESCRIPTION_CHARS) : ''
    const createdAt = timestampOf(meta.kettu_created_at, system.createdAt, now)
    const updatedAt = Math.max(createdAt, timestampOf(meta.kettu_updated_at, system.updatedAt, createdAt))
    const recent = recentWrites.get(recentKey(cfg, namespace, id))
    const cached = Boolean(recent && recent.updatedAt === updatedAt)
    const stored = cached || typeof doc.content === 'string'
    const text = recent && cached ? recent.content : typeof doc.content === 'string' ? doc.content : excerpt || ''
    /** @type {PluginMemoryEntry} */
    const entry = {
      id,
      title,
      description,
      body: bodyFromContent(text, title, description, stored),
      createdAt,
      updatedAt,
      source: { agentId: sourcePart(meta.kettu_source_agent), sessionId: sourcePart(meta.kettu_source_session) },
    }
    // Without its own text (only the passage a search matched, or nothing before supermemory first
    // processes it) the entry is read-only, so a part is never saved over the whole.
    if (!stored) entry.readOnly = true
    return entry
  }

  const id = typeof doc.id === 'string' ? doc.id.trim() : ''
  if (!isValidEntryId(id)) return null
  const summary = typeof doc.summary === 'string' ? doc.summary : ''
  const text = typeof doc.content === 'string' ? doc.content : excerpt || summary
  const createdAt = timestampOf(undefined, system.createdAt, now)
  return {
    id,
    title: (typeof doc.title === 'string' && oneLine(doc.title, MAX_TITLE_CHARS)) || deriveTitle(text, id),
    description: oneLine(summary, MAX_DESCRIPTION_CHARS),
    body: clampBody(text, MAX_BODY_CHARS),
    createdAt,
    updatedAt: Math.max(createdAt, timestampOf(undefined, system.updatedAt, createdAt)),
    readOnly: true,
  }
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

/**
 * A short message from a supermemory error response, without the API key.
 * @param {number} status
 * @param {string} body
 * @param {string | null} apiKey
 * @returns {string}
 */
function parseErrorDetail(status, body, apiKey) {
  let detail = ''
  if (body && body.trim()) {
    try {
      const parsed = JSON.parse(body)
      if (isObject(parsed)) {
        if (typeof parsed.error === 'string') {
          detail = parsed.error
          if (typeof parsed.details === 'string' && parsed.details && parsed.details !== parsed.error) {
            detail += ': ' + parsed.details
          }
        } else if (Array.isArray(parsed.error) && isObject(parsed.error[0])) {
          const first = parsed.error[0]
          detail = typeof first.message === 'string' ? first.message : ''
          if (Array.isArray(first.path) && first.path.length > 0) detail += ' (' + first.path.join('.') + ')'
        } else if (typeof parsed.message === 'string') {
          detail = parsed.message
        }
      }
    } catch {
      detail = body.replace(/\s+/g, ' ').trim()
    }
  }
  detail = redactSecret(detail, apiKey).slice(0, 300)
  return detail || 'supermemory answered with HTTP ' + status
}

/**
 * @param {number} status
 * @param {string} body
 * @param {string | null} apiKey
 * @returns {SupermemoryError}
 */
function mapHttpError(status, body, apiKey) {
  const detail = parseErrorDetail(status, body, apiKey)
  if (status === 401 || status === 403) return new SupermemoryError('auth_failed', detail, status)
  if (status === 402) return new SupermemoryError('quota_exceeded', detail, status)
  if (status === 404) return new SupermemoryError('not_found', detail, status)
  if (status === 408 || status === 504) return new SupermemoryError('timeout', detail, status)
  if (status === 409) {
    // The API answers 409 when the namespace is busy, for example while it is being moved.
    return new SupermemoryError(
      'failed',
      'supermemory reported a conflict in this namespace, so the change was not saved. Try again in a minute. (' +
        detail +
        ')',
      status,
    )
  }
  if (status === 429) return new SupermemoryError('rate_limited', detail, status)
  if (status === 400 || status === 422) return new SupermemoryError('invalid_params', detail, status)
  return new SupermemoryError('failed', detail, status)
}

/**
 * Sends one request to supermemory through Kettu's `network.fetch`.
 * @param {SupermemoryConfig} cfg
 * @param {'GET' | 'POST' | 'PATCH' | 'DELETE'} method
 * @param {string} pathAndQuery
 * @param {{ body?: unknown; timeoutMs?: number }} [opts]
 * @returns {Promise<FetchResponse>}
 */
async function smFetch(cfg, method, pathAndQuery, opts) {
  const options = opts || {}
  /** @type {Record<string, string>} */
  const headers = { Accept: 'application/json' }
  if (cfg.apiKey) headers['Authorization'] = 'Bearer ' + cfg.apiKey
  /** @type {FetchInit} */
  const init = { method, headers, timeoutMs: options.timeoutMs || DEFAULT_FETCH_TIMEOUT_MS }
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    init.body = JSON.stringify(options.body)
  }
  try {
    return await kettu.call('network.fetch', cfg.endpoint.origin + cfg.endpoint.basePath + pathAndQuery, init)
  } catch (err) {
    throw toSupermemoryError(err, cfg.apiKey)
  }
}

/**
 * @param {FetchResponse} res
 * @returns {unknown}
 */
function parseJsonBody(res) {
  const text = typeof res.body === 'string' ? res.body.trim() : ''
  if (!text) throw new SupermemoryError('invalid_response', 'supermemory sent an empty response.', res.status)
  try {
    return JSON.parse(text)
  } catch {
    throw new SupermemoryError('invalid_response', 'supermemory sent a response that is not JSON.', res.status)
  }
}

/**
 * Sends a request and returns its JSON object, or null for a 404 when `allowMissing` is set.
 * @param {SupermemoryConfig} cfg
 * @param {'GET' | 'POST' | 'PATCH' | 'DELETE'} method
 * @param {string} pathAndQuery
 * @param {{ body?: unknown; timeoutMs?: number; allowMissing?: boolean }} [opts]
 * @returns {Promise<Record<string, unknown> | null>}
 */
async function smJson(cfg, method, pathAndQuery, opts) {
  const res = await smFetch(cfg, method, pathAndQuery, opts)
  if (res.status === 404 && opts && opts.allowMissing) return null
  if (res.status < 200 || res.status >= 300) throw mapHttpError(res.status, res.body, cfg.apiKey)
  const parsed = parseJsonBody(res)
  if (!isObject(parsed)) {
    throw new SupermemoryError('invalid_response', 'supermemory sent a response that is not an object.', res.status)
  }
  return parsed
}

/**
 * @param {string} namespace
 * @param {string} route
 * @returns {string}
 */
function nsPath(namespace, route) {
  return '/ns/' + pathSegment(namespace) + route
}

/**
 * One document by id, or null when this namespace has none with that id.
 * @param {SupermemoryConfig} cfg
 * @param {string} namespace
 * @param {string} id
 * @returns {Promise<Record<string, unknown> | null>}
 */
async function getDocument(cfg, namespace, id) {
  return smJson(cfg, 'GET', nsPath(namespace, '/document/' + pathSegment(id)), { allowMissing: true })
}

/**
 * One page of this layer's Kettu documents, newest change first.
 * @param {SupermemoryConfig} cfg
 * @param {string} namespace
 * @param {PluginMemoryScope} scope
 * @param {{ page: number; limit: number; content: boolean; filter?: Record<string, unknown> | null; timeoutMs?: number }} opts
 *   `filter` defaults to this layer's Kettu entries; null lists every document in the namespace.
 * @returns {Promise<{ documents: Record<string, unknown>[]; totalItems: number | null }>}
 */
async function listDocuments(cfg, namespace, scope, opts) {
  const query = buildQueryString({ page: opts.page, limit: opts.limit, sort: 'updatedAt', order: 'desc' })
  const filter = opts.filter === undefined ? scopeFilter(scope) : opts.filter
  const parsed = await smJson(cfg, 'POST', nsPath(namespace, '/list/documents' + query), {
    body: {
      ...(filter ? { filter } : {}),
      include: opts.content ? { content: true, memoryCount: false } : { memoryCount: false },
    },
    timeoutMs: opts.timeoutMs,
    allowMissing: true,
  })
  if (!parsed) return { documents: [], totalItems: 0 }
  if (!Array.isArray(parsed.documents)) {
    throw new SupermemoryError('invalid_response', 'supermemory sent a document list without documents.')
  }
  const pagination = isObject(parsed.pagination) ? parsed.pagination : {}
  const total = pagination.totalItems
  return {
    documents: parsed.documents.filter(isObject),
    totalItems: typeof total === 'number' && Number.isSafeInteger(total) && total >= 0 ? total : null,
  }
}

// ---------------------------------------------------------------------------
// memory.* handlers
// ---------------------------------------------------------------------------

/**
 * Document counts for every layer, from supermemory's namespace list.
 * @param {SupermemoryConfig} cfg
 * @returns {Promise<{ global: number; project?: number; bot?: number }>}
 */
async function countDocuments(cfg) {
  const started = Date.now()
  const counts = { global: 0, project: 0, bot: 0 }
  const projectPrefix = cfg.namespace + PROJECT_NS_INFIX
  const botPrefix = cfg.namespace + BOT_NS_INFIX
  for (let page = 1; page <= MAX_NAMESPACE_PAGES; page++) {
    const elapsed = Date.now() - started
    if (page > 1 && elapsed >= 3000) break
    const timeoutMs = Math.max(1000, STATUS_FETCH_TIMEOUT_MS - elapsed)
    const query = buildQueryString({ q: cfg.namespace, page, limit: MAX_LIST_LIMIT })
    const res = await smFetch(cfg, 'GET', '/namespaces' + query, { timeoutMs })
    if (res.status === 403 && page === 1) {
      // A key limited to some namespaces may not list them; count global memory alone, every
      // document in it, as the namespace list does.
      const first = await listDocuments(cfg, cfg.namespace, { layer: 'global' }, {
        page: 1,
        limit: 1,
        content: false,
        filter: null,
        timeoutMs: Math.max(1000, STATUS_FETCH_TIMEOUT_MS - (Date.now() - started)),
      })
      return { global: first.totalItems === null ? first.documents.length : first.totalItems }
    }
    if (res.status < 200 || res.status >= 300) throw mapHttpError(res.status, res.body, cfg.apiKey)
    const parsed = parseJsonBody(res)
    if (!isObject(parsed) || !Array.isArray(parsed.namespaces)) {
      throw new SupermemoryError('invalid_response', 'supermemory sent a namespace list without namespaces.')
    }
    for (const item of parsed.namespaces) {
      if (!isObject(item) || typeof item.namespace !== 'string') continue
      const count =
        typeof item.documentCount === 'number' && item.documentCount >= 0 ? Math.floor(item.documentCount) : 0
      if (item.namespace === cfg.namespace) counts.global += count
      else if (item.namespace.startsWith(projectPrefix)) counts.project += count
      else if (item.namespace.startsWith(botPrefix)) counts.bot += count
    }
    const pagination = isObject(parsed.pagination) ? parsed.pagination : {}
    const totalPages = typeof pagination.totalPages === 'number' ? pagination.totalPages : page
    if (page >= totalPages || parsed.namespaces.length === 0) break
  }
  return counts
}

/**
 * @param {number} count
 * @returns {string}
 */
function documentCount(count) {
  return count === 1 ? '1 document' : count + ' documents'
}

/**
 * `memory.getStatus`: checks the settings and that supermemory answers.
 * @returns {Promise<PluginMemoryBackendStatus>}
 */
async function handleGetStatus() {
  /** @type {SupermemoryConfig} */
  let cfg
  try {
    cfg = await readConfig()
  } catch (err) {
    const e = toSupermemoryError(err)
    return { healthy: false, summary: safeSlice(e.code + ': ' + e.rawMessage, MAX_SUMMARY_CHARS) }
  }
  try {
    const counts = await countDocuments(cfg)
    const total = counts.global + (counts.project || 0) + (counts.bot || 0)
    const where = cfg.endpoint.isCloud ? 'supermemory' : cfg.endpoint.host
    return {
      healthy: true,
      summary: safeSlice(
        'Connected to ' + where + ': ' + documentCount(total) + ' under the namespace ' + cfg.namespace,
        MAX_SUMMARY_CHARS,
      ),
      counts,
    }
  } catch (err) {
    const e = toSupermemoryError(err, cfg.apiKey)
    return { healthy: false, summary: safeSlice(e.code + ': ' + e.rawMessage, MAX_SUMMARY_CHARS) }
  }
}

/**
 * The facts in a namespace's profile, the lasting ones first.
 * @param {SupermemoryConfig} cfg
 * @param {string} namespace
 * @returns {Promise<string[]>}
 */
async function fetchProfileFacts(cfg, namespace) {
  const parsed = await smJson(cfg, 'POST', nsPath(namespace, '/profile'), {
    body: {},
    timeoutMs: CONTEXT_FETCH_TIMEOUT_MS,
    allowMissing: true,
  })
  const profile = parsed && isObject(parsed.profile) ? parsed.profile : {}
  /** @type {string[]} */
  const facts = []
  /** @type {Record<string, boolean>} */
  const seen = Object.create(null)
  for (const group of [profile.static, profile.dynamic]) {
    if (!Array.isArray(group)) continue
    for (const item of group) {
      const raw = typeof item === 'string' ? item : isObject(item) && typeof item.memory === 'string' ? item.memory : ''
      const fact = oneLine(raw, MAX_CONTEXT_LINE_CHARS)
      if (!fact || seen[fact]) continue
      seen[fact] = true
      facts.push(fact)
    }
  }
  return facts
}

/**
 * The lines that fit in `budget` UTF-8 bytes when joined with newlines, heading first.
 * @param {string | null} heading
 * @param {string[]} lines
 * @param {number} budget
 * @returns {string[]}
 */
function fitLines(heading, lines, budget) {
  /** @type {string[]} */
  const out = []
  let used = -1
  if (heading !== null) {
    used = utf8ByteLength(heading)
    if (used > budget) return []
    out.push(heading)
  }
  for (const line of lines) {
    const cost = utf8ByteLength(line) + 1
    if (used + cost > budget) break
    used += cost
    out.push(line)
  }
  return heading !== null && out.length === 1 ? [] : out
}

/**
 * The session text: what supermemory learned, then the newest entries, within `maxBytes`. Each
 * part is promised half the budget and takes what the other leaves unused.
 * @param {string[]} facts
 * @param {string[]} entryLines
 * @param {number} maxBytes
 * @returns {string}
 */
function composeContext(facts, entryLines, maxBytes) {
  const factLines = facts.map((fact) => '- ' + fact)
  const entriesHeading = factLines.length > 0 ? ENTRIES_HEADING : null
  /** @param {string | null} heading @param {string[]} lines */
  const need = (heading, lines) =>
    lines.length === 0
      ? 0
      : lines.reduce((sum, line) => sum + utf8ByteLength(line) + 1, heading === null ? -1 : utf8ByteLength(heading))
  const factsNeed = need(PROFILE_HEADING, factLines)
  const entriesNeed = need(entriesHeading, entryLines)
  const factsBudget = Math.min(factsNeed, Math.max(Math.floor(maxBytes / 2), maxBytes - entriesNeed - 1))
  const factsPart = fitLines(PROFILE_HEADING, factLines, factsBudget)
  const factsUsed = factsPart.length === 0 ? 0 : utf8ByteLength(factsPart.join('\n')) + 1
  const entriesPart = fitLines(factsPart.length > 0 ? entriesHeading : null, entryLines, maxBytes - factsUsed)
  return safeSlice(factsPart.concat(entriesPart).join('\n'), MAX_CONTEXT_TEXT_CHARS)
}

/**
 * @param {Promise<T>} promise
 * @returns {Promise<{ ok: true; value: T } | { ok: false; error: unknown }>}
 * @template T
 */
function settle(promise) {
  return promise.then(
    (value) => ({ ok: /** @type {const} */ (true), value }),
    (error) => ({ ok: /** @type {const} */ (false), error }),
  )
}

/**
 * `memory.getSessionContext`: the layer's profile and its newest entries, for a new session.
 * @param {PluginMemoryBackendSessionContextRequest} req
 * @returns {Promise<PluginMemoryBackendSessionContextResult>}
 */
async function handleGetSessionContext(req) {
  const cfg = await readConfig()
  const scope = normalizeScope(req && req.scope)
  const maxBytes =
    req && typeof req.maxBytes === 'number' && Number.isFinite(req.maxBytes) && req.maxBytes > 0
      ? Math.floor(req.maxBytes)
      : DEFAULT_CONTEXT_BYTES
  const namespace = await namespaceFor(cfg, scope)
  const [profile, recent] = await Promise.all([
    settle(fetchProfileFacts(cfg, namespace)),
    settle(
      listDocuments(cfg, namespace, scope, {
        page: 1,
        limit: cfg.contextLimit,
        content: false,
        timeoutMs: CONTEXT_FETCH_TIMEOUT_MS,
      }),
    ),
  ])
  if (!profile.ok && !recent.ok) throw toSupermemoryError(recent.error, cfg.apiKey)

  /** @type {string[]} */
  const entryLines = []
  let total = 0
  if (recent.ok) {
    for (const doc of recent.value.documents) {
      const entry = decodeDocument(cfg, namespace, scope, doc)
      if (!entry) continue
      const text = entry.description ? entry.title + ': ' + entry.description : entry.title
      entryLines.push('- [' + entry.id + '] ' + truncateClean(text, MAX_CONTEXT_LINE_CHARS))
    }
    total = recent.value.totalItems === null ? entryLines.length : recent.value.totalItems
  }
  const text = composeContext(profile.ok ? profile.value : [], entryLines, maxBytes)
  return recent.ok ? { kind: 'text', text, total } : { kind: 'text', text }
}

/**
 * Entries in list order, with full text, `size` at most per call.
 * @param {SupermemoryConfig} cfg
 * @param {string} namespace
 * @param {PluginMemoryScope} scope
 * @param {number} offset
 * @param {number} size
 * @returns {Promise<PluginMemoryBackendListResult>}
 */
async function listEntries(cfg, namespace, scope, offset, size) {
  /** @param {number} pageSize */
  const read = (pageSize) =>
    listDocuments(cfg, namespace, scope, {
      page: Math.floor(offset / pageSize) + 1,
      limit: pageSize,
      content: true,
    }).then((result) => ({ result, skip: offset % pageSize, pageSize }))
  /** @type {{ result: { documents: Record<string, unknown>[]; totalItems: number | null }; skip: number; pageSize: number }} */
  let page
  try {
    page = await read(size)
  } catch (err) {
    if (!isTooLarge(err) || size <= SMALL_PAGE_SIZE) throw err
    page = await read(SMALL_PAGE_SIZE)
  }
  const docs = page.result.documents.slice(page.skip)
  /** @type {PluginMemoryEntry[]} */
  const items = []
  for (const doc of docs) {
    const entry = decodeDocument(cfg, namespace, scope, doc)
    if (entry) items.push(entry)
  }
  const total = page.result.totalItems
  const hasMore =
    total === null ? docs.length > 0 && page.result.documents.length >= page.pageSize : offset + docs.length < total
  return total === null ? { items, hasMore } : { items, hasMore, total }
}

/**
 * Kettu documents with their full text, by Kettu id. When that would be more than Kettu takes in
 * one response, asks again 5 at a time.
 * @param {SupermemoryConfig} cfg
 * @param {string} namespace
 * @param {PluginMemoryScope} scope
 * @param {string[]} ids
 * @returns {Promise<Record<string, Record<string, unknown>>>}
 */
async function fetchKettuDocuments(cfg, namespace, scope, ids) {
  /** @param {string[]} batch */
  const read = async (batch) =>
    (
      await listDocuments(cfg, namespace, scope, {
        page: 1,
        limit: batch.length,
        content: true,
        filter: {
          operator: 'and',
          operands: [
            scopeFilter(scope),
            { operator: 'or', operands: batch.map((id) => ({ field: 'kettu_id', operator: 'eq', value: id })) },
          ],
        },
      })
    ).documents
  /** @type {Record<string, unknown>[]} */
  let documents
  try {
    documents = await read(ids)
  } catch (err) {
    if (!isTooLarge(err) || ids.length <= SMALL_PAGE_SIZE) throw err
    documents = []
    for (let i = 0; i < ids.length; i += SMALL_PAGE_SIZE) {
      documents.push(...(await read(ids.slice(i, i + SMALL_PAGE_SIZE))))
    }
  }
  /** @type {Record<string, Record<string, unknown>>} */
  const byId = Object.create(null)
  for (const doc of documents) {
    const meta = isObject(doc.metadata) ? doc.metadata : {}
    if (typeof meta.kettu_id === 'string') byId[meta.kettu_id] = doc
  }
  return byId
}

/**
 * Semantic search over everything in the layer's namespace. Kettu entries come back with their
 * full text; documents other apps saved come back read-only with the passage that matched.
 * @param {SupermemoryConfig} cfg
 * @param {string} namespace
 * @param {PluginMemoryScope} scope
 * @param {string} query
 * @param {number} offset
 * @param {number} size
 * @returns {Promise<PluginMemoryBackendListResult>}
 */
async function searchEntries(cfg, namespace, scope, query, offset, size) {
  const limit = Math.min(MAX_SEARCH_RESULTS, Math.max(30, (offset + size) * 3))
  const parsed = await smJson(cfg, 'POST', nsPath(namespace, '/search'), {
    body: { query, searchMode: 'hybrid', limit, include: { documents: true } },
    allowMissing: true,
  })
  const results = parsed && Array.isArray(parsed.results) ? parsed.results : []

  /** @type {Array<{ kettuId: string | null; meta: Record<string, unknown>; doc: Record<string, unknown> | null; chunk: string; memory: string; system: unknown }>} */
  const hits = []
  /** @type {Record<string, (typeof hits)[number]>} */
  const byKey = Object.create(null)
  for (const result of results) {
    if (!isObject(result)) continue
    const included = isObject(result.included) && isObject(result.included.document) ? result.included.document : null
    const resultMeta = isObject(result.metadata) ? result.metadata : {}
    const docMeta = included && isObject(included.metadata) ? included.metadata : {}
    const meta = isKettuDocument(resultMeta) ? resultMeta : isKettuDocument(docMeta) ? docMeta : null
    /** @type {string} */
    let key
    if (meta) {
      if (!belongsToScope(meta, scope)) continue
      key = 'k:' + String(meta.kettu_id)
    } else if (included && typeof included.id === 'string' && isValidEntryId(included.id.trim())) {
      key = 'e:' + included.id.trim()
    } else {
      continue
    }
    const hit = byKey[key] || {
      kettuId: meta ? String(meta.kettu_id) : null,
      meta: meta || docMeta,
      doc: included,
      chunk: '',
      memory: '',
      system: result.system,
    }
    if (!byKey[key]) {
      byKey[key] = hit
      hits.push(hit)
    }
    // The source passage that matched reads better than a fact learned from it.
    if (!hit.chunk && typeof result.chunk === 'string') hit.chunk = result.chunk
    if (!hit.memory && typeof result.memory === 'string') hit.memory = result.memory
  }

  const pageHits = hits.slice(offset, offset + size)
  const kettuIds = pageHits.map((hit) => hit.kettuId).filter((id) => id !== null)
  /** @type {Record<string, Record<string, unknown>> | null} */
  let full = null
  if (kettuIds.length > 0) {
    try {
      full = await fetchKettuDocuments(cfg, namespace, scope, kettuIds)
    } catch {
      // The matched passages stand in for the full text, and the entries come back read-only.
      full = null
    }
  }

  /** @type {PluginMemoryEntry[]} */
  const items = []
  let gone = 0
  for (const hit of pageHits) {
    /** @type {PluginMemoryEntry | null} */
    let entry = null
    if (hit.kettuId !== null) {
      if (full) {
        const doc = full[hit.kettuId]
        // Not in the namespace any more: the search index has not caught up with a delete.
        if (!doc) {
          gone++
          continue
        }
        entry = decodeDocument(cfg, namespace, scope, doc)
      } else {
        entry = decodeDocument(cfg, namespace, scope, { metadata: hit.meta, system: hit.system }, hit.chunk || hit.memory)
      }
    } else if (hit.doc) {
      entry = decodeDocument(cfg, namespace, scope, hit.doc, hit.chunk || hit.memory)
    }
    if (entry) items.push(entry)
  }
  return { items, hasMore: offset + pageHits.length < hits.length, total: hits.length - gone, mode: 'semantic' }
}

/**
 * `memory.list`: semantic search with a query, else the newest entries.
 * @param {PluginMemoryBackendListRequest} req
 * @returns {Promise<PluginMemoryBackendListResult>}
 */
async function handleList(req) {
  const cfg = await readConfig()
  const scope = normalizeScope(req && req.scope)
  const offset =
    req && typeof req.offset === 'number' && Number.isFinite(req.offset) && req.offset > 0 ? Math.floor(req.offset) : 0
  const limit =
    req && typeof req.limit === 'number' && Number.isFinite(req.limit) && req.limit >= 1
      ? Math.min(MAX_LIST_LIMIT, Math.floor(req.limit))
      : LIST_PAGE_SIZE
  const query = req && typeof req.query === 'string' ? safeSlice(req.query.trim(), MAX_QUERY_CHARS) : ''
  const size = Math.min(limit, LIST_PAGE_SIZE)
  const namespace = await namespaceFor(cfg, scope)
  if (query) return searchEntries(cfg, namespace, scope, query, offset, size)
  return listEntries(cfg, namespace, scope, offset, size)
}

/**
 * `memory.get`: one entry by id, or null when this layer has none.
 * @param {PluginMemoryBackendGetRequest} req
 * @returns {Promise<PluginMemoryEntry | null>}
 */
async function handleGet(req) {
  const cfg = await readConfig()
  const scope = normalizeScope(req && req.scope)
  const id = validateMemoryId(req && req.id)
  const namespace = await namespaceFor(cfg, scope)
  const doc = await getDocument(cfg, namespace, id)
  return doc ? decodeDocument(cfg, namespace, scope, doc) : null
}

/**
 * @param {unknown} err
 * @param {SupermemoryConfig | null} cfg
 * @returns {{ ok: false; code: PluginMemoryErrorCode; message: string }}
 */
function writeFailure(err, cfg) {
  const e = toSupermemoryError(err, cfg ? cfg.apiKey : null)
  return {
    ok: false,
    code: e.code,
    message: safeSlice(e.rawMessage, MAX_ERROR_MESSAGE_CHARS) || 'The supermemory request failed.',
  }
}

const READ_ONLY_MESSAGE =
  'Another app saved this document in supermemory, so Kettu shows it read-only. Change it where it was saved.'

/**
 * `memory.create`: saves a new entry as a supermemory document.
 * @param {PluginMemoryBackendCreateRequest} req
 * @returns {Promise<PluginMemoryBackendWriteResult>}
 */
async function handleCreate(req) {
  /** @type {SupermemoryConfig | null} */
  let cfg = null
  try {
    cfg = await readConfig()
    const scope = normalizeScope(req && req.scope)
    const draft = validateDraft(req && req.draft)
    const source = normalizeSource(req && req.source)
    const namespace = await namespaceFor(cfg, scope)
    const id = ENTRY_ID_PREFIX + String(await kettu.call('random.bytes', ENTRY_ID_RANDOM_BYTES)).toLowerCase()
    if (!isValidEntryId(id)) throw new SupermemoryError('failed', 'Kettu could not make an entry id.')
    const now = Date.now()
    const content = encodeContent(draft)
    await smJson(cfg, 'POST', nsPath(namespace, '/document'), {
      body: { id, ...writeBody(content, buildMetadata(id, scope, draft, source, now, now), scope) },
    })
    rememberWrite(cfg, namespace, id, content, now)
    return { ok: true, entry: { id, ...draft, createdAt: now, updatedAt: now, source } }
  } catch (err) {
    return writeFailure(err, cfg)
  }
}

/**
 * `memory.update`: replaces an entry's text and fields, keeping its id and creation time.
 * @param {PluginMemoryBackendUpdateRequest} req
 * @returns {Promise<PluginMemoryBackendWriteResult>}
 */
async function handleUpdate(req) {
  /** @type {SupermemoryConfig | null} */
  let cfg = null
  try {
    cfg = await readConfig()
    const scope = normalizeScope(req && req.scope)
    const id = validateMemoryId(req && req.id)
    const draft = validateDraft(req && req.draft)
    const source = normalizeSource(req && req.source)
    const namespace = await namespaceFor(cfg, scope)
    const doc = await getDocument(cfg, namespace, id)
    const meta = doc && isObject(doc.metadata) ? doc.metadata : {}
    if (!doc || (isKettuDocument(meta) && !belongsToScope(meta, scope))) {
      return { ok: false, code: 'not_found', message: 'This layer has no memory with the id ' + id + '.' }
    }
    if (!isKettuDocument(meta)) return { ok: false, code: 'read_only', message: READ_ONLY_MESSAGE }
    const system = isObject(doc.system) ? doc.system : {}
    const createdAt = timestampOf(meta.kettu_created_at, system.createdAt, Date.now())
    // Newer than the version it replaces even when this machine's clock runs behind the one that
    // wrote that version, so every machine takes the edit as new.
    const previous = timestampOf(meta.kettu_updated_at, system.updatedAt, createdAt)
    const now = Math.max(Date.now(), createdAt, previous + 1)
    const content = encodeContent(draft)
    const docId = typeof doc.id === 'string' && doc.id ? doc.id : id
    await smJson(cfg, 'PATCH', nsPath(namespace, '/document/' + pathSegment(docId)), {
      body: writeBody(content, buildMetadata(id, scope, draft, source, createdAt, now), scope),
    })
    rememberWrite(cfg, namespace, id, content, now)
    return { ok: true, entry: { id, ...draft, createdAt, updatedAt: now, source } }
  } catch (err) {
    return writeFailure(err, cfg)
  }
}

/**
 * `memory.delete`: deletes an entry and what supermemory learned from it.
 * @param {PluginMemoryBackendDeleteRequest} req
 * @returns {Promise<PluginMemoryBackendDeleteResult>}
 */
async function handleDelete(req) {
  /** @type {SupermemoryConfig | null} */
  let cfg = null
  try {
    cfg = await readConfig()
    const scope = normalizeScope(req && req.scope)
    const id = validateMemoryId(req && req.id)
    const namespace = await namespaceFor(cfg, scope)
    const doc = await getDocument(cfg, namespace, id)
    const meta = doc && isObject(doc.metadata) ? doc.metadata : {}
    if (!doc || (isKettuDocument(meta) && !belongsToScope(meta, scope))) return { ok: true, deleted: false }
    if (!isKettuDocument(meta)) return { ok: false, code: 'read_only', message: READ_ONLY_MESSAGE }
    const docId = typeof doc.id === 'string' && doc.id ? doc.id : id
    const parsed = await smJson(cfg, 'DELETE', nsPath(namespace, '/document'), { body: { ids: [docId] } })
    recentWrites.delete(recentKey(cfg, namespace, id))
    if (parsed && typeof parsed.count === 'number' && parsed.count > 0) return { ok: true, deleted: true }
    const errors = parsed && Array.isArray(parsed.errors) ? parsed.errors : []
    const first = errors.find(isObject)
    const reason = first && typeof first.error === 'string' ? redactSecret(first.error, cfg.apiKey) : ''
    if (!reason || /not found/i.test(reason)) return { ok: true, deleted: false }
    return {
      ok: false,
      code: 'failed',
      message: safeSlice('supermemory could not delete this memory: ' + reason, MAX_ERROR_MESSAGE_CHARS),
    }
  } catch (err) {
    return writeFailure(err, cfg)
  }
}

// ---------------------------------------------------------------------------
// Status page and connection test
// ---------------------------------------------------------------------------

/**
 * @param {string} [hintLocale]
 * @returns {Promise<boolean>}
 */
async function isChineseLocale(hintLocale) {
  if (hintLocale) return String(hintLocale).toLowerCase().startsWith('zh')
  try {
    return String((await kettu.call('app.locale')) || '').toLowerCase().startsWith('zh')
  } catch {
    return false
  }
}

/**
 * Checks the connection and puts the result on the plugin's status line.
 * @param {string} [hintLocale]
 * @returns {Promise<{ ok: boolean; message: string }>}
 */
async function runConnectionTest(hintLocale) {
  const zh = await isChineseLocale(hintLocale)
  const started = Date.now()
  const status = await handleGetStatus()
  const elapsed = Date.now() - started
  /** @type {string} */
  let summary
  if (status.healthy) {
    const counts = status.counts || {}
    const total = (counts.global || 0) + (counts.project || 0) + (counts.bot || 0)
    summary = zh
      ? '连接成功（' + elapsed + ' ms）· 共 ' + total + ' 个文档'
      : 'Connected (' + elapsed + ' ms), ' + documentCount(total)
  } else {
    const reason = status.summary || (zh ? '未知错误' : 'Unknown error')
    summary = (zh ? '连接失败：' : 'Connection failed: ') + reason
  }
  lastCheckResult = { ok: status.healthy, at: Date.now(), summary }
  try {
    await kettu.call('status.set', safeSlice(summary, 120))
  } catch {
    // The status line is a convenience.
  }
  return { ok: status.healthy, message: summary }
}

/**
 * The plugin's status page.
 * @param {string} [hintLocale]
 * @returns {Promise<DetailViewData>}
 */
async function renderStatusView(hintLocale) {
  const zh = await isChineseLocale(hintLocale)
  const endpointRaw = String((await kettu.call('settings.get', 'endpoint')) || DEFAULT_ENDPOINT).trim()
  const namespaceRaw = String((await kettu.call('settings.get', 'namespace')) || DEFAULT_NAMESPACE).trim()
  const contextLimit = String((await kettu.call('settings.get', 'contextLimit')) || String(DEFAULT_CONTEXT_LIMIT)).trim()
  const hasApiKey = Boolean(await kettu.call('settings.secret', 'apiKey'))

  let endpointDisplay = endpointRaw
  let isCloud = false
  let endpointValid = false
  try {
    const parsed = parseEndpointUrl(endpointRaw)
    endpointDisplay = parsed.origin + parsed.basePath
    isCloud = parsed.isCloud
    endpointValid = true
  } catch {
    endpointDisplay = endpointRaw + (zh ? '（地址格式无效）' : ' (invalid URL)')
  }
  const namespaceValid = NAMESPACE_RE.test(namespaceRaw)
  const readyToTest = endpointValid && namespaceValid && (!isCloud || hasApiKey)

  /** @type {Array<{ label: string; value: string; mono?: boolean }>} */
  const fields = [
    { label: zh ? 'API 地址' : 'API URL', value: endpointDisplay, mono: true },
    {
      label: zh ? '部署方式' : 'Mode',
      value: isCloud ? (zh ? 'supermemory 云端' : 'supermemory cloud') : zh ? '自托管 supermemory' : 'Self-hosted supermemory',
    },
    {
      label: 'API Key',
      value: hasApiKey
        ? zh
          ? '已配置（加密保存在系统钥匙串中）'
          : 'Set (stored in your system keychain)'
        : isCloud
          ? zh
            ? '未配置（云端 API 必填）'
            : 'Missing (the cloud API needs one)'
          : zh
            ? '未配置（自托管时可选）'
            : 'Not set (optional when self-hosted)',
    },
    {
      label: zh ? '命名空间' : 'Namespace',
      value: namespaceValid ? namespaceRaw : namespaceRaw + (zh ? '（格式无效）' : ' (invalid)'),
      mono: true,
    },
    {
      label: zh ? '会话上下文上限' : 'Session context limit',
      value: zh ? contextLimit + ' 条' : contextLimit + ' entries',
    },
  ]

  /** @type {ViewBadge[]} */
  const badges = []
  if (lastCheckResult) {
    badges.push({
      text: lastCheckResult.ok ? (zh ? '已连通' : 'Connected') : zh ? '连接异常' : 'Error',
      tone: lastCheckResult.ok ? 'success' : 'danger',
    })
    fields.push({ label: zh ? '最近检测' : 'Last check', value: safeSlice(lastCheckResult.summary, 500) })
  } else if (readyToTest) {
    badges.push({ text: zh ? '待测试' : 'Ready to test', tone: 'info' })
  } else {
    badges.push({ text: zh ? '待配置' : 'Needs setup', tone: 'warning' })
  }

  const ns = namespaceValid ? namespaceRaw : DEFAULT_NAMESPACE
  const body = zh
    ? [
        '### 每一层对应的命名空间',
        '',
        '| Kettu 记忆层 | supermemory 命名空间 | 说明 |',
        '| --- | --- | --- |',
        '| 全局记忆 | `' + ns + '` | 使用同一命名空间的其他 supermemory 应用也能读到 |',
        '| 项目记忆 | `' + ns + ':p:<项目键的哈希>` | 每个项目一个，各台电脑相同，不发送本机路径 |',
        '| Bot 记忆 | `' + ns + ':b:<Bot ID 的哈希>` | 每个 Bot 一个 |',
        '',
        '新会话开始时，Kettu 会带上 supermemory 从该层提炼出的要点和最近的条目。其他应用存入同一命名空间的文档会以只读方式出现。',
        '',
        '测试通过后，前往 **设置 › 记忆**，为需要的记忆层选择 **supermemory**。',
      ].join('\n')
    : [
        '### Where each layer lives',
        '',
        '| Kettu layer | supermemory namespace | Notes |',
        '| --- | --- | --- |',
        '| Global | `' + ns + '` | Other supermemory apps that use this namespace read it too |',
        '| Project | `' + ns + ':p:<hash of the project key>` | One per project, the same on every machine; no local path is sent |',
        '| Bot | `' + ns + ':b:<hash of the Bot ID>` | One per Bot |',
        '',
        'A new session starts with what supermemory learned from the layer and its newest entries. Documents other apps saved in the same namespace show up read-only.',
        '',
        'After the test passes, open **Settings > Memory** and choose **supermemory** for the layers you want.',
      ].join('\n')

  return {
    title: 'supermemory',
    subtitle: zh
      ? '提供语义搜索，并由 supermemory 从每一层的记忆中提炼要点概要。支持云端或自托管。'
      : "Semantic search, plus a profile supermemory learns from each layer's memories. Cloud or self-hosted.",
    icon: 'database',
    badges,
    fields,
    body,
    actions: [{ id: 'test', label: zh ? '测试连接' : 'Test connection', icon: 'check' }],
  }
}

// ---------------------------------------------------------------------------
// Listeners
// ---------------------------------------------------------------------------

kettu.on('memory.getStatus', () => handleGetStatus())
kettu.on('memory.getSessionContext', (req) => handleGetSessionContext(req))
kettu.on('memory.list', (req) => handleList(req))
kettu.on('memory.get', (req) => handleGet(req))
kettu.on('memory.create', (req) => handleCreate(req))
kettu.on('memory.update', (req) => handleUpdate(req))
kettu.on('memory.delete', (req) => handleDelete(req))

kettu.on('view.data', async ({ view, locale }) => {
  if (view !== 'status') return
  return renderStatusView(locale)
})

kettu.on('view.action', async ({ view, action, locale }) => {
  if (view !== 'status' || action !== 'test') return
  const result = await runConnectionTest(locale)
  return result.ok ? { notice: result.message } : { error: result.message }
})

kettu.on('action.run', async ({ action, locale }) => {
  if (action !== 'test') return
  const result = await runConnectionTest(locale)
  return result.ok ? { notice: result.message } : { error: result.message }
})

kettu.on('settings.changed', () => {
  lastCheckResult = null
  recentWrites.clear()
})
