import { spawn } from 'node:child_process'

export function runBridge({ pythonBin, bridgePath, managerRoot, env }, command, argument = '', timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    const child = spawn(pythonBin, [bridgePath, command, argument].filter(Boolean), {
      cwd: managerRoot,
      env,
      windowsHide: true,
      shell: false,
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else resolve(value)
    }
    const timer = setTimeout(() => {
      child.kill()
      finish(new Error(`bridge ${command} timed out`))
    }, timeoutMs)
    child.stdout.on('data', (chunk) => { if (stdout.length < 8_000_000) stdout += chunk.toString() })
    child.stderr.on('data', (chunk) => { if (stderr.length < 2000) stderr += chunk.toString() })
    child.on('error', (error) => finish(error))
    child.on('close', (code) => {
      if (code !== 0) {
        finish(new Error(`bridge ${command} failed${stderr ? `: ${stderr.slice(0, 160)}` : ''}`))
        return
      }
      try { finish(null, JSON.parse(stdout)) } catch { finish(new Error(`bridge ${command} returned invalid JSON`)) }
    })
  })
}
