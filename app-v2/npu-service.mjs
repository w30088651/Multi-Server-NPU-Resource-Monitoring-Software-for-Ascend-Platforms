import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { runBridge } from './bridge-client.mjs'

const appRoot = dirname(fileURLToPath(import.meta.url))
const managerRoot = resolve(appRoot, '../ssh-manager-run')
const bridgePath = resolve(appRoot, 'monitor_bridge.py')
const pythonBin = existsSync(resolve(managerRoot, '.venv/Scripts/python.exe'))
  ? resolve(managerRoot, '.venv/Scripts/python.exe')
  : 'python'

const errorMessages = {
  AUTH_FAILED: '认证失败，请检查账号或服务器锁定状态',
  AUTH_COOLDOWN: '认证冷却中，未重复发起密码认证',
  CONN_ERROR: '网络或 SSH 连接异常，将每 5 秒重试',
  TRANSPORT_ERROR: 'SSH 长连接不可用，将每 5 秒重试',
  HOSTKEY_ERROR: '主机密钥异常，该节点已停止连接',
  REMOTE_CMD_ERROR: 'npu-smi 执行失败，SSH 连接保持',
  TIMEOUT: 'npu-smi 查询超时，仅关闭本次 Channel',
  UNKNOWN: 'SSH 连接出现未知异常',
  NO_NPU_DATA: 'SSH 正常，但未解析到 NPU 数据',
  NOT_INITIALIZED: 'SSH 尚未连接',
  INITIALIZING: '正在建立 SSH 长连接',
  NO_LOCAL_PASSWORD: '本地守护进程缺少该节点密码，请重启看板',
  BRIDGE_ERROR: '本地监控服务异常，请点击立即检测重试',
}

function errorMessage(type) {
  return errorMessages[type] || errorMessages.UNKNOWN
}

function createProcess(pid, name, memory = null) {
  return { pid, name: name || '未知进程', memory }
}

export function parseNpuOutput(stdout) {
  const devices = new Map()
  let currentDeviceIndex = null
  const ensureDevice = (index) => {
    if (!devices.has(index)) {
      devices.set(index, {
        index: Number(index), status: 'free', model: '', health: '', processes: [],
        utilization: null, temperature: null, power: null,
        memoryUsed: null, memoryTotal: null, hbmUsed: null, hbmTotal: null,
      })
    }
    return devices.get(index)
  }
  const addProcess = (index, process) => {
    const device = ensureDevice(index)
    if (!device.processes.some((item) => item.pid === process.pid && item.name === process.name)) {
      device.processes.push(process)
    }
  }

  for (const line of String(stdout || '').split(/\r?\n/)) {
    if (!line.trim().startsWith('|')) continue
    const cells = line.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim())

    // Standard process row: | NPU Chip PID Process-Name Memory |
    let match = line.match(/^\|\s*(\d+)\s+\d+\s+(\d+)\s+(\S+)(?:\s+(\d+))?\s*\|?\s*$/)
    if (match) {
      addProcess(match[1], createProcess(match[2], match[3], match[4] ? Number(match[4]) : null))
      continue
    }

    // npu-smi 26.x process row: | NPU | PID | Process name | Memory | Container PID |
    if (cells.length >= 4 && /^\d+$/.test(cells[0]) && /^\d+$/.test(cells[1]) && /\S/.test(cells[2]) && !/^\d+$/.test(cells[2])) {
      addProcess(cells[0], createProcess(cells[1], cells[2], /^\d+$/.test(cells[3]) ? Number(cells[3]) : null))
      continue
    }

    // Pipe-separated process rows with either split or combined NPU/Chip cells.
    if (cells.length >= 5 && /^\d+$/.test(cells[0]) && /^\d+$/.test(cells[1]) && /^\d+$/.test(cells[2])) {
      addProcess(cells[0], createProcess(cells[2], cells[3], /^\d+$/.test(cells[4]) ? Number(cells[4]) : null))
      continue
    }
    if (cells.length >= 4 && /^\d+\s+\d+$/.test(cells[0]) && /^\d+$/.test(cells[1])) {
      const index = cells[0].split(/\s+/)[0]
      addProcess(index, createProcess(cells[1], cells[2], /^\d+$/.test(cells[3]) ? Number(cells[3]) : null))
      continue
    }

    // Newer device row: | NPU | Ascend... | OK | metrics |
    if (cells.length >= 4 && /^\d+$/.test(cells[0]) && /\S/.test(cells[1]) && !/^\d+$/.test(cells[1])) {
      currentDeviceIndex = cells[0]
      const device = ensureDevice(currentDeviceIndex)
      device.model = cells[1]
      device.health = cells[2]
      // The device row contains "Power(W) Temp(C) Hugepages-Usage(page)".
      // Some npu-smi versions split these values into additional cells.
      const powerTemperature = cells.slice(3).join(' ').match(/(\d+(?:\.\d+)?)\s*(?:W)?\s+(\d+(?:\.\d+)?)\s*(?:C)?/i)
      if (powerTemperature) {
        device.power = Number(powerTemperature[1])
        device.temperature = Number(powerTemperature[2])
      }
    }

    // Typical metric row: | NPU [Chip] | PCI | AI MemoryUsed/Total HBMUsed/Total |
    // npu-smi 26.x places the same metrics in column 3 of an indented second row.
    const idMatch = cells[0]?.match(/^(\d+)(?:\s+(\d+))?$/)
    const metricMatch = cells[2]?.match(/^(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)/)
      || cells[3]?.match(/^(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)/)
    const metricDeviceIndex = idMatch?.[1] || currentDeviceIndex
    if (metricDeviceIndex !== null && metricMatch) {
      const device = ensureDevice(metricDeviceIndex)
      device.utilization = Number(metricMatch[1])
      device.memoryUsed = Number(metricMatch[2])
      device.memoryTotal = Number(metricMatch[3])
      device.hbmUsed = Number(metricMatch[4])
      device.hbmTotal = Number(metricMatch[5])
    }
  }

  return [...devices.values()]
    .sort((a, b) => a.index - b.index)
    .map((device) => ({ ...device, status: device.processes.length > 0 ? 'occupied' : 'free' }))
}

export class NpuService {
  constructor(store, preloadedServers = null, settingsStore) {
    this.store = store
    this.preloadedServers = preloadedServers
    this.settingsStore = settingsStore
    this.servers = []
    this.machines = []
    this.workers = new Map()
    this.stateDir = ''
    this.env = null
    this.initializing = true
    this.refreshing = false
    this.lastCheck = null
    this.pollIntervalSeconds = 2
    this.globalError = ''
    this.refreshPromise = null
    this.manualRequest = null
    this.stopped = false
  }

  snapshot() {
    return {
      live: true,
      mode: 'per-node-workers',
      workerCount: this.workers.size,
      initializing: this.initializing,
      refreshing: this.refreshing,
      lastCheck: this.lastCheck,
      intervalSeconds: this.pollIntervalSeconds,
      retrySeconds: 5,
      globalError: this.globalError,
      machines: this.machines,
    }
  }

  async initialize() {
    try {
      this.servers = this.preloadedServers || await this.store.getMonitorServers()
      const settings = await this.settingsStore.get()
      this.pollIntervalSeconds = settings.npuPollIntervalSeconds
      if (!this.servers.length) {
        this.initializing = false
        this.globalError = '尚未启用监控服务器。请在“服务器信息管理”中启用并配置服务器，然后点击“应用到监控”。'
        return this.snapshot()
      }
      const nodes = {}
      const env = { ...process.env, SSH_MANAGER_ROOT: managerRoot }
      delete env.SSH_PASS
      this.servers.forEach((server, index) => {
        const node = `ep${index + 1}`
        nodes[node] = { ip: server.ip, server: index + 1, port: server.port }
        env[`SSH_USER_${node.toUpperCase()}`] = server.user
        env[`SSH_PASS_${node.toUpperCase()}`] = server.password
        this.machines.push({
          id: server.id || node, node, name: server.server, ip: server.ip,
          port: server.port, model: 'Ascend NPU', online: false, lastCheck: null, lastSuccess: null,
          status: 'initializing', errorType: 'INITIALIZING',
          message: errorMessage('INITIALIZING'), cards: [],
        })
      })
      env.SSH_MANAGER_NODES_JSON = JSON.stringify(nodes)
      env.SSH_MANAGER_PARENT_PID = String(process.pid)
      env.SSH_DAEMON_WINDOW_STATE = settings.sshDaemonWindow
      this.stateDir = resolve(managerRoot, '.ssh-manager-instances', `web-${process.pid}-${randomUUID()}`)
      await mkdir(this.stateDir, { recursive: true })
      env.SSH_MANAGER_STATE_DIR = this.stateDir
      this.env = env

      const bridge = { pythonBin, bridgePath, managerRoot, env }
      await runBridge(bridge, 'daemon', '', 40000)
      this.servers.forEach((server, index) => this.createWorker(server, index))
      this.initializing = false
      this.globalError = ''
    } catch {
      this.initializing = false
      this.refreshing = false
      this.globalError = '监控初始化失败。请检查服务器配置、Python 环境和 SSH Manager 后重试。'
      this.machines.forEach((machine) => {
        machine.status = 'error'
        machine.errorType = 'BRIDGE_ERROR'
        machine.message = errorMessage('BRIDGE_ERROR')
        machine.cards = []
      })
    }
    return this.snapshot()
  }

  async applySettings() {
    const settings = await this.settingsStore.get()
    const interval = settings.npuPollIntervalSeconds
    if (interval === this.pollIntervalSeconds) return
    this.pollIntervalSeconds = interval
    for (const worker of this.workers.values()) {
      worker.postMessage({ type: 'settings', pollIntervalSeconds: interval })
    }
  }

  createWorker(server, index) {
    const node = `ep${index + 1}`
    const env = {
      ...process.env,
      SSH_MANAGER_ROOT: managerRoot,
      SSH_MANAGER_STATE_DIR: this.stateDir,
      SSH_MANAGER_NODES_JSON: this.env.SSH_MANAGER_NODES_JSON,
    }
    delete env.SSH_PASS
    for (let item = 1; item <= this.servers.length; item += 1) {
      delete env[`SSH_PASS_EP${item}`]
      delete env[`SSH_USER_EP${item}`]
    }
    env[`SSH_USER_${node.toUpperCase()}`] = server.user
    env[`SSH_PASS_${node.toUpperCase()}`] = server.password

    const worker = new Worker(new URL('./npu-worker.mjs', import.meta.url), {
      workerData: { node, pythonBin, bridgePath, managerRoot, env, pollIntervalSeconds: this.pollIntervalSeconds },
      execArgv: process.execArgv.filter((argument) => !argument.startsWith('--input-type')),
    })
    this.workers.set(node, worker)
    worker.on('message', (message) => {
      if (message.type === 'node') this.applyNodeMessage(message)
    })
    worker.on('error', () => this.markWorkerFailed(node))
    worker.on('exit', () => {
      this.workers.delete(node)
      if (!this.stopped) this.markWorkerFailed(node)
    })
  }

  markWorkerFailed(node) {
    const machine = this.machines.find((item) => item.node === node)
    if (!machine) return
    machine.online = false
    machine.status = 'error'
    machine.errorType = 'BRIDGE_ERROR'
    machine.message = errorMessage('BRIDGE_ERROR')
    machine.cards = []
    machine.lastCheck = new Date().toISOString()
    this.lastCheck = machine.lastCheck
    this.updateGlobalError()
  }

  applyNodeMessage(message) {
    const machine = this.machines.find((item) => item.node === message.node)
    if (!machine) return
    machine.lastCheck = message.checkedAt
    if (!this.lastCheck || new Date(message.checkedAt) > new Date(this.lastCheck)) this.lastCheck = message.checkedAt

    if (message.result.kind === 'data') {
      const cards = parseNpuOutput(message.result.result.stdout)
      machine.cards = cards
      machine.model = cards.find((card) => card.model)?.model || 'Ascend NPU'
      machine.online = true
      machine.lastSuccess = message.checkedAt
      machine.errorType = cards.length ? '' : 'NO_NPU_DATA'
      machine.status = cards.length ? 'ok' : 'warning'
      machine.message = cards.length ? '数据采集正常' : errorMessage('NO_NPU_DATA')
    } else {
      machine.online = Boolean(message.result.online)
      machine.status = 'error'
      machine.errorType = message.result.errorType || 'UNKNOWN'
      machine.message = errorMessage(machine.errorType)
      // Old NPU values are not presented as current occupancy.
      machine.cards = []
    }
    this.updateGlobalError()
    this.resolveManualRequest(message.node, message.requestId)
  }

  updateGlobalError() {
    const allFailed = this.machines.length > 0 && this.machines.every((machine) => machine.status === 'error')
    this.globalError = allFailed ? '所有节点当前均不可用。网络节点将自动重试；认证或主机密钥问题请人工处理后点击立即检测。' : ''
  }

  resolveManualRequest(node, requestId) {
    const request = this.manualRequest
    if (!request || request.id !== requestId) return
    request.pending.delete(node)
    if (request.pending.size) return
    clearTimeout(request.timeout)
    this.manualRequest = null
    this.refreshing = false
    this.updateGlobalError()
    request.resolve(this.snapshot())
  }

  async refresh({ reconnect = false } = {}) {
    if (this.refreshPromise) return this.refreshPromise
    if (this.initializing || this.stopped || !this.env) return this.snapshot()
    this.refreshPromise = this.performManualRefresh(reconnect).finally(() => { this.refreshPromise = null })
    return this.refreshPromise
  }

  async performManualRefresh(reconnect) {
    this.refreshing = true
    try {
      await runBridge({ pythonBin, bridgePath, managerRoot, env: this.env }, 'daemon', '', 40000)
    } catch {
      this.refreshing = false
      this.globalError = errorMessage('BRIDGE_ERROR')
      return this.snapshot()
    }
    if (!this.workers.size) {
      this.refreshing = false
      return this.snapshot()
    }

    return new Promise((resolveRequest) => {
      const id = randomUUID()
      const timeout = setTimeout(() => {
        if (this.manualRequest?.id !== id) return
        this.manualRequest = null
        this.refreshing = false
        this.globalError = '部分节点未在本次检测时限内返回，独立线程仍会继续运行。'
        resolveRequest(this.snapshot())
      }, 30000)
      this.manualRequest = { id, pending: new Set(this.workers.keys()), resolve: resolveRequest, timeout }
      for (const worker of this.workers.values()) worker.postMessage({ type: 'refresh', id, reconnect })
    })
  }

  async stopWorker(node, worker) {
    return new Promise((resolveStop) => {
      let finished = false
      const finish = () => {
        if (finished) return
        finished = true
        clearTimeout(timeout)
        worker.off('message', onMessage)
        worker.off('exit', finish)
        resolveStop()
      }
      const onMessage = (message) => { if (message.type === 'stopped') finish() }
      const timeout = setTimeout(() => { worker.terminate().then(finish) }, 12000)
      worker.on('message', onMessage)
      worker.once('exit', finish)
      try { worker.postMessage({ type: 'stop' }) } catch { finish() }
      if (!this.workers.has(node)) finish()
    })
  }

  async stop() {
    if (this.stopped) return
    this.stopped = true
    this.refreshing = false
    if (this.manualRequest) {
      clearTimeout(this.manualRequest.timeout)
      this.manualRequest.resolve(this.snapshot())
      this.manualRequest = null
    }
    await Promise.all([...this.workers].map(([node, worker]) => this.stopWorker(node, worker)))
    this.workers.clear()
    if (!this.env) return
    try {
      await runBridge({ pythonBin, bridgePath, managerRoot, env: this.env }, 'stop', '', 15000)
    } catch { /* Only this instance was targeted. */ }
  }
}
