import http from 'node:http'
import { readFile } from 'node:fs/promises'
import { dirname, extname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { NpuService } from './npu-service.mjs'
import { ServerStore } from './server-store.mjs'
import { HostKeyService } from './host-key-service.mjs'
import { SettingsStore } from './settings-store.mjs'

const root = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
function argument(name, fallback) {
  const index = args.indexOf(name)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}
const host = argument('--host', '127.0.0.1')
const port = Number(argument('--port', '7100'))
const staticFiles = new Map([
  ['/', 'index.html'], ['/index.html', 'index.html'], ['/servers.html', 'servers.html'],
  ['/styles.css', 'styles.css'], ['/management.css', 'management.css'],
  ['/app.js', 'app.js'], ['/servers.js', 'servers.js'], ['/favicon.svg', 'favicon.svg'],
])
const contentTypes = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml',
}
const securityHeaders = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
}

const settingsStore = new SettingsStore()
const store = new ServerStore(settingsStore)
const hostKeys = new HostKeyService(settingsStore)
await store.initialize()
const initialServers = await store.getMonitorServers()
let appliedRevision = store.revision
let monitor = new NpuService(store, initialServers, settingsStore)
let applyPromise = null
let applying = false

function sendJson(response, value, status = 200) {
  response.writeHead(status, {
    ...securityHeaders,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  response.end(JSON.stringify(value))
}
function configuration() {
  return {
    ...store.list(),
    settings: settingsStore.list(),
    appliedRevision,
    pendingChanges: store.revision !== appliedRevision,
    applying,
    monitor: { workerCount: monitor.snapshot().workerCount, lastCheck: monitor.snapshot().lastCheck },
  }
}
function snapshot() {
  return { ...monitor.snapshot(), pendingChanges: store.revision !== appliedRevision, applying }
}
async function readJson(request) {
  if (!String(request.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
    throw new Error('请求必须使用 application/json')
  }
  let size = 0
  const chunks = []
  for await (const chunk of request) {
    size += chunk.length
    if (size > 2 * 1024 * 1024) throw new Error('请求内容不能超过 2 MB')
    chunks.push(chunk)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }
  catch { throw new Error('请求 JSON 格式无效') }
}
async function applyMonitorConfiguration(force = false) {
  if (applyPromise) return applyPromise
  applyPromise = (async () => {
    if (!force && store.revision === appliedRevision) return snapshot()
    applying = true
    try {
      // Validate and decrypt in the backend before disturbing the current workers.
      const nextServers = await store.getMonitorServers()
      const revision = store.revision
      const previous = monitor
      const next = new NpuService(store, nextServers, settingsStore)
      await previous.stop()
      monitor = next
      await next.initialize()
      appliedRevision = revision
      return snapshot()
    } finally {
      applying = false
    }
  })()
  try { return await applyPromise }
  finally { applyPromise = null }
}

const server = http.createServer(async (request, response) => {
  let pathname = '/'
  try {
    pathname = decodeURIComponent(new URL(request.url || '/', 'http://localhost').pathname)
    if (pathname === '/api/npu' && request.method === 'GET') {
      sendJson(response, snapshot())
      return
    }
    if (pathname === '/api/npu/refresh' && request.method === 'POST') {
      sendJson(response, await monitor.refresh({ reconnect: true }))
      return
    }
    if (pathname === '/api/settings' && request.method === 'GET') {
      await settingsStore.get()
      sendJson(response, { settings: settingsStore.list() })
      return
    }
    if (pathname === '/api/settings' && request.method === 'PUT') {
      const body = await readJson(request)
      const enabled = store.list().servers.filter((server) => server.enabled).length
      if (enabled > Number(body.maxMonitorServers)) {
        throw new Error(`当前已启用 ${enabled} 台服务器，请先将至少 ${enabled - Number(body.maxMonitorServers)} 台停用`)
      }
      await settingsStore.update(body)
      await monitor.applySettings()
      sendJson(response, configuration())
      return
    }
    if (pathname === '/api/servers' && request.method === 'GET') {
      await settingsStore.get()
      sendJson(response, configuration())
      return
    }
    if (pathname === '/api/servers' && request.method === 'POST') {
      await store.add(await readJson(request))
      sendJson(response, configuration(), 201)
      return
    }
    const serverMatch = pathname.match(/^\/api\/servers\/([^/]+)$/)
    if (serverMatch && request.method === 'PUT') {
      await store.update(serverMatch[1], await readJson(request))
      sendJson(response, configuration())
      return
    }
    if (serverMatch && request.method === 'DELETE') {
      await store.remove(serverMatch[1])
      sendJson(response, configuration())
      return
    }
    if (pathname === '/api/servers/host-key/batch-probe' && request.method === 'POST') {
      const body = await readJson(request)
      const ids = Array.isArray(body.ids) ? [...new Set(body.ids.map(String))] : []
      const limit = settingsStore.list().maxMonitorServers
      if (!ids.length || ids.length > limit) throw new Error(`批量核验必须选择 1～${limit} 台服务器`)
      sendJson(response, { results: await hostKeys.probeBatch(ids.map((id) => store.getServer(id))) })
      return
    }
    if (pathname === '/api/servers/host-key/batch-trust' && request.method === 'POST') {
      const body = await readJson(request)
      const items = Array.isArray(body.items) ? body.items.map((item) => ({
        server: store.getServer(String(item.id || '')), fingerprint: String(item.fingerprint || ''),
      })) : []
      const result = await hostKeys.trustBatch(items)
      const monitorSnapshot = await applyMonitorConfiguration(true)
      sendJson(response, { ...result, monitor: monitorSnapshot })
      return
    }
    if (pathname === '/api/servers/host-key/probe' && request.method === 'POST') {
      const body = await readJson(request)
      sendJson(response, await hostKeys.probe(store.getServer(String(body.id || ''))))
      return
    }
    if (pathname === '/api/servers/host-key/trust' && request.method === 'POST') {
      const body = await readJson(request)
      const trusted = await hostKeys.trust(store.getServer(String(body.id || '')), String(body.fingerprint || ''))
      // Reload the daemon's known_hosts cache after the user's explicit confirmation.
      const monitorSnapshot = await applyMonitorConfiguration(true)
      sendJson(response, { ...trusted, monitor: monitorSnapshot })
      return
    }
    if (pathname === '/api/servers/import/preview' && request.method === 'POST') {
      const body = await readJson(request)
      sendJson(response, await store.previewImport(String(body.text || '')))
      return
    }
    if (pathname === '/api/servers/import/apply' && request.method === 'POST') {
      const body = await readJson(request)
      await store.applyImport(String(body.text || ''))
      sendJson(response, configuration())
      return
    }
    if (pathname === '/api/monitor/apply' && request.method === 'POST') {
      sendJson(response, await applyMonitorConfiguration())
      return
    }
    if (pathname === '/api/shutdown' && request.method === 'POST') {
      if (request.headers['x-dashboard-command'] !== 'shutdown') {
        sendJson(response, { error: '禁止的关闭请求' }, 403)
        return
      }
      sendJson(response, { ok: true })
      setImmediate(shutdown)
      return
    }
    if (pathname.startsWith('/api/')) {
      sendJson(response, { error: '接口不存在' }, 404)
      return
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      sendJson(response, { error: '不支持的请求方法' }, 405)
      return
    }
    const fileName = staticFiles.get(pathname)
    if (!fileName) {
      response.writeHead(404, { ...securityHeaders, 'Content-Type': 'text/plain; charset=utf-8' })
      response.end('Not found')
      return
    }
    const filePath = resolve(root, fileName)
    const body = await readFile(filePath)
    response.writeHead(200, {
      ...securityHeaders,
      'Content-Type': contentTypes[extname(filePath)] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    })
    response.end(request.method === 'HEAD' ? undefined : body)
  } catch (error) {
    const notFound = error?.code === 'ENOENT'
    sendJson(response, { error: notFound ? '页面不存在' : String(error?.message || '请求处理失败') }, notFound ? 404 : 400)
  }
})

server.listen(port, host, () => {
  console.log(`Shared Compute dashboard v2: http://localhost:${port}`)
  console.log(`Loaded ${store.list().servers.length} managed server(s); ${initialServers.length} enabled for monitoring.`)
  monitor.initialize()
})

let shuttingDown = false
async function shutdown() {
  if (shuttingDown) return
  shuttingDown = true
  console.log('Closing worker threads and only this dashboard instance\'s SSH daemon...')
  const forceExit = setTimeout(() => process.exit(1), 30000)
  forceExit.unref()
  if (applyPromise) await applyPromise.catch(() => {})
  await monitor.stop()
  server.closeAllConnections()
  server.close(() => process.exit(0))
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
