import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const appRoot = dirname(fileURLToPath(import.meta.url))
const managerRoot = resolve(appRoot, '../ssh-manager-run')
const dataDir = resolve(appRoot, 'data')
const serversPath = resolve(dataDir, 'servers.json')
const credentialsPath = resolve(dataDir, 'credentials.json')
const sourceServiceInfo = resolve(appRoot, '../service_info.txt')
const vaultPath = resolve(appRoot, 'credential_vault.py')
const pythonBin = existsSync(resolve(managerRoot, '.venv/Scripts/python.exe'))
  ? resolve(managerRoot, '.venv/Scripts/python.exe')
  : 'python'

function validIp(ip) {
  const parts = String(ip).split('.')
  return parts.length === 4 && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
}
function cleanText(value, maxLength = 200) {
  return String(value ?? '').trim().slice(0, maxLength)
}
function keyOf(server) { return `${server.ip}:${server.port || 22}` }

export function parseServiceInfo(text) {
  const entries = []
  const errors = []
  const seen = new Set()
  String(text).split(/\r?\n/).forEach((line, index) => {
    const lineNumber = index + 1
    if (!/^\s*\|/.test(line) || !/\d{1,3}(?:\.\d{1,3}){3}/.test(line)) return
    const cells = line.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim().replace(/^`|`$/g, '').trim())
    if (cells.length < 4) {
      errors.push({ line: lineNumber, message: '表格列不足，需要名称、IP、账号和密码' })
      return
    }
    const [name, ip, username, password] = cells
    if (!name || !validIp(ip) || !username || !password) {
      errors.push({ line: lineNumber, message: '名称、有效 IPv4、账号和密码均不能为空' })
      return
    }
    if (seen.has(ip)) {
      errors.push({ line: lineNumber, message: '导入文件中存在重复 IP' })
      return
    }
    seen.add(ip)
    entries.push({ line: lineNumber, name, ip, port: 22, username, password })
  })
  if (!entries.length && !errors.length) errors.push({ line: 0, message: '没有找到有效的 Markdown 服务器行' })
  return { entries, errors }
}

async function vault(command, value) {
  return new Promise((resolveValue, reject) => {
    const child = spawn(pythonBin, [vaultPath, command], { windowsHide: true, shell: false })
    let output = ''
    child.stdout.on('data', (chunk) => { output += chunk.toString() })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolveValue(output)
      else reject(new Error('本地加密组件执行失败'))
    })
    child.stdin.on('error', reject)
    child.stdin.end(Buffer.from(value, 'utf8'))
  })
}

export class ServerStore {
  constructor(settingsStore) {
    this.settingsStore = settingsStore
    this.data = { version: 1, revision: 0, updatedAt: null, servers: [] }
    this.credentials = {}
    this.writeQueue = Promise.resolve()
  }

  async monitorLimit() {
    return (await this.settingsStore.get()).maxMonitorServers
  }

  async initialize() {
    await this.settingsStore.initialize()
    await mkdir(dataDir, { recursive: true })
    if (existsSync(serversPath)) {
      this.data = JSON.parse(await readFile(serversPath, 'utf8'))
      if (existsSync(credentialsPath)) {
        const saved = JSON.parse(await readFile(credentialsPath, 'utf8'))
        this.credentials = saved.credentials || {}
      }
      return
    }
    // A fresh source checkout starts empty. Real credentials must never be
    // committed; users can add servers in the UI or import service_info.txt.
    if (!existsSync(sourceServiceInfo)) return
    const source = await readFile(sourceServiceInfo, 'utf8')
    await this.applyImport(source)
  }

  get revision() { return this.data.revision }

  getServer(id) {
    const server = this.data.servers.find((item) => item.id === id)
    if (!server) throw new Error('服务器不存在或已删除')
    return { ...server }
  }

  sanitize(server) {
    return { ...server, passwordConfigured: Boolean(this.credentials[server.id]) }
  }
  list() {
    return {
      version: this.data.version,
      revision: this.data.revision,
      updatedAt: this.data.updatedAt,
      servers: this.data.servers.map((server) => this.sanitize(server)),
    }
  }

  async atomicWrite(path, value) {
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
    await writeFile(temporary, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 })
    await rename(temporary, path)
  }
  async persist() {
    await this.atomicWrite(serversPath, this.data)
    await this.atomicWrite(credentialsPath, { version: 1, credentials: this.credentials })
  }
  mutate(operation) {
    const result = this.writeQueue.then(async () => {
      const value = await operation()
      this.data.revision += 1
      this.data.updatedAt = new Date().toISOString()
      await this.persist()
      return value
    })
    this.writeQueue = result.catch(() => {})
    return result
  }

  normalize(input, existing = null) {
    const server = {
      name: cleanText(input.name ?? existing?.name, 100),
      ip: cleanText(input.ip ?? existing?.ip, 45),
      port: Number(input.port ?? existing?.port ?? 22),
      username: cleanText(input.username ?? existing?.username, 100),
      model: cleanText(input.model ?? existing?.model, 100),
      npuCount: input.npuCount === '' || input.npuCount === null
        ? null : input.npuCount === undefined ? (existing?.npuCount ?? null) : Number(input.npuCount),
      enabled: input.enabled === undefined ? (existing?.enabled ?? true) : Boolean(input.enabled),
      notes: cleanText(input.notes ?? existing?.notes, 500),
    }
    if (!server.name || !validIp(server.ip) || !server.username) throw new Error('服务器名称、有效 IPv4 和登录账号不能为空')
    if (!Number.isInteger(server.port) || server.port < 1 || server.port > 65535) throw new Error('SSH 端口必须为 1～65535')
    if (server.npuCount !== null && (!Number.isInteger(server.npuCount) || server.npuCount < 1 || server.npuCount > 128)) {
      throw new Error('NPU 卡数必须为 1～128，或留空')
    }
    return server
  }
  assertUnique(server, excludeId = '') {
    if (this.data.servers.some((item) => item.id !== excludeId && keyOf(item) === keyOf(server))) {
      throw new Error('相同 IP 和端口的服务器已存在')
    }
  }

  async add(input) {
    return this.mutate(async () => {
      const server = this.normalize(input)
      this.assertUnique(server)
      const limit = await this.monitorLimit()
      if (server.enabled && this.data.servers.filter((item) => item.enabled).length >= limit) {
        throw new Error(`同时启用监控的服务器不能超过 ${limit} 台`)
      }
      const password = String(input.password || '')
      if (!password) throw new Error('新增服务器必须配置密码')
      const now = new Date().toISOString()
      const record = { id: `srv_${randomUUID()}`, ...server, createdAt: now, updatedAt: now }
      this.credentials[record.id] = await vault('protect', password)
      this.data.servers.push(record)
      return this.sanitize(record)
    })
  }

  async update(id, input) {
    return this.mutate(async () => {
      const record = this.data.servers.find((item) => item.id === id)
      if (!record) throw new Error('服务器不存在或已删除')
      const server = this.normalize(input, record)
      this.assertUnique(server, id)
      const limit = await this.monitorLimit()
      if (server.enabled && !record.enabled && this.data.servers.filter((item) => item.enabled).length >= limit) {
        throw new Error(`同时启用监控的服务器不能超过 ${limit} 台`)
      }
      const password = String(input.password || '')
      if (password) this.credentials[id] = await vault('protect', password)
      Object.assign(record, server, { updatedAt: new Date().toISOString() })
      return this.sanitize(record)
    })
  }

  async remove(id) {
    return this.mutate(async () => {
      const index = this.data.servers.findIndex((item) => item.id === id)
      if (index < 0) throw new Error('服务器不存在或已删除')
      const [removed] = this.data.servers.splice(index, 1)
      delete this.credentials[id]
      return this.sanitize(removed)
    })
  }

  async buildImport(text) {
    const parsed = parseServiceInfo(text)
    const items = []
    for (const entry of parsed.entries) {
      const existing = this.data.servers.find((server) => keyOf(server) === keyOf(entry))
      if (!existing) {
        items.push({ ...entry, password: undefined, action: 'add', changes: ['新增服务器'] })
        continue
      }
      const changes = []
      for (const field of ['name', 'ip', 'port', 'username']) {
        if (existing[field] !== entry[field]) changes.push({ name: '名称', ip: 'IP', port: '端口', username: '账号' }[field])
      }
      let passwordChanged = true
      if (this.credentials[existing.id]) {
        const current = await vault('unprotect', this.credentials[existing.id])
        passwordChanged = Buffer.from(current, 'utf8').toString('utf8') !== entry.password
      }
      if (passwordChanged) changes.push('密码')
      items.push({
        line: entry.line, name: entry.name, ip: entry.ip, port: entry.port,
        username: entry.username, action: changes.length ? 'update' : 'unchanged', changes,
      })
    }
    return {
      items,
      errors: parsed.errors,
      summary: {
        add: items.filter((item) => item.action === 'add').length,
        update: items.filter((item) => item.action === 'update').length,
        unchanged: items.filter((item) => item.action === 'unchanged').length,
        errors: parsed.errors.length,
      },
    }
  }

  async previewImport(text) { return this.buildImport(text) }

  async applyImport(text) {
    const preview = await this.buildImport(text)
    if (preview.errors.length) throw new Error('导入文件包含错误，请修正后重新导入')
    if (!preview.items.length) throw new Error('没有可导入的服务器')
    const parsed = parseServiceInfo(text)
    const limit = await this.monitorLimit()
    await this.mutate(async () => {
      for (const entry of parsed.entries) {
        const existing = this.data.servers.find((server) => keyOf(server) === keyOf(entry))
        if (existing) {
          Object.assign(existing, {
            name: entry.name, ip: entry.ip, port: entry.port, username: entry.username,
            updatedAt: new Date().toISOString(),
          })
          this.credentials[existing.id] = await vault('protect', entry.password)
        } else {
          const now = new Date().toISOString()
          const record = {
            id: `srv_${randomUUID()}`, name: entry.name, ip: entry.ip, port: entry.port,
            username: entry.username, model: '', npuCount: null,
            enabled: this.data.servers.filter((server) => server.enabled).length < limit,
            notes: '从 service_info.txt 导入', createdAt: now, updatedAt: now,
          }
          this.credentials[record.id] = await vault('protect', entry.password)
          this.data.servers.push(record)
        }
      }
    })
    return { ...preview, configuration: this.list() }
  }

  async getMonitorServers() {
    const enabled = this.data.servers.filter((server) => server.enabled)
    const limit = await this.monitorLimit()
    if (enabled.length > limit) throw new Error(`同时启用监控的服务器不能超过 ${limit} 台`)
    const servers = []
    for (const server of enabled) {
      const encrypted = this.credentials[server.id]
      if (!encrypted) throw new Error(`${server.name}（${server.ip}）尚未配置密码`)
      servers.push({
        id: server.id, server: server.name, ip: server.ip, port: server.port,
        user: server.username,
        password: await vault('unprotect', encrypted),
      })
    }
    return servers
  }
}
