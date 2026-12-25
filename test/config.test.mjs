/**
 * dsh-ambient 离线测试：宿主配置归一化、纯目录场景扫描、路径安全、
 * Range 解析、库响应构建、后台 AI 下载任务（mock fetch 驱动 wire 形态）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import path from 'node:path'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'

const require = createRequire(import.meta.url)
const Host = require('../src/index.js')
const Player = require('../client/player.js')

const { normalizeConfig, DEFAULT_CONFIG, PLAY_MODES, isPathSafe, parseRange, scanLibrary, buildLibraryResponse, customSceneIdOf, DOWNLOAD_AGENT_PROMPT } = Host.__internals
const { buildPool } = Player

// ── 配置归一化 ────────────────────────────────────────────────────────

test('默认配置即合法配置', () => {
  assert.deepEqual(normalizeConfig(null), DEFAULT_CONFIG)
  assert.deepEqual(normalizeConfig(undefined), DEFAULT_CONFIG)
  assert.deepEqual(normalizeConfig('junk'), DEFAULT_CONFIG)
  assert.deepEqual(normalizeConfig({}), DEFAULT_CONFIG)
})

test('v3 配置不再有 procedural/useCurated 字段', () => {
  assert.equal(DEFAULT_CONFIG.procedural, undefined)
  assert.equal(DEFAULT_CONFIG.useCurated, undefined)
  assert.equal(normalizeConfig({ procedural: true }).procedural, undefined, '旧字段被忽略')
  assert.equal(normalizeConfig({ useCurated: true }).useCurated, undefined)
})

test('volume 钳制 0..1，坏值回退默认', () => {
  assert.equal(normalizeConfig({ volume: 2 }).volume, 1)
  assert.equal(normalizeConfig({ volume: -1 }).volume, 0)
  assert.equal(normalizeConfig({ volume: 0.5 }).volume, 0.5)
  assert.equal(normalizeConfig({ volume: 'loud' }).volume, DEFAULT_CONFIG.volume)
})

test('scene 接受任意非空字符串（纯目录驱动，运行时按库回退）', () => {
  assert.equal(normalizeConfig({ scene: 'rain' }).scene, 'rain')
  assert.equal(normalizeConfig({ scene: 'custom-我家后院' }).scene, 'custom-我家后院')
  assert.equal(normalizeConfig({ scene: 'weird-not-exist' }).scene, 'weird-not-exist', '不再按预制清单校验')
  assert.equal(normalizeConfig({ scene: '' }).scene, DEFAULT_CONFIG.scene, '空串回退默认')
  assert.equal(normalizeConfig({ scene: 123 }).scene, DEFAULT_CONFIG.scene)
})

test('playMode 合法值 + 旧 shuffle 字段迁移', () => {
  assert.equal(normalizeConfig({ playMode: 'shuffle' }).playMode, 'shuffle')
  assert.equal(normalizeConfig({ playMode: 'single-loop' }).playMode, 'single-loop')
  assert.equal(normalizeConfig({ playMode: 'interval' }).playMode, 'interval')
  assert.equal(normalizeConfig({ playMode: 'sequential' }).playMode, 'sequential')
  assert.equal(normalizeConfig({ playMode: 'weird' }).playMode, DEFAULT_CONFIG.playMode, '非法值回退默认')
  assert.equal(normalizeConfig({ shuffle: true }).playMode, 'shuffle', '旧 shuffle=true 迁移')
  assert.equal(normalizeConfig({ shuffle: false }).playMode, 'sequential', '旧 shuffle=false 走默认')
})

test('sleepHours 钳制 0..8', () => {
  assert.equal(normalizeConfig({ sleepHours: 2 }).sleepHours, 2)
  assert.equal(normalizeConfig({ sleepHours: 99 }).sleepHours, 8, '封顶 8')
  assert.equal(normalizeConfig({ sleepHours: -1 }).sleepHours, 0, '底 0')
  assert.equal(normalizeConfig({ sleepHours: 'x' }).sleepHours, DEFAULT_CONFIG.sleepHours)
})

test('sleepAtTime HH:MM 校验', () => {
  assert.equal(normalizeConfig({ sleepAtTime: '23:30' }).sleepAtTime, '23:30')
  assert.equal(normalizeConfig({ sleepAtTime: '00:00' }).sleepAtTime, '00:00')
  assert.equal(normalizeConfig({ sleepAtTime: '' }).sleepAtTime, '', '空=关')
  assert.equal(normalizeConfig({ sleepAtTime: '24:00' }).sleepAtTime, '', '24:00 非法')
  assert.equal(normalizeConfig({ sleepAtTime: '23:60' }).sleepAtTime, '', '60 分非法')
  assert.equal(normalizeConfig({ sleepAtTime: 'abc' }).sleepAtTime, '', '乱串清空')
})

test('libraryRoot 字符串解析为绝对路径，空值/null 清零', () => {
  assert.equal(normalizeConfig({ libraryRoot: '/tmp/sounds' }).libraryRoot, path.resolve('/tmp/sounds'))
  assert.equal(normalizeConfig({ libraryRoot: '' }).libraryRoot, null)
  assert.equal(normalizeConfig({ libraryRoot: null }).libraryRoot, null)
  assert.equal(normalizeConfig({ libraryRoot: 123 }).libraryRoot, null)
})

// ── 纯目录场景扫描 ────────────────────────────────────────────────────

test('scanLibrary：每个子文件夹就是一个场景，有什么算什么', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'dsh-amb-scan-'))
  mkdirSync(path.join(tmp, '雨'), { recursive: true })
  mkdirSync(path.join(tmp, 'my-office'), { recursive: true })
  mkdirSync(path.join(tmp, 'empty-folder'), { recursive: true })
  writeFileSync(path.join(tmp, '雨', '01-小雨.mp3'), Buffer.alloc(50))
  writeFileSync(path.join(tmp, '雨', '02-大雨.mp3'), Buffer.alloc(50))
  writeFileSync(path.join(tmp, 'my-office', 'hum.ogg'), Buffer.alloc(50))
  writeFileSync(path.join(tmp, 'not-audio.txt'), Buffer.alloc(10))
  const r = scanLibrary(tmp)
  assert.equal(r.scenes.length, 2, '空文件夹不成场景')
  const yu = r.scenes.find((s) => s.label === '雨')
  assert.ok(yu, '中文文件夹名即场景名')
  assert.equal(yu.id, 'custom-雨')
  assert.equal(yu.custom, true)
  assert.equal(r.files['custom-雨'].length, 2, '文件按序')
  const office = r.scenes.find((s) => s.label === 'my-office')
  assert.ok(office, '英文文件夹名即场景名')
  assert.equal(r.files['custom-my-office'].length, 1)
  rmSync(tmp, { recursive: true, force: true })
})

test('scanLibrary：不存在目录 → 空库', () => {
  const r = scanLibrary('/nonexistent-path-xyz')
  assert.equal(r.scenes.length, 0)
  assert.deepEqual(r.files, {})
})

test('customSceneIdOf 规范化', () => {
  assert.equal(customSceneIdOf('我家后院'), 'custom-我家后院')
  assert.equal(customSceneIdOf('My Office!'), 'custom-my-office')
  assert.equal(customSceneIdOf('  Cozy Room  '), 'custom-cozy-room')
})

test('buildLibraryResponse：场景顺序 = 目录序，无预制/无策展', () => {
  const scan = {
    files: {
      'custom-雨': [{ name: '01.mp3', path: '/x/01.mp3', size: 10, ext: '.mp3' }],
      'custom-cafe': [],
    },
    scenes: [
      { id: 'custom-雨', label: '雨', icon: '📁', custom: true },
      { id: 'custom-cafe', label: 'cafe', icon: '📁', custom: true },
    ],
  }
  const lib = buildLibraryResponse(scan, {})
  assert.ok(Array.isArray(lib.scenes))
  assert.equal(lib.scenes.length, 2)
  const yu = lib.scenes.find((s) => s.id === 'custom-雨')
  assert.equal(yu.tracks.length, 1)
  assert.equal(yu.tracks[0].source, 'file')
  const cafe = lib.scenes.find((s) => s.id === 'custom-cafe')
  assert.equal(cafe.tracks.length, 0, '无文件场景 tracks 空')
  assert.equal(lib.procedural, undefined, '响应不再带程序化字段')
})

// ── 路径安全 + Range ──────────────────────────────────────────────────

test('isPathSafe 拒绝穿越与越界', () => {
  const root = path.resolve('/tmp/sounds')
  assert.equal(isPathSafe(path.join(root, 'rain', 'a.mp3'), root), true)
  assert.equal(isPathSafe(path.join(root, '../../etc/passwd'), root), false)
  assert.equal(isPathSafe('/etc/passwd', root), false)
  assert.equal(isPathSafe('/tmp/sounds', null), false, '无 root 拒绝')
})

test('parseRange 标准与边界', () => {
  assert.deepEqual(parseRange('bytes=0-99', 1000), { start: 0, end: 99 })
  assert.deepEqual(parseRange('bytes=100-', 1000), { start: 100, end: 999 })
  assert.deepEqual(parseRange('bytes=-100', 1000), { start: 900, end: 999 }, '后缀范围 = 末尾 100 字节')
  assert.equal(parseRange(null, 1000), null)
  assert.equal(parseRange('bytes=900-2000', 1000), null, '越界拒绝')
  assert.equal(parseRange('bytes=200-100', 1000), null, 'start>end 拒绝')
  assert.equal(parseRange('garbage', 1000), null)
})

// ── 播放器轨筛选 ──────────────────────────────────────────────────────

test('buildPool：收藏 > 跨场景 > 当前场景', () => {
  const library = { scenes: [
    { id: 's1', label: 'S1', tracks: [
      { name: 'a.mp3', source: 'file', index: 0 },
      { name: 'b.mp3', source: 'file', index: 1 },
    ] },
    { id: 's2', label: 'S2', tracks: [
      { name: 'c.mp3', source: 'file', index: 0 },
      { name: 'd.mp3', source: 'file', index: 1 },
    ] },
  ] }
  const s1 = { id: 's1' }
  // 默认：当前场景
  assert.equal(buildPool(s1, library, {}).length, 2)
  assert.ok(buildPool(s1, library, {}).every((t) => t.sceneId === 's1'))
  // 跨场景：全库
  assert.equal(buildPool(s1, library, { crossScene: true }).length, 4)
  // 只播收藏：键匹配（跨场景）
  const favs = { favoritesOnly: true, favorites: ['s1/b.mp3', 's2/c.mp3'] }
  const pool = buildPool(s1, library, favs)
  assert.equal(pool.length, 2)
  assert.deepEqual(pool.map((t) => t.key), ['s1/b.mp3', 's2/c.mp3'])
  // 收藏空 → 空池
  assert.equal(buildPool(s1, library, { favoritesOnly: true, favorites: [] }).length, 0)
  // 非 file 轨不进池
  const lib2 = { scenes: [{ id: 'x', tracks: [ { name: 'u', source: 'url', url: 'http://x', index: 0 }, { name: 'f.mp3', source: 'file', index: 1 } ] }] }
  assert.equal(buildPool({ id: 'x' }, lib2, { crossScene: true }).length, 1)
})

// ── 后台 AI 下载（mock fetch 驱动 wire 形态）──────────────────────────

test('后台 AI 下载：apiproxy 建会话 + 事件泵 + done（mock fetch 驱动 wire 形态）', async () => {
  const { startDownloadJob, serializeDownloadJob, DOWNLOAD_AGENT_PROMPT } = Host.__internals
  const calls = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, opts) => {
    calls.push({ url: String(url), method: opts && opts.body ? JSON.parse(opts.body).method : '' })
    const body = JSON.parse(opts.body)
    if (body.method === 'session/create') {
      return { status: 200, json: async () => ({ result: { ok: true, value: { sessionId: 'test-sess-1' } } }) }
    }
    return { status: 200, json: async () => ({ result: { ok: true, value: {} } }) }
  }
  try {
    const events = [
      { seq: 1, type: 'assistant/chunk', data: { chunk: { type: 'text', text: '开始搜索场景…' } } },
      { seq: 2, type: 'tool/call', data: { name: 'bash', arguments: { command: 'curl -A dsh-ambient "https://commons.wikimedia.org/..."' } } },
      { seq: 3, type: 'tool/result', data: { message: { content: [{ content: [{ type: 'text', text: 'ok' }] }] } } },
      { seq: 4, type: 'turn/end', data: { reason: 'completed' } },
    ]
    const sessionsSvc = { get: (id) => ({ snapshotEvents: () => events }) }
    const jobs = new Map()
    const job = startDownloadJob({ prompt: DOWNLOAD_AGENT_PROMPT, dir: '/tmp', jobs, logger: { info() {}, warn() {} }, sessions: sessionsSvc })
    assert.ok(job.id, 'job 有 id')
    assert.equal(job.status, 'running', '启动即 running')
    await new Promise((r) => setTimeout(r, 3000))
    const s = serializeDownloadJob(job)
    assert.equal(s.status, 'done', 'turn/end 后 done')
    assert.equal(s.code, 0)
    assert.ok(s.output.includes('开始搜索'), '输出含 assistant 文本')
    assert.ok(s.output.includes('[tool] bash'), '输出含工具调用行')
    assert.ok(s.sessionId === 'test-sess-1', 'sessionId 透出')
    assert.ok(calls.some((c) => c.url.includes('/api/session/create')), '调用 session/create')
    assert.ok(calls.some((c) => c.url.includes('/api/session/prompt')), '调用 session/prompt')
    assert.ok(DOWNLOAD_AGENT_PROMPT.includes('无人值守'), 'prompt 无人值守声明')
    assert.ok(DOWNLOAD_AGENT_PROMPT.includes('INDEX.md'), 'prompt 含索引要求')
    assert.ok(!DOWNLOAD_AGENT_PROMPT.includes('程序化'), 'prompt 不再提程序化')
  } finally {
    globalThis.fetch = realFetch
  }
})

// ── DSH 0.3 鉴权契约（路由 auth:'required' + owner peer，旧宿主回退）──────

function makeAmbientHarness(options = {}) {
  const routes = []
  const cleanups = []
  const authCalls = { requestRejection: 0, admit: 0 }
  let connection
  if (Object.prototype.hasOwnProperty.call(options, 'connection')) {
    connection = options.connection
  } else if (options.mode === 'new') {
    connection = {
      requestRejection: () => { authCalls.requestRejection += 1; return 403 },
      admit: () => { authCalls.admit += 1; return { rejection: 403 } },
    }
  } else {
    connection = {
      admit() { return options.rejection },
      requestRejection() {
        authCalls.requestRejection += 1
        return this.admit()
      },
    }
  }
  const tables = new Map()
  const ctx = {
    storageDomain: {
      open: async () => ({
        table: () => ({ get: (k) => tables.get(k), put: async (k, v) => { tables.set(k, v) } }),
        close: async () => {},
      }),
    },
    webServer: { register: (route) => { routes.push(route); return () => {} } },
    effect: (fn) => {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    logger: { info() {}, warn() {} },
  }
  if (connection !== undefined) ctx.connection = connection
  Host.apply(ctx)
  const route = routes.find((item) => item.path === '/dsh-ambient/api')
  assert.ok(route, 'API route must be registered')
  return { route, ctx, getAuthCalls: () => ({ ...authCalls }), dispose: () => { for (const cleanup of cleanups) try { cleanup() } catch {} } }
}

function mockReq(method, url, body) {
  const handlers = {}
  const req = {
    method,
    url,
    headers: {},
    on(event, fn) { handlers[event] = fn; return this },
    emit(event, ...args) { if (handlers[event]) handlers[event](...args) },
    destroy() {},
  }
  queueMicrotask(() => {
    if (body !== undefined && handlers.data) handlers.data(Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)))
    if (handlers.end) handlers.end()
  })
  return req
}

function mockRes() {
  return {
    status: 0,
    headers: {},
    body: '',
    writeHead(status, headers) {
      this.status = status
      this.headers = {}
      for (const [key, value] of Object.entries(headers || {})) this.headers[key.toLowerCase()] = value
    },
    write(chunk) { this.body += String(chunk); return true },
    end(chunk) { if (chunk !== undefined) this.body += String(chunk) },
  }
}

async function callRoute(route, method, url, body, options = {}) {
  const req = mockReq(method, url, body)
  const res = mockRes()
  if (options.mode === 'new') await route.handler(req, res, options.peer)
  else await route.handler(req, res)
  let json = null
  if (res.body) {
    try { json = JSON.parse(res.body) } catch { /* 原始体断言 */ }
  }
  return { status: res.status, headers: res.headers, rawBody: res.body, json }
}

const ownerPeer = () => ({ principal: { kind: 'owner' }, signal: new AbortController().signal })

function assertJsonAuthError(res, status, pattern) {
  assert.equal(res.status, status)
  assert.match(res.headers['content-type'] || '', /^application\/json/)
  assert.match(res.headers['cache-control'] || '', /no-store/)
  assert.notEqual(res.rawBody, '', '拒绝响应必须是非空 JSON')
  assert.equal(typeof res.json.error, 'string')
  assert.ok(res.json.error.length > 0)
  if (pattern) assert.match(res.json.error, pattern)
}

test('auth 契约：路由声明 auth required，新宿主 owner peer 读写配置且不触碰旧 connection API', async () => {
  const env = makeAmbientHarness({ mode: 'new' })
  try {
    assert.equal(env.route.auth, 'required')
    assert.equal(env.route.kind, 'prefix')

    const read = await callRoute(env.route, 'GET', '/dsh-ambient/api/config', undefined, { mode: 'new', peer: ownerPeer() })
    assert.equal(read.status, 200)
    assert.equal(read.json.v, 4)

    const saved = await callRoute(env.route, 'POST', '/dsh-ambient/api/config', { volume: 0.55, scene: 'rain' }, { mode: 'new', peer: ownerPeer() })
    assert.equal(saved.status, 200)
    assert.equal(saved.json.volume, 0.55)
    assert.deepEqual(env.getAuthCalls(), { requestRejection: 0, admit: 0 })
  } finally {
    env.dispose()
  }
})

test('auth 契约：新宿主缺失/非 owner/已中止 peer 返回非空 JSON 403/401', async () => {
  const env = makeAmbientHarness({ mode: 'new' })
  try {
    const cases = [
      { peer: undefined, status: 403, pattern: /peer/i },
      { peer: null, status: 403, pattern: /peer/i },
      { peer: {}, status: 403, pattern: /owner/i },
      { peer: { principal: { kind: 'user' } }, status: 403, pattern: /owner/i },
      { peer: { principal: { kind: 'owner' }, signal: AbortSignal.abort() }, status: 401, pattern: /unauthorized/i },
      { peer: { principal: { kind: 'user' }, signal: AbortSignal.abort() }, status: 401, pattern: /unauthorized/i },
      { peer: { get principal() { throw new Error('peer getter exploded') } }, status: 403, pattern: /forbidden/i },
    ]
    for (const item of cases) {
      const res = await callRoute(env.route, 'GET', '/dsh-ambient/api/config', undefined, { mode: 'new', peer: item.peer })
      assertJsonAuthError(res, item.status, item.pattern)
    }
    assert.deepEqual(env.getAuthCalls(), { requestRejection: 0, admit: 0 })
  } finally {
    env.dispose()
  }
})

test('auth 契约：新宿主下 connection getter 抛错也不影响 owner peer', async () => {
  const env = makeAmbientHarness({ mode: 'new' })
  try {
    Object.defineProperty(env.ctx, 'connection', {
      configurable: true,
      get() { throw new Error('connection getter exploded') },
    })
    const res = await callRoute(env.route, 'GET', '/dsh-ambient/api/config', undefined, { mode: 'new', peer: ownerPeer() })
    assert.equal(res.status, 200)
  } finally {
    env.dispose()
  }
})

test('auth 契约：旧宿主 requestRejection 状态码保留且拒绝返回非空 JSON', async () => {
  for (const status of [401, 403, 503]) {
    const env = makeAmbientHarness({ rejection: status })
    try {
      const res = await callRoute(env.route, 'GET', '/dsh-ambient/api/config')
      assertJsonAuthError(res, status, status === 401 ? /unauthorized/i : status === 503 ? /unavailable/i : /forbidden/i)
      assert.deepEqual(env.getAuthCalls(), { requestRejection: 1, admit: 0 })
    } finally {
      env.dispose()
    }
  }
  const allowed = makeAmbientHarness({ rejection: undefined })
  try {
    const ok = await callRoute(allowed.route, 'GET', '/dsh-ambient/api/config')
    assert.equal(ok.status, 200)
    assert.deepEqual(allowed.getAuthCalls(), { requestRejection: 1, admit: 0 })
  } finally {
    allowed.dispose()
  }
})

test('auth 契约：旧宿主 connection 缺失放行，仅 admit 或抛错 fail-closed 403 JSON', async () => {
  for (const connection of [undefined, null]) {
    const env = makeAmbientHarness({ connection })
    try {
      const res = await callRoute(env.route, 'GET', '/dsh-ambient/api/config')
      assert.equal(res.status, 200)
    } finally {
      env.dispose()
    }
  }
  const admitOnly = makeAmbientHarness({ connection: { admit: () => ({ rejection: 403 }) } })
  try {
    assertJsonAuthError(await callRoute(admitOnly.route, 'GET', '/dsh-ambient/api/config'), 403, /peer/i)
  } finally {
    admitOnly.dispose()
  }
  const throwingCall = makeAmbientHarness({ connection: { requestRejection: () => { throw new Error('trust service exploded') } } })
  try {
    assertJsonAuthError(await callRoute(throwingCall.route, 'GET', '/dsh-ambient/api/config'), 403, /trust check failed/i)
  } finally {
    throwingCall.dispose()
  }
  const throwingGetter = makeAmbientHarness()
  try {
    Object.defineProperty(throwingGetter.ctx, 'connection', {
      configurable: true,
      get() { throw new Error('connection getter exploded') },
    })
    assertJsonAuthError(await callRoute(throwingGetter.route, 'GET', '/dsh-ambient/api/config'), 403, /trust check failed/i)
  } finally {
    throwingGetter.dispose()
  }
})

// ── DSH 0.3 in-process /api 调用（替代已删除的 connection.authenticatedUrl）──

test('0.3 进程内 /api：localApiCaller 用 browserPeer 直连共享 fetch handler，不走网络与 cookie', async () => {
  const { localApiCaller } = Host.__internals
  const seen = []
  const peer = ownerPeer()
  const connection = {
    browserPeer: peer,
    createSharedFetchHandler: (channel) => {
      assert.equal(channel, '/api')
      return {
        fetch: async (request, gotPeer) => {
          assert.equal(gotPeer, peer)
          const body = JSON.parse(await request.text())
          seen.push({ url: request.url, method: request.method, body })
          return Response.json({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value: { sessionId: 's-1' } } })
        },
      }
    },
  }
  const call = localApiCaller(connection)
  assert.equal(typeof call, 'function')
  const out = await call('session/create', { cwd: '/tmp' })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].url, 'http://dsh.internal/api/session/create')
  assert.equal(seen[0].method, 'POST')
  assert.deepEqual(seen[0].body.payload, { args: { request: { cwd: '/tmp' } } })
  assert.equal(seen[0].body.method, 'session/create')
  assert.equal(seen[0].body.type, 'client-request')
  assert.deepEqual(out.res, { ok: true, value: { sessionId: 's-1' } })

  // 旧宿主/缺接口时返回 null（回退 HTTP cookie 路径）
  assert.equal(localApiCaller(null), null)
  assert.equal(localApiCaller({}), null)
  assert.equal(localApiCaller({ createSharedFetchHandler: () => ({ fetch: async () => Response.json({}) }) }), null) // 无 browserPeer
  assert.equal(localApiCaller({ browserPeer: peer, createSharedFetchHandler: () => ({}) }), null) // 无 fetch
})

test('0.3 进程内 /api：apiproxy 解析结果、拒绝与错误', async () => {
  const { apiproxy } = Host.__internals
  const peer = ownerPeer()
  let mode = 'ok'
  const connection = {
    browserPeer: peer,
    createSharedFetchHandler: () => ({
      fetch: async () => {
        if (mode === 'ok') return Response.json({ result: { ok: true, value: { sessionId: 's-9' } } })
        if (mode === 'fail') return Response.json({ result: { ok: false, error: { code: 'x', message: 'denied by gateway' } } })
        if (mode === '403') return new Response('forbidden', { status: 403 })
        return new Response('not found', { status: 404 })
      },
    }),
  }
  const { setConnectionService } = Host.__internals
  setConnectionService(connection)
  try {
    assert.deepEqual(await apiproxy('session/create', { cwd: '/tmp' }), { sessionId: 's-9' })
    mode = 'fail'
    await assert.rejects(() => apiproxy('session/create', {}), /denied by gateway/)
    mode = '403'
    await assert.rejects(() => apiproxy('session/create', {}), /in-process peer 被拒绝 \(403\)/)
    mode = '404'
    await assert.rejects(() => apiproxy('session/create', {}), /endpoint not found/)
  } finally {
    setConnectionService(null)
  }
})

test('0.3 进程内 /api：AI 下载任务全链路成功（session/create + prompt + turn/end，不经 global fetch）', async () => {
  const { startDownloadJob, serializeDownloadJob, setConnectionService, DOWNLOAD_AGENT_PROMPT } = Host.__internals
  const calls = []
  const peer = ownerPeer()
  const connection = {
    browserPeer: peer,
    createSharedFetchHandler: () => ({
      fetch: async (request, gotPeer) => {
        assert.equal(gotPeer, peer)
        const body = JSON.parse(await request.text())
        calls.push(body.method)
        if (body.method === 'session/create') {
          return Response.json({ result: { ok: true, value: { sessionId: 'local-sess-1' } } })
        }
        return Response.json({ result: { ok: true, value: {} } })
      },
    }),
  }
  const events = [
    { seq: 1, type: 'assistant/chunk', data: { chunk: { type: 'text', text: '进程内启动…' } } },
    { seq: 2, type: 'turn/end', data: { reason: 'completed' } },
  ]
  const sessionsSvc = { get: () => ({ snapshotEvents: () => events }) }
  setConnectionService(connection)
  try {
    const jobs = new Map()
    const job = startDownloadJob({ prompt: DOWNLOAD_AGENT_PROMPT, dir: '/tmp', jobs, logger: { info() {}, warn() {} }, sessions: sessionsSvc })
    await new Promise((r) => setTimeout(r, 1500))
    const s = serializeDownloadJob(job)
    assert.equal(s.status, 'done')
    assert.equal(s.code, 0)
    assert.equal(s.sessionId, 'local-sess-1')
    assert.ok(s.output.includes('进程内启动'))
    assert.deepEqual(calls, ['session/create', 'session/prompt'])
  } finally {
    setConnectionService(null)
  }
})

test('auth 契约：旧宿主非法 requestRejection 状态码一律回落 403 非空 JSON', async () => {
  for (const status of [200, 302, 399, 600, 999, '401', NaN, null, true, false, 0]) {
    const env = makeAmbientHarness({ rejection: status })
    try {
      const res = await callRoute(env.route, 'GET', '/dsh-ambient/api/config')
      assertJsonAuthError(res, 403, /forbidden/i)
      assert.deepEqual(env.getAuthCalls(), { requestRejection: 1, admit: 0 })
    } finally {
      env.dispose()
    }
  }
})
