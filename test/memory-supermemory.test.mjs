import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { loadPlugin } from '../test-support/harness.mjs'

const VALID_ID_RE = /^[A-Za-z0-9._:/-]{1,128}$/
const API = 'https://api.supermemory.ai'
const KEY = 'sm_test_9f3c2a71d4e8b605'

const hash32 = (value) => createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 32)

/**
 * An in-memory supermemory v5 API for the routes the plugin uses. Like the real service it keeps
 * every namespace apart (a document id resolves only inside its namespace), checks the namespace
 * name, the bearer key, the metadata value types and the list and search options, and returns the
 * v5 response shapes. A namespace's profile is made from the documents in it, so a test can see
 * which namespace a profile came from.
 *
 * A document keeps the text it was last given and the text last published from it, which reads
 * and lists return (null before the first publication, as the API documents for list).
 *
 * Options: `publishLag` holds every write unpublished until `publishAll()`, like documents that are
 * still processing; `missingNamespace404` answers 404 for a namespace that holds nothing yet;
 * `base` serves another base URL (a self-hosted server); `requireAuth: false` takes no key;
 * `chunkChars` cuts the passages search returns to that many characters, as supermemory returns
 * one chunk of a long document.
 */
function createFakeSupermemory(opts = {}) {
  const apiKey = opts.apiKey ?? KEY
  const publishLag = opts.publishLag ?? false
  const missingNamespace404 = opts.missingNamespace404 ?? false
  const base = new URL(opts.base ?? API)
  const basePath = base.pathname.replace(/\/+$/, '')
  const requireAuth = opts.requireAuth ?? true
  const chunkChars = opts.chunkChars ?? Infinity
  /** @type {Map<string, Map<string, any>>} */
  const spaces = new Map()
  /** @type {Map<string, { static: string[]; dynamic: string[] }>} */
  const profileOverrides = new Map()
  /** @type {Array<(req: any) => any>} */
  const interceptors = []
  let clock = Date.UTC(2026, 11, 21, 9, 0, 0)
  let seq = 0
  const tick = () => new Date((clock += 1000)).toISOString()

  const space = (ns) => {
    if (!spaces.has(ns)) spaces.set(ns, new Map())
    return spaces.get(ns)
  }
  const error = (status, message, details) => ({ status, body: { error: message, details: details ?? message } })
  const invalid = (path) => ({
    status: 400,
    body: { success: false, error: [{ message: 'Invalid input', path }], data: {} },
  })

  function validMetadata(metadata) {
    if (metadata === undefined) return true
    if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) return false
    return Object.values(metadata).every(
      (v) =>
        typeof v === 'string' ||
        typeof v === 'number' ||
        typeof v === 'boolean' ||
        (Array.isArray(v) && v.every((s) => typeof s === 'string')),
    )
  }

  // The API takes up to 1500 characters of context to guide memory extraction.
  function validSupportingContext(context) {
    return context === undefined || (typeof context === 'string' && context.length <= 1500)
  }

  function matchesFilter(meta, filter) {
    if (!filter) return true
    if (filter.operator === 'and') return filter.operands.every((f) => matchesFilter(meta, f))
    if (filter.operator === 'or') return filter.operands.some((f) => matchesFilter(meta, f))
    const value = meta[filter.field]
    if (filter.operator === 'eq') return value === filter.value
    if (filter.operator === 'neq') return value !== filter.value
    throw new Error(`fake supermemory: unsupported filter operator ${filter.operator}`)
  }

  function validFilter(filter, depth = 0) {
    if (filter === undefined) return true
    if (depth > 5 || typeof filter !== 'object' || filter === null) return false
    if (filter.operator === 'and' || filter.operator === 'or') {
      return (
        Array.isArray(filter.operands) &&
        filter.operands.length >= 1 &&
        filter.operands.length <= 200 &&
        filter.operands.every((f) => validFilter(f, depth + 1))
      )
    }
    return typeof filter.field === 'string' && /^[a-zA-Z0-9_.-]+$/.test(filter.field)
  }

  const docView = (doc, withContent) => ({
    id: doc.id,
    title: doc.title ?? null,
    type: 'text',
    ...(withContent ? { content: doc.text } : {}),
    summary: doc.summary ?? null,
    metadata: { ...doc.metadata },
    url: null,
    system: {
      status: doc.text === doc.content ? 'done' : 'queued',
      dreamingStatus: doc.text === doc.content ? 'done' : 'dreaming',
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
    },
  })

  const factOf = (doc) => {
    const m = doc.metadata
    if (typeof m.kettu_title === 'string') {
      return m.kettu_description ? `${m.kettu_title}: ${m.kettu_description}` : m.kettu_title
    }
    return (doc.text ?? doc.content).split('\n')[0]
  }

  function addDocument(ns, body, extra = {}) {
    const docs = space(ns)
    const id = body.id ?? `doc${String(++seq).padStart(5, '0')}`
    const now = tick()
    const existing = docs.get(id)
    if (existing) {
      existing.content = `${existing.content}\n\n${body.content}`
      existing.updatedAt = now
      if (!publishLag) existing.text = existing.content
      return existing
    }
    const doc = {
      id,
      content: body.content,
      text: publishLag ? null : body.content,
      metadata: { ...(body.metadata ?? {}) },
      createdAt: now,
      updatedAt: now,
      dreaming: body.dreaming ?? 'dynamic',
      ...extra,
    }
    docs.set(id, doc)
    return doc
  }

  function fetch(req) {
    for (const intercept of interceptors) {
      const answer = intercept(req)
      if (answer) return answer
    }
    if (requireAuth && req.headers['authorization'] !== `Bearer ${apiKey}`) {
      return error(401, 'Unauthorized', 'Invalid API key')
    }
    const url = new URL(req.url)
    if (url.origin !== base.origin || !url.pathname.startsWith(basePath + '/')) return error(404, 'Not found')
    url.pathname = url.pathname.slice(basePath.length)
    const body = req.body ?? {}

    if (req.method === 'GET' && url.pathname === '/namespaces') {
      const q = url.searchParams.get('q') ?? ''
      const page = Number(url.searchParams.get('page') ?? '1')
      const limit = Number(url.searchParams.get('limit') ?? '10')
      if (!(limit >= 1 && limit <= 100)) return invalid(['limit'])
      const all = [...spaces.entries()]
        .filter(([name, docs]) => docs.size > 0 && name.includes(q))
        .map(([name, docs]) => ({
          id: `ns_${hash32(name).slice(0, 12)}`,
          namespace: name,
          documentCount: docs.size,
          memoryCount: docs.size,
          description: null,
          system: { createdAt: '2026-12-21T09:00:00.000Z', updatedAt: '2026-12-21T09:00:00.000Z' },
        }))
      const start = (page - 1) * limit
      const slice = all.slice(start, start + limit)
      return {
        status: 200,
        body: {
          namespaces: slice,
          pagination: {
            currentPage: page,
            limit,
            totalItems: all.length,
            totalPages: Math.max(1, Math.ceil(all.length / limit)),
          },
        },
      }
    }

    const match = /^\/ns\/([^/]+)\/(document|search|profile|list\/documents)(?:\/([^/]+))?$/.exec(url.pathname)
    if (!match) return error(404, 'Not found', `No route for ${req.method} ${url.pathname}`)
    const ns = decodeURIComponent(match[1])
    if (!/^[a-zA-Z0-9_:-]+$/.test(ns) || ns.length > 100) return invalid(['namespace'])
    const route = match[2]
    const docId = match[3] === undefined ? undefined : decodeURIComponent(match[3])
    const known = spaces.has(ns) && spaces.get(ns).size > 0

    if (route === 'document' && req.method === 'POST' && docId === undefined) {
      const allowed = ['content', 'id', 'supportingContext', 'metadata', 'group', 'date', 'taskType', 'dreaming']
      if (Object.keys(body).some((k) => !allowed.includes(k))) return invalid(['body'])
      if (typeof body.content !== 'string' || body.content === '') return invalid(['content'])
      if (body.id !== undefined && (typeof body.id !== 'string' || body.id.length < 1 || body.id.length > 255)) {
        return invalid(['id'])
      }
      if (!validMetadata(body.metadata)) return invalid(['metadata'])
      if (!validSupportingContext(body.supportingContext)) return invalid(['supportingContext'])
      if (body.dreaming !== undefined && !['dynamic', 'instant'].includes(body.dreaming)) return invalid(['dreaming'])
      const doc = addDocument(ns, body)
      return { status: 200, body: { id: doc.id, status: 'queued' } }
    }

    if (route === 'document' && req.method === 'GET' && docId !== undefined) {
      const doc = spaces.get(ns)?.get(docId)
      if (!doc) return error(404, 'Not found', 'Document not found')
      return { status: 200, body: docView(doc, true) }
    }

    if (route === 'document' && req.method === 'PATCH' && docId !== undefined) {
      const doc = spaces.get(ns)?.get(docId)
      if (!doc) return error(404, 'Not found', 'Document not found')
      if (doc.busy) return error(409, 'Conflict', 'Namespace is busy')
      const allowed = ['content', 'supportingContext', 'metadata', 'group', 'date', 'taskType', 'dreaming']
      if (Object.keys(body).some((k) => !allowed.includes(k))) return invalid(['body'])
      if (!validMetadata(body.metadata)) return invalid(['metadata'])
      if (!validSupportingContext(body.supportingContext)) return invalid(['supportingContext'])
      if (body.content !== undefined) {
        doc.content = body.content
        if (!publishLag) doc.text = body.content
      }
      // Metadata keys merge, so a key the plugin leaves out keeps its old value.
      if (body.metadata) Object.assign(doc.metadata, body.metadata)
      doc.updatedAt = tick()
      return { status: 200, body: { id: doc.id, status: 'queued' } }
    }

    if (route === 'document' && req.method === 'DELETE' && docId === undefined) {
      if (!Array.isArray(body.ids) || body.ids.length < 1 || body.ids.length > 100) return invalid(['ids'])
      let count = 0
      const errors = []
      for (const id of body.ids) {
        if (spaces.get(ns)?.delete(id)) count++
        else errors.push({ id, error: 'Document not found' })
      }
      return { status: 200, body: { count, errors } }
    }

    if (route === 'list/documents' && req.method === 'POST') {
      if (missingNamespace404 && !known) return error(404, 'Not found', 'Namespace not found')
      if (Object.keys(body).some((k) => !['filter', 'include'].includes(k))) return invalid(['body'])
      if (!validFilter(body.filter)) return invalid(['filter'])
      const include = body.include ?? {}
      if (Object.keys(include).some((k) => !['content', 'memoryCount', 'forgotten'].includes(k))) {
        return invalid(['include'])
      }
      const page = Number(url.searchParams.get('page') ?? '1')
      const limit = Number(url.searchParams.get('limit') ?? '10')
      const sort = url.searchParams.get('sort') ?? 'createdAt'
      const order = url.searchParams.get('order') ?? 'desc'
      if (!(limit >= 1 && limit <= 100) || !(page >= 1)) return invalid(['limit'])
      if (!['createdAt', 'updatedAt'].includes(sort) || !['asc', 'desc'].includes(order)) return invalid(['sort'])
      const all = [...(spaces.get(ns)?.values() ?? [])]
        .filter((doc) => matchesFilter(doc.metadata, body.filter))
        .sort((a, b) => (order === 'desc' ? -1 : 1) * (a[sort] < b[sort] ? -1 : a[sort] > b[sort] ? 1 : 0))
      const start = (page - 1) * limit
      const slice = all.slice(start, start + limit)
      return {
        status: 200,
        body: {
          documents: slice.map((doc) => docView(doc, include.content === true)),
          chunks: [],
          memories: [],
          pagination: {
            currentPage: page,
            limit,
            totalItems: all.length,
            totalPages: Math.max(1, Math.ceil(all.length / limit)),
            hasMore: start + slice.length < all.length,
            nextCursor: null,
          },
        },
      }
    }

    if (route === 'search' && req.method === 'POST') {
      if (missingNamespace404 && !known) return error(404, 'Not found', 'Namespace not found')
      const allowed = ['query', 'searchMode', 'limit', 'threshold', 'filter', 'include', 'rerank', 'rewriteQuery']
      if (Object.keys(body).some((k) => !allowed.includes(k))) return invalid(['body'])
      if (typeof body.query !== 'string' || body.query === '') return invalid(['query'])
      if (body.limit !== undefined && !(body.limit >= 1 && body.limit <= 100)) return invalid(['limit'])
      if (!validFilter(body.filter)) return invalid(['filter'])
      const tokens = body.query.toLowerCase().split(/\W+/).filter(Boolean)
      const results = []
      for (const doc of spaces.get(ns)?.values() ?? []) {
        if (!matchesFilter(doc.metadata, body.filter)) continue
        const text = `${doc.text ?? ''} ${JSON.stringify(doc.metadata)}`.toLowerCase()
        const hits = tokens.filter((t) => text.includes(t)).length
        if (hits === 0) continue
        const similarity = hits / tokens.length
        const included = body.include?.documents ? { included: { document: docView(doc, false) } } : {}
        const system = { createdAt: doc.createdAt, updatedAt: doc.updatedAt }
        results.push({ id: `mem-${doc.id}`, memory: factOf(doc), metadata: { ...doc.metadata }, similarity, isLatest: true, isInference: false, system, ...included })
        if (doc.text !== null) {
          results.push({ id: `chunk-${doc.id}`, chunk: doc.text.slice(0, chunkChars), metadata: { ...doc.metadata }, similarity: similarity * 0.9, isLatest: true, isInference: false, system, ...included })
        }
      }
      results.sort((a, b) => b.similarity - a.similarity)
      return { status: 200, body: { results: results.slice(0, body.limit ?? 10), searchTime: 7 } }
    }

    if (route === 'profile' && req.method === 'POST') {
      if (missingNamespace404 && !known) return error(404, 'Not found', 'Namespace not found')
      if (Object.keys(body).some((k) => !['filter', 'buckets'].includes(k))) return invalid(['body'])
      const override = profileOverrides.get(ns)
      const facts = override ?? {
        static: [...(spaces.get(ns)?.values() ?? [])].map(factOf),
        dynamic: [],
      }
      const asItems = (list, kind) => list.map((memory, i) => ({ id: `${kind}-${i}`, memory }))
      return {
        status: 200,
        body: { profile: { static: asItems(facts.static, 'st'), dynamic: asItems(facts.dynamic, 'dy') } },
      }
    }

    return error(404, 'Not found', `No route for ${req.method} ${url.pathname}`)
  }

  return {
    apiKey,
    fetch,
    spaces,
    /** Documents in a namespace, in insertion order. */
    docs: (ns) => [...(spaces.get(ns)?.values() ?? [])],
    /** Adds a document the way another app would, without Kettu's metadata. */
    seed: (ns, content, metadata = {}, extra = {}) => addDocument(ns, { content, metadata, id: extra.id }, extra),
    /** Finishes processing: every document's text is published. */
    publishAll() {
      for (const docs of spaces.values()) for (const doc of docs.values()) doc.text = doc.content
    },
    setProfile: (ns, facts) => profileOverrides.set(ns, facts),
    /** Answers matching requests before the fake does; return a reply or undefined. */
    intercept: (fn) => interceptors.push(fn),
  }
}

function setup(options = {}) {
  const sm = options.sm ?? createFakeSupermemory(options.fake)
  const plugin = loadPlugin('memory-supermemory', {
    settings: { endpoint: API, namespace: 'kettu', contextLimit: '20', ...options.settings },
    secrets: { apiKey: sm.apiKey, ...options.secrets },
    fetch: sm.fetch,
    ...(options.locale ? { locale: options.locale } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  })
  return { sm, plugin }
}

const GLOBAL = { layer: 'global' }
const WEB_A = { layer: 'project', projectKey: 'web-3f9a1c2b7e', projectName: 'web' }
const WEB_B = { layer: 'project', projectKey: 'web-7d41e0aa52', projectName: 'web' }
const BOT = { layer: 'bot', botId: 'bot-triage', botName: 'Triage Bot' }
const NOBODY = { agentId: null, sessionId: null }

test('memory-supermemory: create, get, list, update and delete an entry', async () => {
  const { sm, plugin } = setup()

  const created = await plugin.hook('memory.create', {
    scope: GLOBAL,
    draft: {
      title: 'Package manager',
      description: 'Use pnpm, not npm',
      body: 'Install and run scripts with pnpm in every Node repo.\nNever commit package-lock.json.',
    },
    source: { agentId: 'claude-code', sessionId: 'sess-101' },
  })
  assert.equal(created.ok, true)
  const entry = created.entry
  assert.match(entry.id, VALID_ID_RE)
  assert.equal(entry.title, 'Package manager')
  assert.equal(entry.description, 'Use pnpm, not npm')
  assert.equal(entry.body, 'Install and run scripts with pnpm in every Node repo.\nNever commit package-lock.json.')
  assert.deepEqual(entry.source, { agentId: 'claude-code', sessionId: 'sess-101' })
  assert.equal(entry.createdAt, plugin.clock.now)
  assert.equal(entry.updatedAt, plugin.clock.now)

  // One document in the global namespace, sent with the key and processed right away.
  const post = plugin.requests[0]
  assert.equal(post.method, 'POST')
  assert.equal(post.url, `${API}/ns/kettu/document`)
  assert.equal(post.headers['authorization'], `Bearer ${KEY}`)
  assert.equal(post.body.id, entry.id)
  assert.equal(post.body.dreaming, 'instant')
  assert.equal(
    post.body.content,
    'Package manager\nUse pnpm, not npm\n\nInstall and run scripts with pnpm in every Node repo.\nNever commit package-lock.json.',
  )
  assert.equal(post.body.metadata.kettu_id, entry.id)
  assert.equal(post.body.metadata.kettu_layer, 'global')
  assert.equal(post.body.metadata.kettu_title, 'Package manager')
  assert.equal(post.body.metadata.kettu_description, 'Use pnpm, not npm')
  assert.equal(post.body.metadata.kettu_source_agent, 'claude-code')
  assert.equal(post.body.metadata.kettu_source_session, 'sess-101')
  assert.equal(sm.docs('kettu').length, 1)

  assert.deepEqual(await plugin.hook('memory.get', { scope: GLOBAL, id: entry.id }), entry)

  const listed = await plugin.hook('memory.list', { scope: GLOBAL, offset: 0, limit: 20 })
  assert.deepEqual(listed.items, [entry])
  assert.equal(listed.hasMore, false)
  assert.equal(listed.total, 1)

  await plugin.advance(60_000)
  const updated = await plugin.hook('memory.update', {
    scope: GLOBAL,
    id: entry.id,
    draft: { title: 'Package manager', description: 'Use pnpm 10', body: 'pnpm 10 everywhere.' },
    source: NOBODY,
  })
  assert.equal(updated.ok, true)
  assert.equal(updated.entry.id, entry.id)
  assert.equal(updated.entry.body, 'pnpm 10 everywhere.')
  assert.equal(updated.entry.createdAt, entry.createdAt)
  assert.equal(updated.entry.updatedAt, entry.createdAt + 60_000)
  assert.deepEqual(updated.entry.source, NOBODY)
  const patch = plugin.requests.find((r) => r.method === 'PATCH')
  assert.equal(patch.url, `${API}/ns/kettu/document/${entry.id}`)
  assert.equal(patch.body.content, 'Package manager\nUse pnpm 10\n\npnpm 10 everywhere.')
  assert.equal(patch.body.dreaming, 'instant')
  // The new writer replaces the old one even though supermemory merges metadata keys.
  assert.equal(patch.body.metadata.kettu_source_agent, '')
  assert.deepEqual(await plugin.hook('memory.get', { scope: GLOBAL, id: entry.id }), updated.entry)

  assert.deepEqual(await plugin.hook('memory.delete', { scope: GLOBAL, id: entry.id }), { ok: true, deleted: true })
  const del = plugin.requests.find((r) => r.method === 'DELETE')
  assert.equal(del.url, `${API}/ns/kettu/document`)
  assert.deepEqual(del.body, { ids: [entry.id] })
  assert.equal(sm.docs('kettu').length, 0)
  assert.deepEqual(await plugin.emit('memory.get', { scope: GLOBAL, id: entry.id }), [null])
  assert.deepEqual(await plugin.hook('memory.delete', { scope: GLOBAL, id: entry.id }), { ok: true, deleted: false })
})

test('memory-supermemory: global, two projects named "web" and a Bot stay apart, in lists, reads, session context and counts', async () => {
  const { sm, plugin } = setup()
  const create = (scope, draft, source = NOBODY) => plugin.hook('memory.create', { scope, draft, source })

  const g = await create(GLOBAL, { title: 'Package manager', description: 'Use pnpm, not npm', body: 'pnpm everywhere.' })
  const a = await create(WEB_A, { title: 'Deploy target', description: 'Cloudflare Workers via wrangler', body: 'Run pnpm deploy from apps/web.' })
  const b = await create(WEB_B, { title: 'Deploy target', description: 'Vercel, one preview per PR', body: 'The marketing site deploys on Vercel.' })
  const bot = await create(BOT, { title: 'Triage policy', description: 'Label bugs, never close them', body: 'Only maintainers close issues.' })
  assert.ok(g.ok && a.ok && b.ok && bot.ok)

  // Each layer is its own namespace; a project's and a Bot's come from a hash of its key.
  const nsA = `kettu:p:${hash32(WEB_A.projectKey)}`
  const nsB = `kettu:p:${hash32(WEB_B.projectKey)}`
  const nsBot = `kettu:b:${hash32(BOT.botId)}`
  assert.deepEqual(
    plugin.requests.filter((r) => r.method === 'POST').map((r) => r.url),
    [`${API}/ns/kettu/document`, `${API}/ns/${nsA}/document`, `${API}/ns/${nsB}/document`, `${API}/ns/${nsBot}/document`],
  )
  assert.deepEqual(sm.docs(nsA).map((d) => d.metadata.kettu_project_key), [WEB_A.projectKey])
  assert.deepEqual(sm.docs(nsA).map((d) => d.metadata.kettu_project_name), ['web'])
  assert.deepEqual(sm.docs(nsBot).map((d) => [d.metadata.kettu_bot_id, d.metadata.kettu_bot_name]), [['bot-triage', 'Triage Bot']])

  const ids = async (scope) => (await plugin.hook('memory.list', { scope, offset: 0, limit: 50 })).items.map((i) => i.id)
  assert.deepEqual(await ids(GLOBAL), [g.entry.id])
  assert.deepEqual(await ids(WEB_A), [a.entry.id])
  assert.deepEqual(await ids(WEB_B), [b.entry.id])
  assert.deepEqual(await ids(BOT), [bot.entry.id])

  // An id from one layer finds nothing in another.
  assert.deepEqual(await plugin.emit('memory.get', { scope: WEB_B, id: a.entry.id }), [null])
  assert.deepEqual(await plugin.emit('memory.get', { scope: GLOBAL, id: a.entry.id }), [null])
  assert.deepEqual(await plugin.emit('memory.get', { scope: WEB_A, id: bot.entry.id }), [null])
  assert.equal((await plugin.hook('memory.get', { scope: WEB_A, id: a.entry.id })).description, 'Cloudflare Workers via wrangler')

  // A session in one project starts with that project's memory and nothing else.
  const context = (scope) => plugin.hook('memory.getSessionContext', { scope, maxBytes: 4000 })
  const ctxA = await context(WEB_A)
  assert.equal(ctxA.kind, 'text')
  assert.equal(ctxA.total, 1)
  assert.match(ctxA.text, /Cloudflare Workers via wrangler/)
  assert.ok(ctxA.text.includes(`- [${a.entry.id}] Deploy target: Cloudflare Workers via wrangler`))
  for (const other of ['Vercel', 'pnpm, not npm', 'Triage policy']) assert.ok(!ctxA.text.includes(other), other)
  const ctxB = await context(WEB_B)
  assert.match(ctxB.text, /Vercel, one preview per PR/)
  for (const other of ['Cloudflare', 'pnpm, not npm', 'Triage policy']) assert.ok(!ctxB.text.includes(other), other)
  const ctxGlobal = await context(GLOBAL)
  assert.match(ctxGlobal.text, /Use pnpm, not npm/)
  for (const other of ['Deploy target', 'Triage policy']) assert.ok(!ctxGlobal.text.includes(other), other)
  const ctxBot = await context(BOT)
  assert.match(ctxBot.text, /Label bugs, never close them/)
  for (const other of ['Deploy target', 'pnpm, not npm']) assert.ok(!ctxBot.text.includes(other), other)

  // Session context asks the layer's own namespace for its profile and newest entries.
  const contextUrls = plugin.requests.slice(-8).map((r) => r.url.replace(/\?.*$/, ''))
  assert.deepEqual(contextUrls.sort(), [
    `${API}/ns/${nsA}/list/documents`, `${API}/ns/${nsA}/profile`,
    `${API}/ns/${nsB}/list/documents`, `${API}/ns/${nsB}/profile`,
    `${API}/ns/${nsBot}/list/documents`, `${API}/ns/${nsBot}/profile`,
    `${API}/ns/kettu/list/documents`, `${API}/ns/kettu/profile`,
  ].sort())

  const status = await plugin.hook('memory.getStatus', {})
  assert.equal(status.healthy, true)
  assert.deepEqual(status.counts, { global: 1, project: 2, bot: 1 })

  // No local path ever leaves the machine, and one is refused as a project key.
  assert.ok(plugin.requests.every((r) => !String(r.raw ?? '').includes('/Users/') && !r.url.includes('Users')))
  const pathKey = { layer: 'project', projectKey: '/Users/alice/web', projectName: 'web' }
  const refused = await create(pathKey, { title: 'Test', description: '', body: 'Body' })
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'invalid_params')
  await assert.rejects(plugin.emit('memory.list', { scope: pathKey, offset: 0, limit: 10 }), /invalid_params/)
})

test('memory-supermemory: two repos named "web" save different build commands; a second machine that opens one gets only that command', async () => {
  const { sm, plugin: desk } = setup()
  const save = (scope, command) =>
    desk.hook('memory.create', {
      scope,
      draft: { title: 'Build command', description: command, body: `Run ${command} from the repo root.` },
      source: { agentId: 'claude-code', sessionId: 'sess-desk' },
    })
  const a = await save(WEB_A, 'pnpm turbo run build')
  const b = await save(WEB_B, 'make release')
  assert.ok(a.ok && b.ok)

  // Another install with nothing shared but the supermemory account. Its checkout of repo A sits
  // in a folder with another name; the portable project key is the same. This is what reaches the
  // agent before its first tool call: repo A's profile, then repo A's entries, and nothing of B's.
  const laptop = setup({ sm }).plugin
  const repoA = { layer: 'project', projectKey: WEB_A.projectKey, projectName: 'web-checkout' }
  assert.deepEqual(await laptop.hook('memory.getSessionContext', { scope: repoA, maxBytes: 4000 }), {
    kind: 'text',
    total: 1,
    text: [
      'Profile (what supermemory learned from this memory):',
      '- Build command: pnpm turbo run build',
      'Entries:',
      `- [${a.entry.id}] Build command: pnpm turbo run build`,
    ].join('\n'),
  })
  // The profile is read from repo A's namespace alone, so no summary wider than the project can
  // bring repo B's command in, whatever the list and search filters do.
  assert.deepEqual(
    laptop.requests.filter((r) => r.url.endsWith('/profile')).map((r) => r.url),
    [`${API}/ns/kettu:p:${hash32(WEB_A.projectKey)}/profile`],
  )

  const listed = await laptop.hook('memory.list', { scope: repoA, offset: 0, limit: 20 })
  assert.deepEqual(listed.items.map((i) => [i.id, i.body]), [[a.entry.id, 'Run pnpm turbo run build from the repo root.']])
  assert.equal(laptop.storage.size, 0)
})

test('memory-supermemory: entries in a project are saved with a note naming the project, so supermemory learns them as facts about it', async () => {
  const { plugin } = setup()
  const lastWrite = (method) => plugin.requests.filter((r) => r.method === method).at(-1)
  const draft = { title: 'Build command', description: 'pnpm turbo run build', body: 'Run pnpm turbo run build from the repo root.' }
  // In live runs on Dec 21, supermemory kept this build command as a document only, five times out of
  // five. Sent with this note, it became the profile fact "The web project uses pnpm turbo run build".
  const webNote =
    'Notes that coding agents saved in Kettu about the software project "web". Each note is a fact about this project, ' +
    'such as a command to run, a convention, a decision or where something lives. Remember each one as a fact about the project "web".'

  const created = await plugin.hook('memory.create', { scope: WEB_A, draft, source: NOBODY })
  assert.equal(created.ok, true)
  assert.equal(lastWrite('POST').body.supportingContext, webNote)
  await plugin.advance(60_000)
  const edited = await plugin.hook('memory.update', { scope: WEB_A, id: created.entry.id, draft: { ...draft, description: 'pnpm build' }, source: NOBODY })
  assert.equal(edited.ok, true)
  assert.equal(lastWrite('PATCH').body.supportingContext, webNote)

  // A project that comes without a name gets the same note, without the name.
  const unnamed = await plugin.hook('memory.create', { scope: { layer: 'project', projectKey: 'api-91c2e04d' }, draft, source: NOBODY })
  assert.equal(unnamed.ok, true)
  assert.equal(
    lastWrite('POST').body.supportingContext,
    'Notes that coding agents saved in Kettu about one software project. Each note is a fact about this project, ' +
      'such as a command to run, a convention, a decision or where something lives. Remember each one as a fact about this project.',
  )

  // Global and Bot entries are saved as before.
  for (const scope of [GLOBAL, BOT]) {
    assert.equal((await plugin.hook('memory.create', { scope, draft, source: NOBODY })).ok, true)
    assert.equal('supportingContext' in lastWrite('POST').body, false)
  }
})

test('memory-supermemory: search stays inside each project, and an entry tagged for another scope is hidden even inside the namespace', async () => {
  const { sm, plugin } = setup()
  const save = (scope, command) =>
    plugin.hook('memory.create', { scope, draft: { title: 'Build command', description: command, body: `Run ${command} from the repo root.` }, source: NOBODY })
  const a = (await save(WEB_A, 'pnpm turbo run build')).entry
  const b = (await save(WEB_B, 'make release')).entry
  const search = async (scope, query) =>
    (await plugin.hook('memory.list', { scope, query, offset: 0, limit: 20 })).items.map((i) => [i.id, i.description])
  assert.deepEqual(await search(WEB_A, 'build command'), [[a.id, 'pnpm turbo run build']])
  assert.deepEqual(await search(WEB_B, 'build command'), [[b.id, 'make release']])
  assert.deepEqual(await search(GLOBAL, 'build command'), [])

  // An entry tagged for repo B inside repo A's namespace, as another tool or a bad sync could leave
  // it. Repo A never shows it or changes it.
  const nsA = `kettu:p:${hash32(WEB_A.projectKey)}`
  const strayId = 'kt-0123456789abcdef01234567'
  sm.seed(nsA, 'Build command\nmake release\n\nRun make release from the repo root.', {
    kettu_id: strayId,
    kettu_layer: 'project',
    kettu_title: 'Build command',
    kettu_description: 'make release',
    kettu_created_at: 1,
    kettu_updated_at: 1,
    kettu_source_agent: '',
    kettu_source_session: '',
    kettu_project_key: WEB_B.projectKey,
    kettu_project_name: 'web',
  }, { id: strayId })
  const listed = await plugin.hook('memory.list', { scope: WEB_A, offset: 0, limit: 20 })
  assert.deepEqual([listed.items.map((i) => i.id), listed.total], [[a.id], 1])
  assert.deepEqual(await plugin.emit('memory.get', { scope: WEB_A, id: strayId }), [null])
  assert.deepEqual(await search(WEB_A, 'make release'), [])
  const draft = { title: 'Build command', description: 'make', body: 'Run make.' }
  assert.equal((await plugin.hook('memory.update', { scope: WEB_A, id: strayId, draft, source: NOBODY })).code, 'not_found')
  assert.deepEqual(await plugin.hook('memory.delete', { scope: WEB_A, id: strayId }), { ok: true, deleted: false })
  assert.equal(sm.docs(nsA).find((d) => d.id === strayId).metadata.kettu_description, 'make release')

  // The same for a Bot: an entry tagged for another Bot inside this Bot's namespace stays hidden.
  const nsBot = `kettu:b:${hash32(BOT.botId)}`
  const own = (await save(BOT, 'make triage')).entry
  const otherBotId = 'kt-89abcdef0123456789abcdef'
  sm.seed(nsBot, 'Build command\nmake ship\n\nRun make ship from the repo root.', {
    kettu_id: otherBotId,
    kettu_layer: 'bot',
    kettu_title: 'Build command',
    kettu_description: 'make ship',
    kettu_created_at: 1,
    kettu_updated_at: 1,
    kettu_source_agent: '',
    kettu_source_session: '',
    kettu_bot_id: 'bot-release',
    kettu_bot_name: 'Release Bot',
  }, { id: otherBotId })
  const botListed = await plugin.hook('memory.list', { scope: BOT, offset: 0, limit: 20 })
  assert.deepEqual([botListed.items.map((i) => i.id), botListed.total], [[own.id], 1])
  assert.deepEqual(await plugin.emit('memory.get', { scope: BOT, id: otherBotId }), [null])
  assert.deepEqual(await search(BOT, 'build command'), [[own.id, 'make triage']])
})

test('memory-supermemory: a session starts with what supermemory learned, then the newest entries, within the byte budget', async () => {
  const { sm, plugin } = setup()
  /** @type {Array<{ id: string }>} */
  const made = []
  for (const [title, description] of [
    ['Release day', 'Ship on Tuesdays'],
    ['Code review', 'Two approvals before merge'],
    ['Test runner', 'vitest, not jest'],
  ]) {
    const res = await plugin.hook('memory.create', { scope: GLOBAL, draft: { title, description, body: '' }, source: NOBODY })
    made.push(res.entry)
    await plugin.advance(1000)
  }
  sm.setProfile('kettu', { static: ['Prefers pnpm over npm', 'Works in TypeScript'], dynamic: ['Is moving the docs site to Astro'] })
  const context = (maxBytes) => plugin.hook('memory.getSessionContext', { scope: GLOBAL, maxBytes })

  assert.deepEqual(await context(4000), {
    kind: 'text',
    total: 3,
    text: [
      'Profile (what supermemory learned from this memory):',
      '- Prefers pnpm over npm',
      '- Works in TypeScript',
      '- Is moving the docs site to Astro',
      'Entries:',
      `- [${made[2].id}] Test runner: vitest, not jest`,
      `- [${made[1].id}] Code review: Two approvals before merge`,
      `- [${made[0].id}] Release day: Ship on Tuesdays`,
    ].join('\n'),
  })
  // Both calls fit inside Kettu's 1.5 s session deadline, and the list skips the text it doesn't show.
  const lastTwo = plugin.requests.slice(-2)
  const profileReq = lastTwo.find((r) => r.url.includes('/profile'))
  const listReq = lastTwo.find((r) => r.url.includes('/list/documents'))
  assert.ok(listReq.url.endsWith('/ns/kettu/list/documents?page=1&limit=20&sort=updatedAt&order=desc'), listReq.url)
  assert.deepEqual(listReq.body.include, { memoryCount: false })
  assert.ok(profileReq.url.endsWith('/ns/kettu/profile'))
  assert.ok(profileReq.timeoutMs <= 1400 && listReq.timeoutMs <= 1400)

  // 220 bytes: the profile may take half (110) since the entries need more than the rest, so it
  // keeps its heading and two facts (98 bytes); the entries get the other 121 bytes, enough for
  // their heading and the newest entry (70 bytes).
  assert.deepEqual(await context(220), {
    kind: 'text',
    total: 3,
    text: [
      'Profile (what supermemory learned from this memory):',
      '- Prefers pnpm over npm',
      '- Works in TypeScript',
      'Entries:',
      `- [${made[2].id}] Test runner: vitest, not jest`,
    ].join('\n'),
  })

  // When one call fails the other still starts the session; when both fail, Kettu starts without it.
  let failing = ''
  sm.intercept((req) => (failing && req.url.includes(failing) ? { status: 500, body: { error: 'Internal error' } } : undefined))
  failing = '/profile'
  assert.deepEqual(await context(4000), {
    kind: 'text',
    total: 3,
    text: [
      `- [${made[2].id}] Test runner: vitest, not jest`,
      `- [${made[1].id}] Code review: Two approvals before merge`,
      `- [${made[0].id}] Release day: Ship on Tuesdays`,
    ].join('\n'),
  })
  failing = '/list/documents'
  assert.deepEqual(await context(4000), {
    kind: 'text',
    text: [
      'Profile (what supermemory learned from this memory):',
      '- Prefers pnpm over npm',
      '- Works in TypeScript',
      '- Is moving the docs site to Astro',
    ].join('\n'),
  })
  failing = '/ns/kettu/'
  await assert.rejects(plugin.emit('memory.getSessionContext', { scope: GLOBAL, maxBytes: 4000 }), /failed: Internal error/)
})

test('memory-supermemory: a project nobody has saved to yet starts empty, even where supermemory answers 404', async () => {
  const { plugin } = setup({ fake: { missingNamespace404: true } })
  assert.deepEqual(await plugin.hook('memory.getSessionContext', { scope: WEB_A, maxBytes: 4000 }), {
    kind: 'text',
    text: '',
    total: 0,
  })
  assert.deepEqual(await plugin.hook('memory.list', { scope: WEB_A, offset: 0, limit: 20 }), {
    items: [],
    hasMore: false,
    total: 0,
  })
  assert.deepEqual(await plugin.hook('memory.list', { scope: WEB_A, query: 'deploy', offset: 0, limit: 20 }), {
    items: [],
    hasMore: false,
    total: 0,
    mode: 'semantic',
  })
})

test('memory-supermemory: search finds Kettu entries with their full text and other apps\' documents read-only', async () => {
  const { sm, plugin } = setup()
  const create = async (draft) => (await plugin.hook('memory.create', { scope: GLOBAL, draft, source: NOBODY })).entry
  const pm = await create({
    title: 'Package manager',
    description: 'Use pnpm, not npm',
    body: 'Install with pnpm in every repo.\nNever commit package-lock.json.',
  })
  const editor = await create({ title: 'Editor', description: 'Zed with vim keys', body: 'Settings live in dotfiles.' })
  // Another app shares the namespace: a handbook page it saved without Kettu's metadata.
  const handbook = sm.seed('kettu', 'Team handbook\n\nEvery repo is a pnpm workspace.', { source: 'notion' }, {
    title: 'Team handbook',
    summary: 'How the team sets up repos',
  })
  const handbookEntry = {
    id: handbook.id,
    title: 'Team handbook',
    description: 'How the team sets up repos',
    body: 'Team handbook\n\nEvery repo is a pnpm workspace.',
    createdAt: Date.parse(handbook.createdAt),
    updatedAt: Date.parse(handbook.updatedAt),
    readOnly: true,
  }
  const search = (query, offset = 0, limit = 100) => plugin.hook('memory.list', { scope: GLOBAL, query, offset, limit })

  plugin.requests.length = 0
  assert.deepEqual(await search('pnpm'), { items: [pm, handbookEntry], hasMore: false, total: 2, mode: 'semantic' })
  const [searchReq, fullTextReq] = plugin.requests
  assert.equal(searchReq.url, `${API}/ns/kettu/search`)
  assert.deepEqual(searchReq.body, { query: 'pnpm', searchMode: 'hybrid', limit: 60, include: { documents: true } })
  // One more read brings the full text of the Kettu entries on the page.
  assert.ok(fullTextReq.url.startsWith(`${API}/ns/kettu/list/documents?page=1&limit=1&`))
  assert.deepEqual(fullTextReq.body, {
    filter: {
      operator: 'and',
      operands: [
        { field: 'kettu_layer', operator: 'eq', value: 'global' },
        { operator: 'or', operands: [{ field: 'kettu_id', operator: 'eq', value: pm.id }] },
      ],
    },
    include: { content: true, memoryCount: false },
  })
  assert.equal(plugin.requests.length, 2)

  // Pages follow the ranking.
  assert.deepEqual(await search('pnpm', 0, 1), { items: [pm], hasMore: true, total: 2, mode: 'semantic' })
  assert.deepEqual(await search('pnpm', 1, 1), { items: [handbookEntry], hasMore: false, total: 2, mode: 'semantic' })

  // Without the full text the matched passage stands in, and an entry deleted since the search
  // index last caught up stays hidden.
  let fullText = 'ok'
  sm.intercept((req) =>
    fullText === 'down' && req.url.includes('/list/documents') && JSON.stringify(req.body).includes('"or"')
      ? { status: 503, body: { error: 'Service unavailable' } }
      : undefined,
  )
  fullText = 'down'
  assert.deepEqual((await search('pnpm')).items.map((i) => [i.id, i.body]), [
    [pm.id, pm.body],
    [handbook.id, handbookEntry.body],
  ])
  // A machine that did not write the entry has only the passage, kept whole even when it is one line.
  const laptop = setup({ sm }).plugin
  const passageHit = {
    id: 'chunk-passage',
    chunk: 'Never commit package-lock.json.',
    metadata: { ...sm.docs('kettu').find((d) => d.id === pm.id).metadata },
    similarity: 0.9,
    isLatest: true,
    isInference: false,
  }
  sm.intercept((req) =>
    req.url.endsWith('/search') && req.body.query === 'lockfile' ? { status: 200, body: { results: [passageHit], searchTime: 3 } } : undefined,
  )
  const passage = await laptop.hook('memory.list', { scope: GLOBAL, query: 'lockfile', offset: 0, limit: 10 })
  assert.deepEqual(passage.items.map((i) => [i.id, i.title, i.body]), [[pm.id, 'Package manager', 'Never commit package-lock.json.']])
  fullText = 'ok'
  const staleHit = {
    id: 'mem-stale',
    memory: 'Editor: Zed with vim keys',
    metadata: { ...sm.docs('kettu').find((d) => d.id === editor.id).metadata },
    similarity: 0.8,
    isLatest: true,
    isInference: false,
  }
  assert.deepEqual(await plugin.hook('memory.delete', { scope: GLOBAL, id: editor.id }), { ok: true, deleted: true })
  sm.intercept((req) =>
    req.url.endsWith('/search') && req.body.query === 'zed' ? { status: 200, body: { results: [staleHit], searchTime: 3 } } : undefined,
  )
  assert.deepEqual(await search('zed'), { items: [], hasMore: false, total: 0, mode: 'semantic' })
})

test('memory-supermemory: search keeps the full text of long entries over Kettu\'s 256 KB cap, and a passage alone comes back read-only', async () => {
  const { sm, plugin } = setup({ fake: { chunkChars: 300 } })
  // Kettu refuses a response over 256 KB. Chinese takes 3 bytes a character, so a dozen
  // 8,000-character entries do not fit in one.
  let passing = false
  sm.intercept((req) => {
    if (passing) return undefined
    passing = true
    try {
      const res = sm.fetch(req)
      if (Buffer.byteLength(JSON.stringify(res.body)) > 256 * 1024) throw new Error('The response is larger than 256 KB')
      return res
    } finally {
      passing = false
    }
  })
  const body = (i) => String(i).padStart(2, '0') + '部署'.repeat(3999)
  for (let i = 0; i < 12; i++) {
    const res = await plugin.hook('memory.create', { scope: GLOBAL, draft: { title: `Deploy notes ${i}`, description: '', body: body(i) }, source: NOBODY })
    assert.equal(res.ok, true)
  }
  const fresh = setup({ sm }).plugin
  const found = await fresh.hook('memory.list', { scope: GLOBAL, query: 'deploy notes', offset: 0, limit: 20 })
  assert.equal(found.items.length, 12)
  for (const item of found.items) {
    const n = Number(item.title.slice('Deploy notes '.length))
    assert.deepEqual([item.body.length, item.body === body(n), item.readOnly], [8000, true, undefined])
  }

  // When the full text cannot be read, the passage that matched stands in, read-only, so it is never
  // taken for the whole entry and saved over it.
  sm.intercept((req) => (req.url.includes('/list/documents') ? { status: 500, body: { error: 'Internal error' } } : undefined))
  const partial = await fresh.hook('memory.list', { scope: GLOBAL, query: 'deploy notes', offset: 0, limit: 20 })
  assert.equal(partial.items.length, 12)
  for (const item of partial.items) {
    assert.equal(item.readOnly, true)
    assert.ok(item.body.length < 300)
  }
})

test('memory-supermemory: documents other apps saved can be read but not changed or deleted from Kettu', async () => {
  const { sm, plugin } = setup()
  const saved = await plugin.hook('memory.create', {
    scope: GLOBAL,
    draft: { title: 'Package manager', description: 'Use pnpm, not npm', body: 'pnpm everywhere.' },
    source: NOBODY,
  })
  const doc = sm.seed('kettu', '# Onboarding\n\nRead the handbook first, then pair with a teammate for a week.')

  // The list holds Kettu's own entries; search and reads reach everything in the namespace.
  assert.deepEqual((await plugin.hook('memory.list', { scope: GLOBAL, offset: 0, limit: 20 })).items.map((i) => i.id), [saved.entry.id])
  const read = await plugin.hook('memory.get', { scope: GLOBAL, id: doc.id })
  assert.equal(read.title, 'Onboarding')
  assert.equal(read.description, '')
  assert.equal(read.body, '# Onboarding\n\nRead the handbook first, then pair with a teammate for a week.')
  assert.equal(read.readOnly, true)
  assert.equal(read.source, undefined)

  const draft = { title: 'Onboarding', description: '', body: 'Rewritten' }
  const update = await plugin.hook('memory.update', { scope: GLOBAL, id: doc.id, draft, source: NOBODY })
  assert.equal(update.ok, false)
  assert.equal(update.code, 'read_only')
  assert.match(update.message, /Another app saved this document/)
  const del = await plugin.hook('memory.delete', { scope: GLOBAL, id: doc.id })
  assert.equal(del.ok, false)
  assert.equal(del.code, 'read_only')
  assert.equal(sm.docs('kettu').find((d) => d.id === doc.id).content, doc.content)
  assert.ok(!plugin.requests.some((r) => r.method === 'PATCH' || r.method === 'DELETE'))

  // Missing ids: nothing to update, nothing deleted.
  const missing = await plugin.hook('memory.update', { scope: GLOBAL, id: 'kt-missing', draft, source: NOBODY })
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'not_found')
  assert.deepEqual(await plugin.hook('memory.delete', { scope: GLOBAL, id: 'kt-missing' }), { ok: true, deleted: false })
})

test('memory-supermemory: reads right after a write show what was written while supermemory is still processing', async () => {
  const { sm, plugin } = setup({ fake: { publishLag: true } })
  const nsA = `kettu:p:${hash32(WEB_A.projectKey)}`
  const draft = { title: 'Deploy target', description: 'Cloudflare Workers', body: 'Run pnpm deploy.' }
  const created = (await plugin.hook('memory.create', { scope: WEB_A, draft, source: NOBODY })).entry
  assert.equal(sm.docs(nsA)[0].text, null)
  assert.deepEqual(await plugin.hook('memory.get', { scope: WEB_A, id: created.id }), created)
  assert.deepEqual((await plugin.hook('memory.list', { scope: WEB_A, offset: 0, limit: 20 })).items, [created])

  // Another machine has only supermemory to go on: no text until processing ends, so until then the
  // entry is read-only there and an edit cannot save an empty body over it.
  const laptop = setup({ sm }).plugin
  const early = await laptop.hook('memory.get', { scope: WEB_A, id: created.id })
  assert.deepEqual([early.body, early.readOnly], ['', true])
  sm.publishAll()
  const processed = await laptop.hook('memory.get', { scope: WEB_A, id: created.id })
  assert.deepEqual([processed.body, processed.readOnly], ['Run pnpm deploy.', undefined])

  // After an update the last processed text is the old one for a while; this machine shows the new one.
  await plugin.advance(60_000)
  const updated = (
    await plugin.hook('memory.update', { scope: WEB_A, id: created.id, draft: { ...draft, body: 'Run pnpm deploy:prod.' }, source: NOBODY })
  ).entry
  assert.equal(sm.docs(nsA)[0].text, 'Deploy target\nCloudflare Workers\n\nRun pnpm deploy.')
  assert.deepEqual(await plugin.hook('memory.get', { scope: WEB_A, id: created.id }), updated)
  assert.equal((await laptop.hook('memory.get', { scope: WEB_A, id: created.id })).body, 'Run pnpm deploy.')
  sm.publishAll()
  assert.equal((await laptop.hook('memory.get', { scope: WEB_A, id: created.id })).body, 'Run pnpm deploy:prod.')

  // An edit's metadata applies at once and its text once processed, so for a moment another machine
  // has the new title over the old text. The old text's own title and description never leak into
  // the body.
  await plugin.advance(60_000)
  const renamed = { title: 'Deploy command', description: 'Workers, production', body: 'Run pnpm deploy:prod --minify.' }
  await plugin.hook('memory.update', { scope: WEB_A, id: created.id, draft: renamed, source: NOBODY })
  const meanwhile = await laptop.hook('memory.get', { scope: WEB_A, id: created.id })
  assert.deepEqual([meanwhile.title, meanwhile.description, meanwhile.body], ['Deploy command', 'Workers, production', 'Run pnpm deploy:prod.'])
  sm.publishAll()
  assert.equal((await laptop.hook('memory.get', { scope: WEB_A, id: created.id })).body, 'Run pnpm deploy:prod --minify.')

  // The same when the older version had no body: it reads as empty, not as its title.
  await plugin.advance(60_000)
  const note = (await plugin.hook('memory.create', { scope: WEB_A, draft: { title: 'Staging is frozen', description: '', body: '' }, source: NOBODY })).entry
  sm.publishAll()
  await plugin.advance(60_000)
  await plugin.hook('memory.update', { scope: WEB_A, id: note.id, draft: { title: 'Staging is open', description: 'Since Monday', body: '' }, source: NOBODY })
  const noteMeanwhile = await laptop.hook('memory.get', { scope: WEB_A, id: note.id })
  assert.deepEqual([noteMeanwhile.title, noteMeanwhile.body], ['Staging is open', ''])
})

test('memory-supermemory: an edit from a machine whose clock runs behind still replaces the entry on the machine that wrote it', async () => {
  const { sm, plugin: desk } = setup()
  const laptop = setup({ sm, now: desk.clock.now - 60_000 }).plugin
  const draft = { title: 'Package manager', description: 'pnpm', body: 'Use pnpm 9.' }
  const saved = (await desk.hook('memory.create', { scope: GLOBAL, draft, source: NOBODY })).entry
  const edited = (await laptop.hook('memory.update', { scope: GLOBAL, id: saved.id, draft: { ...draft, body: 'Use pnpm 10.' }, source: NOBODY })).entry
  assert.ok(edited.updatedAt > saved.updatedAt)
  assert.equal((await desk.hook('memory.get', { scope: GLOBAL, id: saved.id })).body, 'Use pnpm 10.')
  assert.deepEqual((await desk.hook('memory.list', { scope: GLOBAL, offset: 0, limit: 20 })).items.map((i) => i.body), ['Use pnpm 10.'])

  // A second edit from the laptop moves on again.
  const again = (await laptop.hook('memory.update', { scope: GLOBAL, id: saved.id, draft: { ...draft, body: 'Use pnpm 11.' }, source: NOBODY })).entry
  assert.ok(again.updatedAt > edited.updatedAt)
  assert.equal((await desk.hook('memory.get', { scope: GLOBAL, id: saved.id })).body, 'Use pnpm 11.')
})

test('memory-supermemory: setup problems and supermemory errors come back with Kettu\'s codes, never with the key', async () => {
  const draft = { title: 'Package manager', description: '', body: 'pnpm' }
  const create = (plugin) => plugin.hook('memory.create', { scope: GLOBAL, draft, source: NOBODY })

  // No key for the cloud API: nothing is sent.
  {
    const { plugin } = setup({ secrets: { apiKey: null } })
    const status = await plugin.hook('memory.getStatus', {})
    assert.equal(status.healthy, false)
    assert.equal(status.summary, 'needs_setup: Add your supermemory API key. The cloud API (api.supermemory.ai) needs one.')
    const res = await create(plugin)
    assert.deepEqual([res.ok, res.code], [false, 'needs_setup'])
    await assert.rejects(plugin.emit('memory.list', { scope: GLOBAL, offset: 0, limit: 10 }), /needs_setup/)
    assert.equal(plugin.requests.length, 0)
  }

  // Settings supermemory would refuse.
  for (const [settings, summary] of [
    [{ namespace: 'my space' }, /^needs_setup: The namespace may use only letters, numbers, hyphens and underscores/],
    [{ endpoint: 'https://api.supermemory.ai/?debug=1' }, /^invalid_params: The supermemory API URL must not contain/],
    [{ endpoint: 'https://user:pw@api.supermemory.ai' }, /^invalid_params: The supermemory API URL must not contain a user name/],
    // The key would cross the internet unencrypted.
    [{ endpoint: 'http://api.supermemory.ai' }, /^invalid_params: Use https:\/\/ for supermemory's cloud API\.$/],
  ]) {
    const { plugin } = setup({ settings })
    const status = await plugin.hook('memory.getStatus', {})
    assert.equal(status.healthy, false)
    assert.match(status.summary, summary)
  }

  // A wrong key that the error repeats back is reported without it.
  {
    const wrong = 'sm_wrong_key_7c1e5b'
    const sm = createFakeSupermemory()
    sm.intercept((req) =>
      req.headers.authorization === `Bearer ${wrong}`
        ? { status: 401, body: { error: 'Unauthorized', details: `API key ${wrong} is not valid` } }
        : undefined,
    )
    const { plugin } = setup({ sm, secrets: { apiKey: wrong } })
    const res = await create(plugin)
    assert.deepEqual(res, { ok: false, code: 'auth_failed', message: 'Unauthorized: API key [REDACTED] is not valid' })
    const status = await plugin.hook('memory.getStatus', {})
    assert.equal(status.summary, 'auth_failed: Unauthorized: API key [REDACTED] is not valid')
    await assert.rejects(plugin.emit('memory.get', { scope: GLOBAL, id: 'kt-1' }), (err) => {
      assert.match(err.message, /auth_failed/)
      assert.ok(!err.message.includes(wrong))
      return true
    })
  }

  // HTTP statuses and network failures map to Kettu's codes.
  {
    const { sm, plugin } = setup()
    /** @type {any} */
    let answer = null
    sm.intercept(() => {
      if (answer instanceof Error) throw answer
      return answer ?? undefined
    })
    for (const [status, code] of [
      [402, 'quota_exceeded'],
      [403, 'auth_failed'],
      [429, 'rate_limited'],
      [400, 'invalid_params'],
      [504, 'timeout'],
      [500, 'failed'],
    ]) {
      answer = { status, body: { error: 'Request failed', details: `status ${status}` } }
      assert.deepEqual(await create(plugin), { ok: false, code, message: `Request failed: status ${status}` })
    }
    answer = { status: 400, body: { success: false, error: [{ message: 'Required', path: ['content'] }], data: {} } }
    assert.deepEqual(await create(plugin), { ok: false, code: 'invalid_params', message: 'Required (content)' })
    answer = new Error('Request timed out after 15000 ms')
    assert.deepEqual(await create(plugin), { ok: false, code: 'timeout', message: 'Request timed out after 15000 ms' })
    answer = { status: 200, body: 'not json' }
    const garbled = await create(plugin)
    assert.deepEqual([garbled.ok, garbled.code], [false, 'invalid_response'])
  }

  // A conflict (409: the namespace is busy, for example while it moves) asks to try again later.
  {
    const { sm, plugin } = setup()
    const saved = (await create(plugin)).entry
    sm.docs('kettu')[0].busy = true
    const res = await plugin.hook('memory.update', { scope: GLOBAL, id: saved.id, draft: { ...draft, body: 'pnpm 10' }, source: NOBODY })
    assert.deepEqual(res, {
      ok: false,
      code: 'failed',
      message: 'supermemory reported a conflict in this namespace, so the change was not saved. Try again in a minute. (Conflict: Namespace is busy)',
    })
  }
})

test('memory-supermemory: lists come back 20 entries at a time, and 5 at a time when 20 would be too large for Kettu', async () => {
  const { sm, plugin } = setup()
  for (let i = 0; i < 45; i++) {
    await plugin.hook('memory.create', { scope: GLOBAL, draft: { title: `Note ${i}`, description: '', body: `Body ${i}` }, source: NOBODY })
  }
  const page = (offset, limit = 100) => plugin.hook('memory.list', { scope: GLOBAL, offset, limit })
  const titles = (res) => res.items.map((i) => i.title)
  const notes = (from, to) => Array.from({ length: from - to + 1 }, (_, k) => `Note ${from - k}`)

  const first = await page(0)
  assert.deepEqual(titles(first), notes(44, 25))
  assert.deepEqual([first.hasMore, first.total], [true, 45])
  assert.equal(first.items[0].body, 'Body 44')
  const last = await page(40)
  assert.deepEqual(titles(last), notes(4, 0))
  assert.deepEqual([last.hasMore, last.total], [false, 45])

  // Kettu moves on by the number of entries it got, so every entry comes back once.
  /** @type {string[]} */
  const walked = []
  for (let offset = 0; ; ) {
    const res = await page(offset)
    walked.push(...titles(res))
    offset += res.items.length
    if (!res.hasMore) break
  }
  assert.deepEqual(walked, notes(44, 0))

  // An offset inside a page gets the rest of that page; a smaller limit is kept.
  assert.deepEqual(titles(await page(10)), notes(34, 25))
  assert.deepEqual(titles(await page(0, 3)), notes(44, 42))

  // A response over Kettu's 256 KB cap: the plugin asks again for 5 entries.
  sm.intercept((req) => {
    if (req.url.includes('/list/documents') && req.url.includes('limit=20')) throw new Error('The response is larger than 256 KB')
    return undefined
  })
  const small = await page(0)
  assert.deepEqual(titles(small), notes(44, 40))
  assert.deepEqual([small.hasMore, small.total], [true, 45])
  assert.ok(plugin.requests.at(-1).url.includes('?page=1&limit=5&'))

  // Without a total from supermemory, a full page of 5 still says there is more.
  let passing = false
  sm.intercept((req) => {
    if (passing || !req.url.includes('/list/documents')) return undefined
    passing = true
    try {
      const res = sm.fetch(req)
      delete res.body.pagination.totalItems
      return res
    } finally {
      passing = false
    }
  })
  const untold = await page(0)
  assert.deepEqual(titles(untold), notes(44, 40))
  assert.deepEqual([untold.hasMore, untold.total], [true, undefined])
})

test('memory-supermemory: status page, connection test and settings changes, in English and Chinese', async () => {
  const { sm, plugin } = setup()
  await plugin.hook('memory.create', { scope: GLOBAL, draft: { title: 'A', description: '', body: 'a' }, source: NOBODY })
  await plugin.hook('memory.create', { scope: WEB_A, draft: { title: 'B', description: '', body: 'b' }, source: NOBODY })

  const en = await plugin.hook('view.data', { view: 'status', locale: 'en' })
  assert.equal(en.title, 'supermemory')
  assert.deepEqual(en.badges, [{ text: 'Ready to test', tone: 'info' }])
  assert.deepEqual(en.fields, [
    { label: 'API URL', value: 'https://api.supermemory.ai', mono: true },
    { label: 'Mode', value: 'supermemory cloud' },
    { label: 'API Key', value: 'Set (stored in your system keychain)' },
    { label: 'Namespace', value: 'kettu', mono: true },
    { label: 'Session context limit', value: '20 entries' },
  ])
  assert.ok(en.body.includes('| Project | `kettu:p:<hash of the project key>` |'))
  assert.ok(!en.body.includes(KEY) && !JSON.stringify(en.fields).includes(KEY))

  const run = await plugin.hook('action.run', { action: 'test', locale: 'en' })
  assert.match(run.notice, /^Connected \(\d+ ms\), 2 documents$/)
  assert.equal(plugin.statuses.at(-1), run.notice)
  assert.deepEqual((await plugin.hook('view.data', { view: 'status', locale: 'en' })).badges, [{ text: 'Connected', tone: 'success' }])

  const zh = await plugin.hook('view.data', { view: 'status', locale: 'zh-CN' })
  assert.deepEqual(zh.badges, [{ text: '已连通', tone: 'success' }])
  assert.equal(zh.fields[0].label, 'API 地址')
  assert.ok(zh.body.includes('`kettu:p:<项目键的哈希>`'))
  const viewTest = await plugin.hook('view.action', { view: 'status', action: 'test', locale: 'zh-CN' })
  assert.match(viewTest.notice, /^连接成功（\d+ ms）· 共 2 个文档$/)

  // A key limited to some namespaces may not list them: global memory is counted alone, every
  // document in it, as the namespace list counts them.
  sm.seed('kettu', 'Team handbook\n\nEvery repo is a pnpm workspace.')
  let refusalMs = 0
  sm.intercept((req) => {
    if (!req.url.includes('/namespaces')) return undefined
    plugin.clock.now += refusalMs
    return { status: 403, body: { error: 'Forbidden' } }
  })
  assert.deepEqual(await plugin.hook('memory.getStatus', {}), {
    healthy: true,
    summary: 'Connected to supermemory: 2 documents under the namespace kettu',
    counts: { global: 2 },
  })
  // A slow refusal leaves the count only what is left of the 5 seconds Kettu gives the status page.
  refusalMs = 4000
  assert.deepEqual((await plugin.hook('memory.getStatus', {})).counts, { global: 2 })
  assert.ok(plugin.requests.at(-1).timeoutMs <= 1000, `timeoutMs ${plugin.requests.at(-1).timeoutMs}`)

  await plugin.emit('settings.changed', { key: 'apiKey' })
  plugin.setSecret('apiKey', null)
  assert.deepEqual((await plugin.hook('view.data', { view: 'status', locale: 'en' })).badges, [{ text: 'Needs setup', tone: 'warning' }])
  const failed = await plugin.hook('action.run', { action: 'test', locale: 'en' })
  assert.equal(failed.error, 'Connection failed: needs_setup: Add your supermemory API key. The cloud API (api.supermemory.ai) needs one.')
})

test('memory-supermemory: a self-hosted server under a path works without an API key', async () => {
  const base = 'http://localhost:6767/supermemory'
  const { plugin } = setup({
    fake: { base, requireAuth: false },
    settings: { endpoint: `${base}/` },
    secrets: { apiKey: null },
  })
  const saved = await plugin.hook('memory.create', { scope: GLOBAL, draft: { title: 'A', description: 'b', body: 'c' }, source: NOBODY })
  assert.equal(saved.ok, true)
  assert.equal(plugin.requests[0].url, 'http://localhost:6767/supermemory/ns/kettu/document')
  assert.equal(plugin.requests[0].headers.authorization, undefined)
  assert.deepEqual(await plugin.hook('memory.get', { scope: GLOBAL, id: saved.entry.id }), saved.entry)
  assert.equal((await plugin.hook('memory.getStatus', {})).summary, 'Connected to localhost:6767: 1 document under the namespace kettu')
  const view = await plugin.hook('view.data', { view: 'status', locale: 'en' })
  assert.deepEqual(view.fields.slice(0, 3), [
    { label: 'API URL', value: 'http://localhost:6767/supermemory', mono: true },
    { label: 'Mode', value: 'Self-hosted supermemory' },
    { label: 'API Key', value: 'Not set (optional when self-hosted)' },
  ])
})
