import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const appRoot = dirname(fileURLToPath(import.meta.url))
const defaultManagerRoot = resolve(appRoot, '../ssh-manager-run')
const pythonBin = existsSync(resolve(defaultManagerRoot, '.venv/Scripts/python.exe'))
  ? resolve(defaultManagerRoot, '.venv/Scripts/python.exe') : 'python'
const probePath = resolve(appRoot, 'host_key_probe.py')

export function publicHostKey(probe) {
  return {
    ip: probe.ip, port: probe.port, host: probe.host, keyType: probe.keyType,
    fingerprintSha256: probe.fingerprintSha256, fingerprintMd5: probe.fingerprintMd5,
    hostKeyStatus: probe.hostKeyStatus,
  }
}
async function mapLimit(items, limit, mapper) {
  const results = new Array(items.length)
  let cursor = 0
  async function run() {
    while (cursor < items.length) {
      const index = cursor++
      results[index] = await mapper(items[index], index)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run))
  return results
}

export class HostKeyService {
  constructor(settingsStore, managerRoot = defaultManagerRoot) {
    this.settingsStore = settingsStore
    this.managerRoot = managerRoot
    this.knownHostsPath = resolve(managerRoot, 'known_hosts')
    this.writeQueue = Promise.resolve()
  }

  async rawProbe(server) {
    return new Promise((resolveProbe, reject) => {
      const child = spawn(pythonBin, [probePath], { windowsHide: true, shell: false })
      let stdout = ''
      let settled = false
      const finish = (callback, value) => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        callback(value)
      }
      const timeout = setTimeout(() => { child.kill(); finish(reject, new Error('主机密钥探测超时')) }, 30000)
      child.stdout.on('data', (chunk) => { if (stdout.length < 65536) stdout += chunk.toString('utf8') })
      child.on('error', (error) => finish(reject, error))
      child.on('close', (code) => {
        let data = {}
        try { data = JSON.parse(stdout) } catch { finish(reject, new Error('主机密钥探测结果无效')); return }
        if (code !== 0) finish(reject, new Error(data.error || '主机密钥探测失败'))
        else finish(resolveProbe, data)
      })
      child.stdin.on('error', () => {})
      child.stdin.end(JSON.stringify({ ip: server.ip, port: server.port, managerRoot: this.managerRoot }))
    })
  }
  async probe(server) { return publicHostKey(await this.rawProbe(server)) }
  async probeBatch(servers) {
    return mapLimit(servers, 4, async (server) => {
      try { return { id: server.id, ...(await this.probe(server)), error: '' } }
      catch (error) { return { id: server.id, ip: server.ip, port: server.port, error: error.message } }
    })
  }

  async trustBatch(items) {
    const limit = (await this.settingsStore.get()).maxMonitorServers
    if (!Array.isArray(items) || !items.length || items.length > limit) {
      throw new Error(`批量确认必须选择 1～${limit} 台服务器`)
    }
    const identities = new Set(items.map((item) => `${item.server.ip}:${item.server.port}`))
    if (identities.size !== items.length) throw new Error('批量确认中不能有重复服务器')
    const operation = this.writeQueue.then(async () => {
      // Preflight every host before any write. A changed fingerprint, a mismatch
      // or a network failure aborts the whole batch with no known_hosts changes.
      const probed = await mapLimit(items, 4, async (item) => {
        const current = await this.rawProbe(item.server)
        if (current.fingerprintSha256 !== item.fingerprint) {
          throw new Error(`${item.server.name}（${item.server.ip}）当前密钥与已核对指纹不同，请重新核验`)
        }
        if (current.hostKeyStatus === 'mismatch') {
          throw new Error(`${item.server.name}（${item.server.ip}）在 known_hosts 中已有不同密钥，请人工处理`)
        }
        return current
      })
      const unknown = probed.filter((item) => item.hostKeyStatus === 'unknown')
      let changedCount = 0
      if (unknown.length) {
        let current = ''
        try { current = await readFile(this.knownHostsPath, 'utf8') }
        catch (error) { if (error.code !== 'ENOENT') throw error }
        const lines = current.split(/\r?\n/)
        const additions = []
        for (const item of unknown) {
          const line = `${item.host} ${item.keyType} ${item.keyBase64}`
          if (!lines.includes(line) && !additions.includes(line)) additions.push(line)
        }
        if (additions.length) {
          const separator = current && !current.endsWith('\n') ? '\n' : ''
          const temporary = `${this.knownHostsPath}.${process.pid}.${randomUUID()}.tmp`
          await writeFile(temporary, `${current}${separator}${additions.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 })
          await rename(temporary, this.knownHostsPath)
          changedCount = additions.length
        }
      }
      return {
        results: probed.map((item) => ({ ...publicHostKey(item), hostKeyStatus: 'trusted' })),
        changedCount,
      }
    })
    this.writeQueue = operation.catch(() => {})
    return operation
  }
  async trust(server, expectedFingerprint) {
    const result = await this.trustBatch([{ server, fingerprint: expectedFingerprint }])
    return { ...result.results[0], changed: result.changedCount > 0 }
  }
}
