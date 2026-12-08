import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const appRoot = dirname(fileURLToPath(import.meta.url))
const settingsPath = resolve(appRoot, 'data', 'settings.json')
const defaults = {
  version: 1,
  lastPort: 7100,
  maxMonitorServers: 8,
  sshDaemonWindow: 'minimized',
  npuPollIntervalSeconds: 2,
}
const windowStates = new Set(['hidden', 'minimized', 'maximized', 'normal'])

function integer(value, fallback, min, max, strict, name) {
  const number = Number(value)
  if (Number.isInteger(number) && number >= min && number <= max) return number
  if (strict) throw new Error(`${name}必须是 ${min}～${max} 的整数`)
  return fallback
}
function normalize(value, strict = false) {
  const input = value && typeof value === 'object' ? value : {}
  const windowState = String(input.sshDaemonWindow || '')
  if (strict && !windowStates.has(windowState)) throw new Error('SSH 守护进程窗口状态无效')
  return {
    version: 1,
    lastPort: integer(input.lastPort, defaults.lastPort, 1, 65535, strict, '上次使用端口'),
    maxMonitorServers: integer(input.maxMonitorServers, defaults.maxMonitorServers, 1, 128, strict, '最多监控服务器数量'),
    sshDaemonWindow: windowStates.has(windowState) ? windowState : defaults.sshDaemonWindow,
    npuPollIntervalSeconds: integer(input.npuPollIntervalSeconds, defaults.npuPollIntervalSeconds, 1, 3600, strict, 'npu-smi 查询间隔'),
  }
}

export class SettingsStore {
  constructor() {
    this.current = { ...defaults }
    this.writeQueue = Promise.resolve()
  }

  async initialize() {
    await mkdir(dirname(settingsPath), { recursive: true })
    await this.get()
  }

  list() { return { ...this.current } }

  async get() {
    try {
      this.current = normalize(JSON.parse(await readFile(settingsPath, 'utf8')))
    } catch (error) {
      if (error.code === 'ENOENT') await this.write(this.current)
      else if (error instanceof SyntaxError) throw new Error('系统参数文件格式无效，请检查 data/settings.json')
      else throw error
    }
    return this.list()
  }

  async update(input) {
    const operation = this.writeQueue.then(async () => {
      const latest = await this.get()
      const next = normalize({
        ...latest,
        maxMonitorServers: input.maxMonitorServers,
        sshDaemonWindow: input.sshDaemonWindow,
        npuPollIntervalSeconds: input.npuPollIntervalSeconds ?? latest.npuPollIntervalSeconds,
      }, true)
      await this.write(next)
      this.current = next
      return this.list()
    })
    this.writeQueue = operation.catch(() => {})
    return operation
  }

  async write(value) {
    const temporary = `${settingsPath}.${process.pid}.${randomUUID()}.tmp`
    await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    await rename(temporary, settingsPath)
  }
}
