import { parentPort, workerData } from 'node:worker_threads'
import { runBridge } from './bridge-client.mjs'

const { node, pythonBin, bridgePath, managerRoot, env } = workerData
const bridge = { pythonBin, bridgePath, managerRoot, env }
const recoverable = new Set(['AUTH_FAILED', 'AUTH_COOLDOWN', 'CONN_ERROR', 'TRANSPORT_ERROR', 'HOSTKEY_ERROR', 'UNKNOWN'])
let initialized = false
let active = false
let lastError = 'INITIALIZING'
let running = false
let stopped = false
let timer = null
let queuedRequest = null
let pollIntervalSeconds = Number(workerData.pollIntervalSeconds) || 2

function postResult(requestId, result) {
  parentPort.postMessage({
    type: 'node', node, requestId,
    checkedAt: new Date().toISOString(), result,
  })
}
function postError(type, requestId, online = false) {
  lastError = type || 'UNKNOWN'
  postResult(requestId, { kind: 'error', errorType: lastError, online })
}
function finishStop() {
  clearTimeout(timer)
  parentPort.postMessage({ type: 'stopped', node })
  parentPort.close()
}
function scheduleNext() {
  if (stopped) return
  clearTimeout(timer)
  // Disconnected nodes keep their independent 5 s reconnect backoff.
  const delay = !active && !['REMOTE_CMD_ERROR', 'TIMEOUT'].includes(lastError) ? 5000 : pollIntervalSeconds * 1000
  timer = setTimeout(() => cycle(), delay)
}

async function initializeConnection() {
  if (lastError === 'HOSTKEY_ERROR') return false
  // Mark the attempt even when authentication fails, so the background loop
  // cannot repeatedly retry a rejected password.
  initialized = true
  try {
    const data = await runBridge(bridge, 'init', node, 190000)
    const result = data.results?.[node]
    if (result?.[0]) {
      initialized = true
      active = true
      lastError = ''
      return true
    }
    active = false
    lastError = String(result?.[2] || 'FAILED:UNKNOWN').replace(/^FAILED:/, '')
  } catch {
    active = false
    lastError = 'BRIDGE_ERROR'
  }
  return false
}

async function cycle(request = {}) {
  if (stopped) { finishStop(); return }
  running = true
  const requestId = request.id || null
  try {
    // Network/Transport failures reconnect automatically. Authentication and
    // host-key failures require an explicit manual refresh after investigation.
    const authenticationBlocked = ['AUTH_FAILED', 'AUTH_COOLDOWN', 'HOSTKEY_ERROR', 'NO_LOCAL_PASSWORD'].includes(lastError)
    const shouldInitialize = !initialized || (!active && (!authenticationBlocked || request.reconnect))
    if (shouldInitialize) await initializeConnection()
    if (!active) {
      postError(lastError, requestId)
      return
    }

    const status = await runBridge(bridge, 'status', node, 30000)
    const row = status.rows?.[node]
    if (row?.state !== 'READY') {
      active = false
      postError(row?.last_error || 'TRANSPORT_ERROR', requestId)
      return
    }

    const data = await runBridge(bridge, 'exec', node, 45000)
    const result = data.results?.[node]
    if (!result) {
      active = false
      postError('BRIDGE_ERROR', requestId)
      return
    }
    if (result.rc === 0) {
      active = true
      lastError = ''
      postResult(requestId, { kind: 'data', result })
      return
    }

    const type = result.error_type || 'UNKNOWN'
    if (recoverable.has(type)) active = false
    postError(type, requestId, type === 'REMOTE_CMD_ERROR' || type === 'TIMEOUT')
  } catch {
    active = false
    postError('BRIDGE_ERROR', requestId)
  } finally {
    running = false
    if (stopped) {
      finishStop()
    } else if (queuedRequest) {
      const next = queuedRequest
      queuedRequest = null
      setImmediate(() => cycle(next))
    } else {
      scheduleNext()
    }
  }
}

parentPort.on('message', (message) => {
  if (message.type === 'stop') {
    stopped = true
    clearTimeout(timer)
    if (!running) finishStop()
    return
  }
  if (message.type === 'settings') {
    pollIntervalSeconds = Number(message.pollIntervalSeconds) || pollIntervalSeconds
    if (!running && !queuedRequest) scheduleNext()
    return
  }
  if (message.type !== 'refresh' || stopped) return
  const request = { id: message.id, reconnect: Boolean(message.reconnect) }
  if (running) {
    queuedRequest = request
    return
  }
  clearTimeout(timer)
  cycle(request)
})

cycle()
