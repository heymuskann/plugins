import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { loadPlugin } from '../test-support/harness.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')
const NAMES = [
  'ntfy',
  'feishu',
  'github',
  'linear',
  'sentry',
  'telegram-bot',
  'feishu-bot',
  'discord-bot',
  'github-bot',
  'custom-bridge',
  'custom-quota',
  'sync-s3',
  'sync-webdav',
  'remote-workspace',
  'memory-mem0',
  'memory-supermemory',
]
const LISTENERS = {
  mentions: 'mention.search',
  links: 'link.card',
  channels: 'channel.notice',
  botChannels: 'botChannel.start',
  views: 'view.data',
  actions: 'action.run',
}

const read = (name) => JSON.parse(readFileSync(path.join(ROOT, name, 'plugin.json'), 'utf8'))
const entryOf = (name) => read(name).extensions['sh.kettu']
const permission = /^(?:sessions\.summary|sessions\.content|sessions\.start|tools|prompt\.attach|requests\.check|requests\.answer|bots\.bridge|network\.custom|kettu\.connector|remote\.hosts|remote\.stream|remote\.forward|desktop\.control|usage\.read|providers\.read|network:(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63})$/
const SETTING_TYPES = new Set(['boolean', 'string', 'select', 'secret', 'url'])
const REQUIRED_SETTING_TYPES = new Set(['string', 'secret', 'url'])
// Marketplace v2 约定的官方插件场景分类映射。
const EXPECTED_CATEGORIES = {
  ntfy: 'notifications',
  feishu: 'notifications',
  github: 'development',
  linear: 'development',
  sentry: 'development',
  'telegram-bot': 'bots',
  'feishu-bot': 'bots',
  'discord-bot': 'bots',
  'github-bot': 'bots',
  'custom-bridge': 'bots',
  'custom-quota': 'productivity',
  'sync-s3': 'productivity',
  'sync-webdav': 'productivity',
  'remote-workspace': 'development',
  'memory-mem0': 'productivity',
  'memory-supermemory': 'productivity',
}
const ALLOWED_CATEGORIES = new Set(['bots', 'development', 'notifications', 'desktop-ui', 'productivity', 'automation'])

test('the folders are the plugins the README lists', () => {
  const folders = readdirSync(ROOT).filter((name) => existsSync(path.join(ROOT, name, 'plugin.json')))
  assert.deepEqual(folders.sort(), [...NAMES].sort())
  for (const file of ['README.md', 'README.zh-CN.md']) {
    const readme = readFileSync(path.join(ROOT, file), 'utf8')
    for (const name of NAMES) assert.ok(readme.includes(`(${name}/README.md)`), `${file}: ${name}`)
    for (const nativeName of ['dynamic-island', 'remote-desktop']) {
      assert.ok(readme.includes(`(${nativeName}/README.md)`), `${file}: ${nativeName}`)
      assert.ok(readme.includes(`(${nativeName}/LICENSE)`), `${file}: ${nativeName} LICENSE`)
    }
    // 确认根目录中英文文档已同步到 Marketplace v2 安装入口路径。
    assert.ok(readme.includes('Marketplace › Discover › Plugins'), `${file}: Marketplace v2 install path`)
  }
})

for (const name of NAMES) {
  test(`${name}: the manifest is the format Kettu reads`, () => {
    const manifest = read(name)
    const entry = manifest.extensions['sh.kettu']
    assert.equal(manifest.$schema, 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json')
    assert.equal(manifest.name, name)
    assert.match(manifest.version, /^1\.\d+\.\d+$/)
    assert.ok(manifest.description.length > 0 && manifest.license === 'MIT')
    assert.ok(
      Array.isArray(manifest.keywords) &&
        manifest.keywords.length > 0 &&
        manifest.keywords.every((word) => typeof word === 'string' && word.trim().length > 0),
      `${name} keywords`,
    )
    assert.deepEqual([entry.format, entry.api, entry.script], [1, 1, './sh.kettu/main.js'])
    assert.match(entry.kettu ?? '', /^>=\d+\.\d+\.\d+\s*\|\|\s*0\.0\.0$/, `${name} kettu version range`)
    // 校验插件声明的 Marketplace v2 场景分类合法且准确。
    assert.ok(ALLOWED_CATEGORIES.has(entry.category), `${name} category ${entry.category}`)
    assert.equal(entry.category, EXPECTED_CATEGORIES[name], `${name} expected category`)
    assert.ok(entry.permissions.every((p) => permission.test(p)), entry.permissions.join())
    // 校验不存在重复权限，也不存在已被同族通配符 `network:*.domain` 严格覆盖的子域名冗余权限。
    assert.equal(new Set(entry.permissions).size, entry.permissions.length, `${name} duplicate permissions`)
    const wildcards = entry.permissions
      .filter((p) => p.startsWith('network:*.'))
      .map((p) => p.slice('network:*.'.length))
    for (const p of entry.permissions) {
      if (!p.startsWith('network:') || p.startsWith('network:*.')) continue
      const host = p.slice('network:'.length)
      assert.ok(
        !wildcards.some((base) => host.endsWith(`.${base}`)),
        `${name}: redundant network permission ${p} already covered by wildcard`,
      )
    }
    for (const text of [entry.title, entry.description]) assert.deepEqual(Object.keys(text).sort(), ['en', 'zh-CN'])
    for (const group of ['views', 'actions', 'mentions', 'channels', 'botChannels']) {
      for (const item of entry[group] ?? []) {
        assert.deepEqual(Object.keys(item.title).sort(), ['en', 'zh-CN'], `${group} ${item.id}`)
        if (item.description) assert.deepEqual(Object.keys(item.description).sort(), ['en', 'zh-CN'])
      }
    }
    if (entry.syncBackend) {
      assert.match(entry.syncBackend.id, /^[a-z][a-z0-9-]{0,39}$/, `${name} syncBackend.id`)
      assert.deepEqual(Object.keys(entry.syncBackend.title).sort(), ['en', 'zh-CN'], `${name} syncBackend.title`)
      if (entry.syncBackend.description) {
        assert.deepEqual(Object.keys(entry.syncBackend.description).sort(), ['en', 'zh-CN'], `${name} syncBackend.description`)
      }
    }
    if (entry.memoryBackend) {
      assert.match(entry.memoryBackend.id, /^[a-z][a-z0-9-]{0,39}$/, `${name} memoryBackend.id`)
      assert.deepEqual(Object.keys(entry.memoryBackend.title).sort(), ['en', 'zh-CN'], `${name} memoryBackend.title`)
      if (entry.memoryBackend.description) {
        assert.deepEqual(
          Object.keys(entry.memoryBackend.description).sort(),
          ['en', 'zh-CN'],
          `${name} memoryBackend.description`,
        )
      }
      const allowedLayers = new Set(['global', 'project', 'bot'])
      assert.ok(
        Array.isArray(entry.memoryBackend.layers) &&
          entry.memoryBackend.layers.length > 0 &&
          entry.memoryBackend.layers.every((layer) => allowedLayers.has(layer)) &&
          new Set(entry.memoryBackend.layers).size === entry.memoryBackend.layers.length,
        `${name} memoryBackend.layers`,
      )
      const caps = entry.memoryBackend.capabilities
      assert.ok(caps && typeof caps === 'object', `${name} memoryBackend.capabilities`)
      for (const cap of ['semanticSearch', 'write', 'update', 'delete', 'sessionContext']) {
        assert.equal(typeof caps[cap], 'boolean', `${name} memoryBackend.capabilities.${cap}`)
      }
    }
    if (entry.quotaSource) {
      assert.match(entry.quotaSource.id, /^[a-z][a-z0-9-]{0,39}$/, `${name} quotaSource.id`)
      assert.deepEqual(Object.keys(entry.quotaSource.title).sort(), ['en', 'zh-CN'], `${name} quotaSource.title`)
      if (entry.quotaSource.description) {
        assert.deepEqual(
          Object.keys(entry.quotaSource.description).sort(),
          ['en', 'zh-CN'],
          `${name} quotaSource.description`,
        )
      }
      if (entry.quotaSource.minRefreshSeconds !== undefined) {
        assert.ok(
          Number.isInteger(entry.quotaSource.minRefreshSeconds) &&
            entry.quotaSource.minRefreshSeconds >= 15 &&
            entry.quotaSource.minRefreshSeconds <= 3600,
          `${name} quotaSource.minRefreshSeconds`,
        )
      }
    }
    const keys = (entry.settings ?? []).map((s) => s.key)
    assert.equal(new Set(keys).size, keys.length)
    assert.ok(keys.every((key) => /^[a-z][a-zA-Z0-9_]{0,63}$/.test(key)))
    for (const setting of entry.settings ?? []) {
      assert.ok(SETTING_TYPES.has(setting.type), `setting ${setting.key} type ${setting.type}`)
      const settingTexts = [
        setting.title,
        ...(setting.description ? [setting.description] : []),
        ...(setting.options ?? []).map((option) => option.title),
      ]
      for (const text of settingTexts) {
        assert.ok(text && typeof text === 'object' && !Array.isArray(text), `${name} setting ${setting.key} must be bilingual`)
        assert.deepEqual(Object.keys(text).sort(), ['en', 'zh-CN'], `${name} setting ${setting.key} locales`)
        for (const value of Object.values(text)) {
          assert.ok(typeof value === 'string' && value.trim().length > 0 && value.length <= 2000)
        }
      }
      if (setting.required !== undefined) {
        assert.equal(typeof setting.required, 'boolean', `setting ${setting.key} required`)
        if (setting.required) {
          assert.ok(REQUIRED_SETTING_TYPES.has(setting.type), `setting ${setting.key} cannot be required`)
        }
      }
    }
    for (const view of entry.views ?? []) {
      if (view.pane !== undefined) assert.equal(typeof view.pane, 'boolean', `view ${view.id} pane`)
      if (view.page !== undefined) assert.equal(typeof view.page, 'boolean', `view ${view.id} page`)
      assert.ok(!(view.pane && view.page), `view ${view.id} cannot be both pane and page`)
    }
  })

  test(`${name}: the script is checked, small and listens to what the manifest declares`, () => {
    const entry = entryOf(name)
    const file = path.join(ROOT, name, entry.script)
    const source = readFileSync(file, 'utf8')
    assert.ok(source.startsWith('// @ts-check\n'))
    assert.ok(statSync(file).size <= 256 * 1024)
    // 校验插件脚本内不再残留已下线的旧版设置路径提示。
    assert.ok(!/Settings\s*[›>]\s*Plugins/i.test(source), `${name} script still references Settings > Plugins`)
    const plugin = loadPlugin(name)
    for (const [group, event] of Object.entries(LISTENERS)) {
      if ((entry[group] ?? []).length > 0) assert.match(source, new RegExp(`kettu\\.on\\('${event.replace('.', '\\.')}'`), `${group} need ${event}`)
    }
    for (const tool of entry.tools ?? []) {
      assert.equal(typeof plugin.exports[tool.name], 'function', `tool ${tool.name}`)
      assert.match(tool.name, /^[a-z][a-z0-9_]{0,23}$/)
      assert.ok(tool.description.length <= 1000)
      for (const argument of tool.inputSchema.required ?? []) assert.ok(argument in tool.inputSchema.properties)
    }
    if ((entry.tools ?? []).length > 0) assert.ok(entry.permissions.includes('tools'))
    if ((entry.mentions ?? []).length > 0) assert.ok(entry.permissions.includes('prompt.attach'))
    if ((entry.botChannels ?? []).length > 0) {
      assert.ok(entry.permissions.includes('bots.bridge'))
      for (const ev of ['botChannel.stop', 'botChannel.reply', 'botChannel.test']) {
        assert.match(source, new RegExp(`kettu\\.on\\('${ev.replace('.', '\\.')}'`), `botChannels need ${ev}`)
      }
    }
    if (entry.syncBackend) {
      for (const ev of [
        'sync.getStatus',
        'sync.listItems',
        'sync.getItem',
        'sync.putItem',
        'sync.deleteItem',
        'sync.resetVault',
      ]) {
        assert.match(source, new RegExp(`kettu\\.on\\('${ev.replace('.', '\\.')}'`), `syncBackend needs ${ev}`)
      }
    }
    if (entry.memoryBackend) {
      for (const ev of ['memory.getStatus', 'memory.list', 'memory.get']) {
        assert.match(source, new RegExp(`kettu\\.on\\('${ev.replace('.', '\\.')}'`), `memoryBackend needs ${ev}`)
      }
      const caps = entry.memoryBackend.capabilities
      if (caps.sessionContext) {
        assert.match(
          source,
          /kettu\.on\('memory\.getSessionContext'/,
          'memoryBackend.sessionContext needs memory.getSessionContext',
        )
      }
      if (caps.write) {
        assert.match(source, /kettu\.on\('memory\.create'/, 'memoryBackend.write needs memory.create')
      }
      if (caps.update) {
        assert.match(source, /kettu\.on\('memory\.update'/, 'memoryBackend.update needs memory.update')
      }
      if (caps.delete) {
        assert.match(source, /kettu\.on\('memory\.delete'/, 'memoryBackend.delete needs memory.delete')
      }
    }
    if (entry.quotaSource) {
      assert.match(source, /kettu\.on\('quota\.read'/, 'quotaSource needs quota.read')
    }
    assert.deepEqual(Object.keys(plugin.exports).sort(), (entry.tools ?? []).map((tool) => tool.name).sort())
  })

  test(`${name}: the icon is a full-bleed square RGB PNG the Marketplace shows`, () => {
    const file = path.join(ROOT, name, 'assets', 'icon.png')
    const data = readFileSync(file)
    assert.deepEqual([...data.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    assert.equal(data.toString('latin1', 12, 16), 'IHDR')
    const [width, height] = [data.readUInt32BE(16), data.readUInt32BE(20)]
    const colorType = data[25]
    assert.ok(width === height && width >= 256 && width <= 1024, `${width} x ${height}`)
    assert.equal(colorType, 2, `icon must be opaque RGB PNG (color type 2), got ${colorType}`)
    assert.ok(statSync(file).size <= 512 * 1024)
  })

  test(`${name}: the README is plain text for the listing`, () => {
    const text = readFileSync(path.join(ROOT, name, 'README.md'), 'utf8')
    assert.ok(text.length > 200 && text.length <= 4000)
    assert.ok(!/^#{1,6} /m.test(text) && !text.includes('```') && !/\*\*|\]\(/.test(text))
    assert.ok(!text.includes('Settings > Plugins'), 'README should point to the plugin page in the Marketplace')
  })
}

test('required settings and page views match each plugin', () => {
  const requiredOf = (name) =>
    (entryOf(name).settings ?? []).filter((s) => s.required === true).map((s) => s.key)
  assert.deepEqual(requiredOf('feishu'), ['webhook'])
  assert.deepEqual(requiredOf('github'), ['token'])
  assert.deepEqual(requiredOf('linear'), ['apiKey'])
  assert.deepEqual(requiredOf('sentry'), ['token', 'organization'])
  assert.deepEqual(requiredOf('ntfy'), [])
  assert.deepEqual(requiredOf('telegram-bot'), [])
  assert.deepEqual(requiredOf('feishu-bot'), [])
  assert.deepEqual(requiredOf('discord-bot'), [])
  assert.deepEqual(requiredOf('github-bot'), [])
  assert.deepEqual(requiredOf('custom-bridge'), [])
  assert.deepEqual(requiredOf('custom-quota'), ['endpoint'])
  assert.deepEqual(requiredOf('sync-s3'), ['endpoint', 'bucket', 'accessKeyId', 'secretAccessKey'])
  assert.deepEqual(requiredOf('sync-webdav'), ['url', 'password'])
  assert.equal(entryOf('sync-webdav').kettu, '>=0.1.61 || 0.0.0')
  assert.deepEqual(requiredOf('remote-workspace'), [])
  assert.deepEqual(requiredOf('memory-mem0'), ['endpoint', 'userId'])
  assert.deepEqual(requiredOf('memory-supermemory'), ['endpoint', 'namespace'])

  const viewOf = (name, id) => (entryOf(name).views ?? []).find((v) => v.id === id)
  for (const name of [
    'feishu',
    'ntfy',
    'github-bot',
    'sync-s3',
    'sync-webdav',
    'remote-workspace',
    'memory-mem0',
    'memory-supermemory',
    'custom-quota',
  ]) {
    const status = viewOf(name, 'status')
    assert.equal(status?.page, true, `${name} status view should be a page view`)
    assert.equal(status?.pane, undefined, `${name} status view should not be a pane`)
  }
  assert.equal(viewOf('github', 'issues')?.pane, true)
  assert.equal(viewOf('linear', 'assigned')?.pane, true)
  assert.equal(viewOf('sentry', 'issues')?.pane, true)
})

// Kettu copies a shared credential to a Bot's connection by key, so the keys are the old settings'.
const CONNECTIONS = {
  'telegram-bot': { ownerIdentity: 'platform', fields: { botToken: 'secret' }, required: ['botToken'] },
  'feishu-bot': {
    ownerIdentity: 'connection',
    fields: { domain: 'select', appId: 'string', appSecret: 'secret' },
    required: ['appId', 'appSecret'],
  },
  'discord-bot': {
    version: '1.0.0',
    ownerIdentity: 'platform',
    fields: { botToken: 'secret' },
    required: ['botToken'],
  },
  'github-bot': {
    version: '1.2.6',
    ownerIdentity: 'connection',
    fields: {
      repos: 'string',
      token: 'secret',
    },
    required: ['repos'],
  },
  'custom-bridge': {
    ownerIdentity: 'connection',
    fields: { endpoint: 'url', token: 'secret', mode: 'select' },
    required: ['endpoint'],
  },
}
const BOT_V2 = '>=0.1.50 || 0.0.0'

for (const [name, want] of Object.entries(CONNECTIONS)) {
  test(`${name}: each Bot connects its own bot or app with the old settings' keys`, () => {
    const manifest = read(name)
    const entry = manifest.extensions['sh.kettu']
    assert.equal(manifest.version, want.version ?? '1.1.1')
    assert.equal(entry.kettu, BOT_V2, 'released apps without Bot v2 must refuse it')
    const [channel] = entry.botChannels
    const { connection } = channel
    assert.ok(connection, 'declares a connection')
    assert.equal(connection.ownerIdentity, want.ownerIdentity)
    for (const text of [connection.noun, connection.help]) {
      assert.deepEqual(Object.keys(text).sort(), ['en', 'zh-CN'])
    }
    for (const noun of Object.values(connection.noun)) assert.ok(noun.length > 0 && noun.length <= 40)
    for (const help of Object.values(connection.help)) assert.ok(help.length > 0 && help.length <= 300)
    assert.ok(connection.fields.length > 0 && connection.fields.length <= 8)
    assert.deepEqual(Object.fromEntries(connection.fields.map((field) => [field.key, field.type])), want.fields)
    assert.deepEqual(
      connection.fields.filter((field) => field.required).map((field) => field.key),
      want.required,
    )
    for (const field of connection.fields) {
      if (field.type === 'select') assert.ok(field.options.some((option) => option.value === field.default))
      // Kettu shows a connection's fields in the interface language, as its noun and help.
      const texts = [field.title, field.description, ...(field.options ?? []).map((option) => option.title)]
      for (const text of texts) {
        assert.deepEqual(Object.keys(text).sort(), ['en', 'zh-CN'], `${name} ${field.key}`)
        for (const value of Object.values(text)) assert.ok(value.trim().length > 0 && value.length <= 2000)
      }
    }
    const settingKeys = (entry.settings ?? []).map((setting) => setting.key)
    assert.ok(Object.keys(want.fields).every((key) => !settingKeys.includes(key)), 'settings no longer hold them')
    assert.notEqual(channel.capabilities.sharedApp, true)
    assert.ok(channel.capabilities.replyModes.every((mode) => mode === 'summary' || mode === 'full'))
  })
}

test('harness exposes zero-permission crypto and encoding primitives', async () => {
  const plugin = loadPlugin('ntfy')
  const sha = await plugin.call('crypto.sha256', { data: 'hello' })
  assert.equal(sha.hex, '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824')
  assert.equal(sha.base64, 'LPJNul+wow4m6DsqxbninhsWHlwfp0JecwQzYpOLmCQ=')

  const hmac = await plugin.call('crypto.hmacSha256', {
    key: '736563726574',
    keyEncoding: 'hex',
    data: 'aGVsbG8=',
    dataEncoding: 'base64',
  })
  assert.equal(hmac.hex, '88aab3ede8d3adf94d26ab90d3bafd4a2083070c3bcce9c014ee04a443847c0b')

  const encoded = await plugin.call('encoding.base64Encode', { data: '你好 Kettu', urlSafe: true })
  assert.equal(encoded.byteLength, 12)
  const decoded = await plugin.call('encoding.base64Decode', { data: encoded.base64 })
  assert.deepEqual(decoded, { text: '你好 Kettu', byteLength: 12 })

  const encodedBytes = await plugin.call('encoding.base64Encode', { bytes: [0xff, 0x00, 0xfe] })
  const decodedBytes = await plugin.call('encoding.base64Decode', { data: encodedBytes.base64, output: 'bytes' })
  assert.deepEqual(decodedBytes, { bytes: [0xff, 0x00, 0xfe], byteLength: 3 })
  await assert.rejects(() => plugin.call('encoding.base64Decode', { data: encodedBytes.base64 }), /not valid UTF-8/)
})
