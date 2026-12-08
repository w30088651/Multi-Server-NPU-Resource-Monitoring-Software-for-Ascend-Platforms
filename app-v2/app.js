const icons = {
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  alert: '<path d="M12 9v4M12 17h.01"/><path d="M10.3 3.7 2.6 17a2 2 0 0 0 1.7 3h15.4a2 2 0 0 0 1.7-3L13.7 3.7a2 2 0 0 0-3.4 0Z"/>',
  chip: '<rect x="5" y="5" width="14" height="14" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M9 1v4M15 1v4M9 19v4M15 19v4M1 9h4M1 15h4M19 9h4M19 15h4"/>',
}
function icon(name, size = 17) {
  return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[name]}</svg>`
}
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;',
  })[character])
}

let machines = []
let query = ''
let filter = 'all'
let modal = null
let checking = false
let polling = false
let toastTimer = null
let lastFocused = null
let workerCount = 0
let hostKeyRequest = 0

const grid = document.querySelector('#machine-grid')
const emptyState = document.querySelector('#empty-state')
const dialogRoot = document.querySelector('#dialog-root')
const searchInput = document.querySelector('#search-input')
const statusFilter = document.querySelector('#status-filter')
const checkButton = document.querySelector('#check-button')
const banner = document.querySelector('#monitor-banner')

function usedOn(machine) { return machine.cards.filter((card) => card.status === 'occupied').length }
function processCount(machine) { return machine.cards.reduce((sum, card) => sum + card.processes.length, 0) }
function formatTime(value) {
  if (!value) return '尚未采集'
  return new Date(value).toLocaleString('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  })
}
function formatMemory(value) {
  if (value === null || value === undefined) return '—'
  if (value >= 1024) return `${(value / 1024).toFixed(1)} GB`
  return `${value} MB`
}
function showToast(message, isError = false) {
  const toast = document.querySelector('#toast')
  toast.innerHTML = `${icon(isError ? 'alert' : 'check', 18)} ${escapeHtml(message)}`
  toast.classList.toggle('error', isError)
  toast.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { toast.hidden = true }, 2800)
}
function renderSummary() {
  const cards = machines.flatMap((machine) => machine.cards)
  const used = cards.filter((card) => card.status === 'occupied').length
  document.querySelector('#total-machines').textContent = machines.length
  document.querySelector('#total-cards').textContent = cards.length
  document.querySelector('#total-used').textContent = used
  document.querySelector('#total-free').textContent = cards.length - used
  document.querySelector('#total-issues').textContent = machines.filter((machine) => machine.status === 'error' || machine.status === 'warning').length
}
function visibleMachines() {
  const keyword = query.trim().toLowerCase()
  return machines.filter((machine) => {
    const searchText = [machine.name, machine.ip, machine.model,
      ...machine.cards.flatMap((card) => card.processes.flatMap((process) => [process.pid, process.name]))]
      .join(' ').toLowerCase()
    if (keyword && !searchText.includes(keyword)) return false
    const used = usedOn(machine)
    if (filter === 'free') return machine.cards.length > 0 && used === 0
    if (filter === 'partial') return used > 0 && used < machine.cards.length
    if (filter === 'full') return machine.cards.length > 0 && used === machine.cards.length
    if (filter === 'offline') return machine.status === 'error' || machine.status === 'warning'
    return true
  })
}
function cardPrimary(card) {
  if (card.status === 'free') return '空闲'
  return `${card.processes.length} 个进程`
}
function cardDetail(card) {
  const utilization = card.utilization === null ? '' : ` · AI ${card.utilization}%`
  if (card.status === 'free') return `无计算进程${utilization}`
  const names = [...new Set(card.processes.map((process) => process.name))]
  const processLabel = names.slice(0, 2).join('、') + (names.length > 2 ? ' 等' : '')
  return `${processLabel}${utilization}`
}
function renderMachines() {
  const visible = visibleMachines()
  document.querySelector('#results-count').textContent = machines.length
    ? `显示 ${visible.length} / ${machines.length} 台机器`
    : '正在连接监控服务…'
  emptyState.hidden = visible.length > 0
  grid.hidden = visible.length === 0
  if (!visible.length) {
    const hasFilters = Boolean(query.trim()) || filter !== 'all'
    document.querySelector('#empty-title').textContent = machines.length
      ? (hasFilters ? '没有匹配的机器' : '暂未读取到机器')
      : (banner.hidden ? '正在连接服务器' : '监控暂不可用')
    document.querySelector('#empty-description').textContent = machines.length
      ? (hasFilters ? '尝试更换关键词或清除状态筛选。' : '服务器已配置，但尚未获得 NPU 数据。')
      : (banner.hidden ? '首次连接需要验证 SSH 与 NPU 状态。' : '请根据上方提示检查本地监控服务。')
    document.querySelector('#clear-filters').hidden = !hasFilters
  }
  grid.innerHTML = visible.map((machine) => {
    const used = usedOn(machine)
    const full = machine.cards.length > 0 && used === machine.cards.length
    const cards = machine.cards.map((card) => `
      <button class="npu-card ${card.status}" type="button" data-action="card" data-machine="${escapeHtml(machine.id)}" data-card="${card.index}"
        aria-label="${escapeHtml(machine.ip)} NPU ${card.index}，${card.status === 'free' ? '空闲' : `${card.processes.length} 个进程`}，点击查看详情">
        <span class="npu-title"><span class="status-dot"></span> NPU ${card.index}</span>
        <strong>${escapeHtml(cardPrimary(card))}</strong>
        <span class="npu-detail">${escapeHtml(cardDetail(card))}</span>
      </button>`).join('')
    const badge = machine.cards.length
      ? `<span class="usage-badge ${full ? 'full' : ''}"><strong>${used}</strong> / ${machine.cards.length} 占用</span>`
      : '<span class="usage-badge no-data">无 NPU 数据</span>'
    return `
      <article class="machine-card ${machine.status === 'error' ? 'has-error' : ''}">
        <div class="machine-heading">
          <div>
            <h2>${escapeHtml(machine.name)}</h2>
            <p>${escapeHtml(machine.ip)}:${machine.port} · ${escapeHtml(machine.model)}</p>
            <p class="machine-status ${escapeHtml(machine.status)}"><span class="machine-status-dot"></span>${escapeHtml(machine.message)} · ${escapeHtml(formatTime(machine.lastCheck))}</p>
            ${machine.status === 'error' && machine.lastSuccess ? `<p class="machine-last-success">最后成功采集：${escapeHtml(formatTime(machine.lastSuccess))}；当前占用为未知。</p>` : ''}
          </div>
          ${badge}
        </div>
        ${machine.cards.length ? `<div class="npu-grid">${cards}</div>` : `<div class="node-error"><p>当前节点没有可显示实时 NPU 数据。连接异常将按策略自动重试；认证或主机密钥问题请处理后点击“立即检测”。</p>${machine.errorType === 'HOSTKEY_ERROR' ? `<button class="button secondary host-key-button" type="button" data-action="host-key" data-machine="${escapeHtml(machine.id)}">核验并信任主机密钥</button>` : ''}</div>`}
        <footer class="machine-footer">
          <span>${processCount(machine)} 个计算进程</span>
          <span>只读监控 · 不修改服务器</span>
        </footer>
      </article>`
  }).join('')
}
function renderAll() {
  renderSummary()
  renderMachines()
}

function modalFrame(title, content) {
  return `<div class="modal-backdrop" data-action="backdrop">
    <section class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
      <div class="modal-heading"><h2 id="modal-title">${escapeHtml(title)}</h2>
        <button class="icon-button" type="button" data-action="close-modal" aria-label="关闭对话框">${icon('close', 20)}</button>
      </div>${content}
    </section>
  </div>`
}
function hostKeyModalContent(machine) {
  if (modal.loading) return `<p class="confirm-copy">正在连接 ${escapeHtml(machine.ip)}:${machine.port} 并读取 SSH 主机公钥…<br />此步骤不会发送账号、密码或执行远程命令。</p>${modal.error ? `<p class="form-error" role="alert">${escapeHtml(modal.error)}</p>` : ''}<div class="modal-actions"><button class="button secondary" type="button" data-action="close-modal">取消</button>${modal.error ? '<button class="button primary" type="button" data-action="retry-host-key">重新探测</button>' : ''}</div>`
  const probe = modal.probe
  if (!probe) return ''
  const statusCopy = {
    unknown: '当前 known_hosts 中没有此密钥记录。请通过服务器控制台或管理员核对指纹，确认后再信任。',
    matching: '此密钥与 known_hosts 中已有记录一致，可以继续并重新加载监控连接。',
    mismatch: 'known_hosts 中已存在不同的密钥。为防止服务器身份被替换，本功能不会自动覆盖，请人工核验并处理。',
  }[probe.hostKeyStatus] || '请人工核验主机身份。'
  return `<div class="host-key-identity"><span>服务器</span><strong>${escapeHtml(machine.name)} · ${escapeHtml(probe.host)}</strong><span>密钥类型</span><strong>${escapeHtml(probe.keyType)}</strong></div>
    <div class="fingerprint-block"><span>SHA256 指纹</span><code>${escapeHtml(probe.fingerprintSha256)}</code><span>MD5 指纹</span><code>${escapeHtml(probe.fingerprintMd5)}</code></div>
    <p class="host-key-status ${probe.hostKeyStatus}">${escapeHtml(statusCopy)}</p>
    ${probe.hostKeyStatus !== 'mismatch' ? `<label class="host-key-confirm"><input id="host-key-confirmed" type="checkbox" ${modal.confirmed ? 'checked' : ''} ${modal.busy ? 'disabled' : ''} /><span>我已通过可信渠道核对上述指纹，确认这是目标服务器。</span></label>` : ''}
    ${modal.error ? `<p class="form-error" role="alert">${escapeHtml(modal.error)}</p>` : ''}
    <div class="modal-actions"><button class="button secondary" type="button" data-action="close-modal">取消</button>${probe.hostKeyStatus !== 'mismatch' ? `<button class="button primary" type="button" data-action="trust-host-key" ${!modal.confirmed || modal.busy ? 'disabled' : ''}>${modal.busy ? '正在确认并重启监控…' : (probe.hostKeyStatus === 'matching' ? '重新加载并检测' : '信任并重新连接')}</button>` : ''}</div>`
}
function batchHostKeyModalContent() {
  if (modal.loading) return `<p class="confirm-copy">正在批量读取已启用服务器的 SSH 主机公钥…<br />不会发送账号、密码或执行远程命令。</p>${modal.error ? `<p class="form-error" role="alert">${escapeHtml(modal.error)}</p>` : ''}<div class="modal-actions"><button class="button secondary" type="button" data-action="close-modal">取消</button>${modal.error ? '<button class="button primary" type="button" data-action="retry-batch-host-key">重新探测</button>' : ''}</div>`
  const statusLabels = { unknown: '待核验', matching: '已信任', mismatch: '密钥冲突' }
  const rows = modal.results.map((result) => {
    const machine = machines.find((item) => item.id === result.id)
    if (!machine) return ''
    if (result.error) return `<article class="batch-host-row"><div class="batch-host-heading"><strong>${escapeHtml(machine.name)}</strong><span class="status-pill missing">探测失败</span></div><p>${escapeHtml(machine.ip)}:${machine.port}</p><p class="form-error">${escapeHtml(result.error)}</p></article>`
    const selectable = result.hostKeyStatus === 'unknown'
    return `<article class="batch-host-row"><div class="batch-host-heading"><strong>${escapeHtml(machine.name)}</strong><span class="status-pill ${result.hostKeyStatus === 'matching' ? 'configured' : result.hostKeyStatus === 'mismatch' ? 'missing' : ''}">${statusLabels[result.hostKeyStatus]}</span></div>
      <p>${escapeHtml(result.host)} · ${escapeHtml(result.keyType)}</p><code>${escapeHtml(result.fingerprintSha256)}</code>
      ${result.hostKeyStatus === 'mismatch' ? '<p class="batch-host-warning">已有不同密钥，不会自动覆盖，请人工处理。</p>' : ''}
      ${selectable ? `<label class="batch-host-select"><input type="checkbox" data-host-key-select="${escapeHtml(result.id)}" ${modal.selected.has(result.id) ? 'checked' : ''} ${modal.busy ? 'disabled' : ''} /><span>我已核对此服务器的指纹，选择本次信任</span></label>` : ''}
    </article>`
  }).join('')
  const unknownCount = modal.results.filter((item) => item.hostKeyStatus === 'unknown').length
  const allUnknownSelected = unknownCount > 0 && modal.selected.size === unknownCount
  return `<p class="confirm-copy">共读取 ${modal.results.length} 台服务器。请逐台对照可信渠道提供的指纹；已信任节点无需重复写入。</p>
    ${unknownCount ? `<div class="batch-host-toolbar"><span>待核验 ${unknownCount} 台</span><button class="button secondary" type="button" data-action="select-all-batch-host-key" aria-pressed="${allUnknownSelected}" ${modal.busy ? 'disabled' : ''}>${allUnknownSelected ? '取消全选' : '全选待核验'}</button></div>` : ''}
    <div class="batch-host-list">${rows}</div>
    ${unknownCount ? `<label class="host-key-confirm"><input id="batch-host-key-confirmed" type="checkbox" ${modal.confirmed ? 'checked' : ''} ${modal.busy ? 'disabled' : ''} /><span>我已逐台通过可信渠道核对所有已勾选服务器的指纹。</span></label>` : '<p class="host-key-status">没有可选择的未知密钥。存在冲突或探测失败时，请处理后重新批量核验。</p>'}
    ${modal.error ? `<p class="form-error" role="alert">${escapeHtml(modal.error)}</p>` : ''}
    <div class="modal-actions"><span class="batch-selection-count">已选择 ${modal.selected.size} 台</span><button class="button secondary" type="button" data-action="close-modal">取消</button>${unknownCount ? `<button class="button primary" type="button" data-action="trust-batch-host-key" ${!modal.selected.size || !modal.confirmed || modal.busy ? 'disabled' : ''}>${modal.busy ? '正在复查并写入…' : '信任已勾选并重新连接'}</button>` : ''}</div>`
}
function renderModal() {
  if (!modal) {
    dialogRoot.innerHTML = ''
    document.body.style.overflow = ''
    if (lastFocused?.isConnected) lastFocused.focus()
    return
  }
  if (modal.type === 'batch-host-key') {
    dialogRoot.innerHTML = modalFrame('批量核验主机密钥', batchHostKeyModalContent())
    dialogRoot.querySelector('.modal')?.classList.add('batch-host-modal')
    document.body.style.overflow = 'hidden'
    requestAnimationFrame(() => dialogRoot.querySelector('[data-action="close-modal"]')?.focus())
    return
  }
  const machine = machines.find((item) => item.id === modal.machineId)
  if (modal.type === 'host-key') {
    if (!machine) { modal = null; renderModal(); return }
    dialogRoot.innerHTML = modalFrame('核验主机密钥', hostKeyModalContent(machine))
    document.body.style.overflow = 'hidden'
    requestAnimationFrame(() => dialogRoot.querySelector('[data-action="close-modal"]')?.focus())
    return
  }
  const card = machine?.cards.find((item) => item.index === modal.cardIndex)
  if (!machine || !card) { modal = null; renderModal(); return }
  const processes = card.processes.map((process) => `
    <div class="process-row" role="row">
      <span role="cell">${escapeHtml(process.pid)}</span>
      <strong role="cell">${escapeHtml(process.name)}</strong>
      <span role="cell">${escapeHtml(formatMemory(process.memory))}</span>
    </div>`).join('')
  dialogRoot.innerHTML = modalFrame(`${machine.ip} · NPU ${card.index}`, `
    <div class="card-context">${icon('chip')} 当前状态：${card.status === 'free' ? '空闲' : '使用中'}</div>
    <div class="card-metrics">
      <div><span>NPU Util(%)</span><strong>${card.utilization === null || card.utilization === undefined ? '—' : card.utilization}</strong></div>
      <div><span>Temp(C)</span><strong>${card.temperature === null || card.temperature === undefined ? '—' : card.temperature}</strong></div>
      <div><span>Power(W)</span><strong>${card.power === null || card.power === undefined ? '—' : card.power}</strong></div>
      <div><span>Health</span><strong>${escapeHtml(card.health || '—')}</strong></div>
      <div><span>显存</span><strong>${card.memoryUsed === null ? '—' : `${formatMemory(card.memoryUsed)} / ${formatMemory(card.memoryTotal)}`}</strong></div>
      <div><span>HBM</span><strong>${card.hbmUsed === null ? '—' : `${formatMemory(card.hbmUsed)} / ${formatMemory(card.hbmTotal)}`}</strong></div>
    </div>
    <section class="process-section" aria-label="计算进程">
      <h3>计算进程 <span>${card.processes.length}</span></h3>
      ${card.processes.length ? `<div class="process-table" role="table" aria-label="NPU 进程列表">
        <div class="process-row process-header" role="row"><span role="columnheader">PID</span><span role="columnheader">进程名</span><span role="columnheader">显存</span></div>
        ${processes}
      </div>` : '<p class="no-processes">当前没有计算进程占用此 NPU。</p>'}
    </section>
    <p class="readonly-note">数据来自 npu-smi info。此看板不会创建、停止或释放服务器进程。</p>
    <div class="modal-actions"><button class="button secondary" type="button" data-action="close-modal">关闭</button></div>`)
  document.body.style.overflow = 'hidden'
  requestAnimationFrame(() => dialogRoot.querySelector('[data-action="close-modal"]')?.focus())
}
function openCard(machineId, cardIndex) {
  lastFocused = document.activeElement
  modal = { machineId, cardIndex }
  renderModal()
}
async function openHostKey(machineId) {
  lastFocused = document.activeElement
  const requestId = ++hostKeyRequest
  modal = { type: 'host-key', machineId, loading: true, error: '', confirmed: false, busy: false }
  renderModal()
  try {
    const response = await fetch('/api/servers/host-key/probe', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: machineId }),
    })
    const result = await response.json()
    if (!response.ok) throw new Error(result.error || '主机密钥探测失败')
    if (requestId !== hostKeyRequest || modal?.type !== 'host-key') return
    modal = { ...modal, loading: false, probe: result }
  } catch (error) {
    if (requestId !== hostKeyRequest || modal?.type !== 'host-key') return
    modal.error = error.message
  }
  renderModal()
}
async function openBatchHostKey() {
  if (!machines.length) { showToast('当前没有已启用的监控服务器', true); return }
  lastFocused = document.activeElement
  const requestId = ++hostKeyRequest
  modal = { type: 'batch-host-key', loading: true, results: [], selected: new Set(), confirmed: false, busy: false, error: '' }
  renderModal()
  try {
    const response = await fetch('/api/servers/host-key/batch-probe', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: machines.map((machine) => machine.id) }),
    })
    const result = await response.json()
    if (!response.ok) throw new Error(result.error || '批量主机密钥探测失败')
    if (requestId !== hostKeyRequest || modal?.type !== 'batch-host-key') return
    modal.results = result.results || []
    modal.loading = false
  } catch (error) {
    if (requestId !== hostKeyRequest || modal?.type !== 'batch-host-key') return
    modal.error = error.message
  }
  renderModal()
}
async function trustBatchHostKey() {
  if (modal?.type !== 'batch-host-key' || !modal.selected.size || !modal.confirmed || modal.busy) return
  const requestId = ++hostKeyRequest
  modal.busy = true
  modal.error = ''
  renderModal()
  try {
    const items = modal.results.filter((item) => modal.selected.has(item.id)).map((item) => ({ id: item.id, fingerprint: item.fingerprintSha256 }))
    const response = await fetch('/api/servers/host-key/batch-trust', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ items }),
    })
    const result = await response.json()
    if (!response.ok) throw new Error(result.error || '批量主机密钥确认失败')
    if (requestId !== hostKeyRequest) return
    hostKeyRequest += 1
    modal = null
    renderModal()
    applySnapshot(result.monitor)
    showToast(`已确认 ${items.length} 台服务器，新增 ${result.changedCount} 条主机密钥记录`)
  } catch (error) {
    if (requestId !== hostKeyRequest || modal?.type !== 'batch-host-key') return
    modal.busy = false
    modal.error = error.message
    renderModal()
  }
}
async function trustHostKey() {
  if (!modal?.confirmed || modal.busy || !modal.probe) return
  const requestId = ++hostKeyRequest
  modal.busy = true
  modal.error = ''
  renderModal()
  try {
    const response = await fetch('/api/servers/host-key/trust', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: modal.machineId, fingerprint: modal.probe.fingerprintSha256 }),
    })
    const result = await response.json()
    if (!response.ok) throw new Error(result.error || '主机密钥确认失败')
    if (requestId !== hostKeyRequest) return
    hostKeyRequest += 1
    modal = null
    renderModal()
    applySnapshot(result.monitor)
    showToast(result.changed ? '主机密钥已信任，本版监控已重新启动' : '主机密钥记录已重新加载')
  } catch (error) {
    if (requestId !== hostKeyRequest || modal?.type !== 'host-key') return
    modal.busy = false
    modal.error = error.message
    renderModal()
  }
}
function closeModal() {
  hostKeyRequest += 1
  modal = null
  renderModal()
}

function updateBatchHostKeySelection() {
  if (modal?.type !== 'batch-host-key') return
  const unknownIds = modal.results.filter((item) => item.hostKeyStatus === 'unknown').map((item) => item.id)
  const allUnknownSelected = unknownIds.length > 0 && unknownIds.every((id) => modal.selected.has(id))
  const trustButton = dialogRoot.querySelector('[data-action="trust-batch-host-key"]')
  if (trustButton) trustButton.disabled = !modal.selected.size || !modal.confirmed || modal.busy
  const count = dialogRoot.querySelector('.batch-selection-count')
  if (count) count.textContent = `已选择 ${modal.selected.size} 台`
  const selectAllButton = dialogRoot.querySelector('[data-action="select-all-batch-host-key"]')
  if (selectAllButton) {
    selectAllButton.textContent = allUnknownSelected ? '取消全选' : '全选待核验'
    selectAllButton.setAttribute('aria-pressed', String(allUnknownSelected))
  }
}

searchInput.addEventListener('input', (event) => { query = event.target.value; renderMachines() })
statusFilter.addEventListener('change', (event) => { filter = event.target.value; renderMachines() })
document.querySelector('#clear-filters').addEventListener('click', () => {
  query = ''
  filter = 'all'
  searchInput.value = ''
  statusFilter.value = 'all'
  renderMachines()
  searchInput.focus()
})
grid.addEventListener('click', (event) => {
  const button = event.target.closest('[data-action]')
  if (button?.dataset.action === 'card') openCard(button.dataset.machine, Number(button.dataset.card))
  if (button?.dataset.action === 'host-key') openHostKey(button.dataset.machine)
})
dialogRoot.addEventListener('change', (event) => {
  if (event.target.matches('[data-host-key-select]') && modal?.type === 'batch-host-key') {
    if (event.target.checked) modal.selected.add(event.target.dataset.hostKeySelect)
    else modal.selected.delete(event.target.dataset.hostKeySelect)
  }
  if ((event.target.id === 'batch-host-key-confirmed' || event.target.id === 'host-key-confirmed') && modal) {
    modal.confirmed = event.target.checked
  }
  updateBatchHostKeySelection()
  const button = dialogRoot.querySelector('[data-action="trust-host-key"]')
  if (button) button.disabled = !modal.confirmed || modal.busy
})
dialogRoot.addEventListener('click', (event) => {
  const action = event.target.closest('[data-action]')?.dataset.action
  if (action === 'close-modal' || (action === 'backdrop' && event.target.classList.contains('modal-backdrop'))) closeModal()
  if (action === 'retry-host-key' && modal?.type === 'host-key') openHostKey(modal.machineId)
  if (action === 'retry-batch-host-key') openBatchHostKey()
  if (action === 'select-all-batch-host-key' && modal?.type === 'batch-host-key' && !modal.busy) {
    const unknownIds = modal.results.filter((item) => item.hostKeyStatus === 'unknown').map((item) => item.id)
    const allUnknownSelected = unknownIds.length > 0 && unknownIds.every((id) => modal.selected.has(id))
    modal.selected = allUnknownSelected ? new Set() : new Set(unknownIds)
    dialogRoot.querySelectorAll('[data-host-key-select]').forEach((input) => {
      input.checked = modal.selected.has(input.dataset.hostKeySelect)
    })
    updateBatchHostKeySelection()
  }
  if (action === 'trust-host-key') trustHostKey()
  if (action === 'trust-batch-host-key') trustBatchHostKey()
})
document.querySelector('#batch-host-key-button').addEventListener('click', openBatchHostKey)
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && modal) closeModal()
})

function applySnapshot(snapshot) {
  machines = Array.isArray(snapshot.machines) ? snapshot.machines : []
  workerCount = snapshot.workerCount || 0
  document.querySelector('#config-pending').hidden = !snapshot.pendingChanges
  banner.hidden = !snapshot.globalError
  banner.textContent = snapshot.globalError || ''
  const dot = document.querySelector('#live-dot')
  dot.classList.toggle('error', Boolean(snapshot.globalError))
  document.querySelector('#live-label').textContent = snapshot.lastCheck
    ? `真实监控 · ${workerCount} 个工作线程 · 最后更新 ${formatTime(snapshot.lastCheck)}`
    : (snapshot.initializing ? '真实监控 · 正在按配置启动工作线程' : `真实监控 · ${workerCount} 个工作线程正在采集`)
  renderAll()
}
async function fetchSnapshot() {
  if (polling || checking) return
  polling = true
  try {
    const response = await fetch('/api/npu', { cache: 'no-store' })
    if (!response.ok) throw new Error('snapshot failed')
    applySnapshot(await response.json())
  } catch {
    banner.hidden = false
    banner.textContent = '无法读取本地监控接口。请确认看板服务仍在运行。'
    document.querySelector('#live-dot').classList.add('error')
  } finally {
    polling = false
  }
}
checkButton.addEventListener('click', async () => {
  if (checking) return
  checking = true
  checkButton.disabled = true
  checkButton.querySelector('span').textContent = '检测中'
  checkButton.querySelector('svg').classList.add('spin')
  try {
    const response = await fetch('/api/npu/refresh', { method: 'POST', cache: 'no-store' })
    if (!response.ok) throw new Error('refresh failed')
    const snapshot = await response.json()
    applySnapshot(snapshot)
    const issueCount = snapshot.machines.filter((machine) => machine.status === 'error' || machine.status === 'warning').length
    showToast(issueCount ? `检测完成，${issueCount} 个节点需要处理` : '检测完成，真实 NPU 状态已刷新', Boolean(snapshot.globalError))
  } catch {
    showToast('检测失败，请检查本地看板服务', true)
  } finally {
    checking = false
    checkButton.disabled = false
    checkButton.querySelector('span').textContent = '立即检测'
    checkButton.querySelector('svg').classList.remove('spin')
  }
})

renderAll()
fetchSnapshot()
setInterval(fetchSnapshot, 2000)
document.addEventListener('visibilitychange', () => { if (!document.hidden) fetchSnapshot() })
