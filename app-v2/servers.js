const icons = {
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  alert: '<path d="M12 9v4M12 17h.01"/><path d="M10.3 3.7 2.6 17a2 2 0 0 0 1.7 3h15.4a2 2 0 0 0 1.7-3L13.7 3.7a2 2 0 0 0-3.4 0Z"/>',
}
function icon(name, size = 18) {
  return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[name]}</svg>`
}
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;',
  })[character])
}

let servers = []
let settings = { lastPort: 7100, maxMonitorServers: 8, sshDaemonWindow: 'minimized', npuPollIntervalSeconds: 2 }
let settingsBusy = false
let query = ''
let filter = 'all'
let revision = 0
let pendingChanges = false
let applying = false
let loading = true
let busy = false
let modal = null
let importText = ''
let importFileName = ''
let importPreview = null
let toastTimer = null
let lastFocused = null

const dialogRoot = document.querySelector('#dialog-root')
const fileInput = document.querySelector('#import-file')
const importButton = document.querySelector('#import-button')
const addButton = document.querySelector('#add-button')
const applyButton = document.querySelector('#apply-button')
const tableWrap = document.querySelector('#table-wrap')
const cardList = document.querySelector('#server-cards')
const emptyState = document.querySelector('#server-empty')
const searchInput = document.querySelector('#server-search')
const filterSelect = document.querySelector('#server-filter')
const settingsForm = document.querySelector('#settings-form')
const saveSettingsButton = document.querySelector('#save-settings-button')

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
    cache: 'no-store',
  })
  let data = {}
  try { data = await response.json() } catch { /* Handled as a request failure below. */ }
  if (!response.ok) throw new Error(data.error || `请求失败（${response.status}）`)
  return data
}
function applyConfiguration(data) {
  servers = Array.isArray(data.servers) ? data.servers : []
  revision = Number(data.revision || 0)
  pendingChanges = Boolean(data.pendingChanges)
  applying = Boolean(data.applying)
  if (data.settings) {
    settings = data.settings
    renderSettings()
  }
  loading = false
  renderSummary()
  renderList()
}
function showToast(message, isError = false) {
  const toast = document.querySelector('#toast')
  toast.innerHTML = `${icon(isError ? 'alert' : 'check')} ${escapeHtml(message)}`
  toast.classList.toggle('error', isError)
  toast.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { toast.hidden = true }, 3500)
}
function isIncomplete(server) {
  return !server.passwordConfigured || !server.model || !server.npuCount
}
function visibleServers() {
  const keyword = query.trim().toLowerCase()
  return servers.filter((server) => {
    const searchText = [server.name, server.ip, server.port, server.username, server.model, server.notes].join(' ').toLowerCase()
    if (keyword && !searchText.includes(keyword)) return false
    if (filter === 'enabled') return server.enabled
    if (filter === 'disabled') return !server.enabled
    if (filter === 'no-password') return !server.passwordConfigured
    if (filter === 'incomplete') return isIncomplete(server)
    return true
  })
}
function renderSettings() {
  document.querySelector('#last-port').textContent = settings.lastPort
  document.querySelector('#max-monitor-servers').value = settings.maxMonitorServers
  document.querySelector('#ssh-daemon-window').value = settings.sshDaemonWindow
  document.querySelector('#npu-poll-interval').value = settings.npuPollIntervalSeconds
  saveSettingsButton.disabled = settingsBusy
  saveSettingsButton.textContent = settingsBusy ? '正在保存…' : '保存系统参数'
}
function renderSummary() {
  document.querySelector('#server-total').textContent = servers.length
  document.querySelector('#monitor-limit').textContent = `最多 ${settings.maxMonitorServers} 台`
  document.querySelector('#enabled-total').textContent = servers.filter((server) => server.enabled).length
  document.querySelector('#credential-total').textContent = servers.filter((server) => server.passwordConfigured).length
  document.querySelector('#revision-total').textContent = revision ? `r${revision}` : '—'
  document.querySelector('#save-status').textContent = applying ? '正在应用配置' : pendingChanges ? '有未应用变更' : '已与监控同步'
  document.querySelector('#pending-notice').hidden = !pendingChanges && !applying
  applyButton.disabled = applying || busy
  applyButton.textContent = applying ? '正在应用…' : '应用到监控'
}
function enableControl(server) {
  return `<label class="enable-control" title="${server.enabled ? '关闭后，应用配置将停止监控此服务器' : '启用后，应用配置将监控此服务器'}">
    <input type="checkbox" data-action="toggle" data-id="${escapeHtml(server.id)}" ${server.enabled ? 'checked' : ''} ${busy ? 'disabled' : ''} aria-label="${server.enabled ? '停用' : '启用'} ${escapeHtml(server.name)}" />
    <span class="toggle-track" aria-hidden="true"></span><span class="toggle-label">${server.enabled ? '启用' : '停用'}</span>
  </label>`
}
function actionButtons(server) {
  return `<div class="row-actions"><button type="button" data-action="edit" data-id="${escapeHtml(server.id)}">编辑</button><button class="delete-server" type="button" data-action="delete" data-id="${escapeHtml(server.id)}">删除</button></div>`
}
function credentialBadge(server) {
  return `<span class="status-pill ${server.passwordConfigured ? 'configured' : 'missing'}">${server.passwordConfigured ? '已配置' : '未配置'}</span>`
}
function renderList() {
  const visible = visibleServers()
  document.querySelector('#server-count').textContent = loading ? '正在加载服务器配置…' : `显示 ${visible.length} / ${servers.length} 台服务器`
  document.querySelector('#server-rows').innerHTML = visible.map((server) => `<tr>
    <td>${enableControl(server)}</td>
    <td><strong class="server-name">${escapeHtml(server.name)}</strong>${server.notes ? `<span class="server-notes">${escapeHtml(server.notes)}</span>` : ''}</td>
    <td><span class="server-address">${escapeHtml(server.ip)}:${server.port}</span><span class="server-account">${escapeHtml(server.username)}</span></td>
    <td><span class="npu-config">${escapeHtml(server.model || '型号待完善')}</span><small>${server.npuCount ? `${server.npuCount} 张卡` : '卡数待完善'}</small></td>
    <td>${credentialBadge(server)}</td><td>${actionButtons(server)}</td>
  </tr>`).join('')
  cardList.innerHTML = visible.map((server) => `<article class="server-item">
    <div class="server-item-heading"><h2>${escapeHtml(server.name)}</h2>${enableControl(server)}</div>
    <dl><dt>地址</dt><dd class="server-address">${escapeHtml(server.ip)}:${server.port}</dd><dt>账号</dt><dd>${escapeHtml(server.username)}</dd><dt>NPU</dt><dd>${escapeHtml(server.model || '型号待完善')} · ${server.npuCount ? `${server.npuCount} 张卡` : '卡数待完善'}</dd><dt>密码</dt><dd>${credentialBadge(server)}</dd>${server.notes ? `<dt>备注</dt><dd>${escapeHtml(server.notes)}</dd>` : ''}</dl>
    ${actionButtons(server)}
  </article>`).join('')
  tableWrap.hidden = loading || !visible.length
  cardList.hidden = loading || !visible.length
  emptyState.hidden = loading || visible.length > 0
  if (!loading && !visible.length) {
    const hasFilters = Boolean(query.trim()) || filter !== 'all'
    document.querySelector('#server-empty-title').textContent = servers.length && hasFilters ? '没有匹配的服务器' : '还没有服务器配置'
    document.querySelector('#server-empty-description').textContent = servers.length && hasFilters ? '请更换关键词或清除筛选条件。' : '点击“新增服务器”，或从 service_info.txt 导入。'
    document.querySelector('#reset-filters').hidden = !hasFilters
  }
}
async function loadConfiguration() {
  try { applyConfiguration(await api('/api/servers')) }
  catch (error) {
    loading = false
    document.querySelector('#server-empty-title').textContent = '配置读取失败'
    document.querySelector('#server-empty-description').textContent = error.message
    emptyState.hidden = false
    tableWrap.hidden = true
    cardList.hidden = true
    showToast(error.message, true)
  }
}

function modalFrame(title, content, wide = false) {
  return `<div class="modal-backdrop" data-action="backdrop"><section class="modal ${wide ? 'wide-modal' : ''}" role="dialog" aria-modal="true" aria-labelledby="modal-title">
    <div class="modal-heading"><h2 id="modal-title">${escapeHtml(title)}</h2><button class="icon-button" type="button" data-action="close-modal" aria-label="关闭对话框">${icon('close', 20)}</button></div>${content}
  </section></div>`
}
function formError() {
  return modal?.error ? `<p class="form-error" role="alert">${escapeHtml(modal.error)}</p>` : ''
}
function editorContent(server) {
  const editing = Boolean(server)
  const value = (key, fallback = '') => escapeHtml(server?.[key] ?? fallback)
  return `<form class="modal-form ${busy ? 'modal-busy' : ''}" id="server-form">
    <div class="form-grid two-columns">
      <label>服务器名称<input name="name" required maxlength="100" value="${value('name')}" autocomplete="off" /></label>
      <label>IP 地址<input name="ip" required maxlength="45" value="${value('ip')}" inputmode="decimal" placeholder="192.0.2.10" autocomplete="off" /></label>
      <label>SSH 端口<input name="port" required type="number" min="1" max="65535" value="${value('port', 22)}" /></label>
      <label>登录账号<input name="username" required maxlength="100" value="${value('username')}" autocomplete="off" /></label>
      <label>登录密码<input name="password" type="password" ${editing ? '' : 'required'} maxlength="1000" value="" placeholder="${editing ? '留空则保留当前密码' : '输入服务器密码'}" autocomplete="new-password" /><span class="field-help">密码仅提交给本机后端，并采用 Windows DPAPI 加密保存。</span></label>
      <label>NPU 型号<input name="model" maxlength="100" value="${value('model')}" placeholder="例如 Ascend 910B" autocomplete="off" /></label>
      <label>NPU 卡数<input name="npuCount" type="number" min="1" max="128" value="${value('npuCount')}" placeholder="可留空" /></label>
      <label class="checkbox-field"><input name="enabled" type="checkbox" ${server?.enabled ?? true ? 'checked' : ''} /><span>启用此服务器的 NPU 监控</span></label>
    </div>
    <label>备注<textarea name="notes" maxlength="500" placeholder="可选，最多 500 字">${value('notes')}</textarea></label>
    ${formError()}
    <div class="modal-actions"><button class="button secondary" type="button" data-action="close-modal">取消</button><button class="button primary" type="submit" ${busy ? 'disabled' : ''}>${busy ? '正在保存…' : '保存配置'}</button></div>
  </form>`
}
function importContent() {
  const preview = importPreview
  if (!preview) return '<p>正在分析文件…</p>'
  const errors = preview.errors.length ? `<div class="import-errors" role="alert"><strong>存在 ${preview.errors.length} 处错误，本次导入不会写入任何数据。</strong><ul>${preview.errors.map((error) => `<li>第 ${error.line || '?'} 行：${escapeHtml(error.message)}</li>`).join('')}</ul></div>` : ''
  const rows = preview.items.map((item) => `<div class="import-row"><span>${escapeHtml(item.name)} · ${escapeHtml(item.ip)}:${item.port}</span><span class="action-label ${item.action}">${{ add: '新增', update: '更新', unchanged: '无变化' }[item.action]}</span><small>${escapeHtml((item.changes || []).join('、'))} · 账号 ${escapeHtml(item.username)}</small></div>`).join('')
  return `<p class="confirm-copy">文件：<strong>${escapeHtml(importFileName)}</strong><br />按 IP + 端口匹配现有记录；导入只更新名称、账号和密码，不覆盖启用状态、型号、卡数及备注。</p>
    <div class="import-summary"><div><strong>${preview.summary.add}</strong><span>新增</span></div><div><strong>${preview.summary.update}</strong><span>更新</span></div><div><strong>${preview.summary.unchanged}</strong><span>无变化</span></div><div><strong>${preview.summary.errors}</strong><span>错误</span></div></div>
    ${errors}${rows ? `<div class="import-list">${rows}</div>` : ''}${formError()}
    <div class="modal-actions"><button class="button secondary" type="button" data-action="close-modal">取消</button><button class="button primary" type="button" data-action="confirm-import" ${busy || preview.errors.length || !preview.items.length ? 'disabled' : ''}>${busy ? '正在导入…' : '确认导入'}</button></div>`
}
function renderModal() {
  if (!modal) {
    dialogRoot.innerHTML = ''
    document.body.style.overflow = ''
    if (lastFocused?.isConnected) lastFocused.focus()
    return
  }
  if (modal.type === 'edit' || modal.type === 'add') {
    const server = modal.type === 'edit' ? servers.find((item) => item.id === modal.id) : null
    if (modal.type === 'edit' && !server) { closeModal(); return }
    dialogRoot.innerHTML = modalFrame(server ? '编辑服务器' : '新增服务器', editorContent(server))
  } else if (modal.type === 'delete') {
    const server = servers.find((item) => item.id === modal.id)
    if (!server) { closeModal(); return }
    dialogRoot.innerHTML = modalFrame('删除服务器', `<p class="confirm-copy">确定删除 <strong>${escapeHtml(server.name)}（${escapeHtml(server.ip)}:${server.port}）</strong> 吗？<br />本地配置和加密凭据将一并删除。当前监控需点击“应用到监控”后才会停止连接此服务器。</p>${formError()}<div class="modal-actions"><button class="button secondary" type="button" data-action="close-modal">取消</button><button class="button danger-button" type="button" data-action="confirm-delete" ${busy ? 'disabled' : ''}>${busy ? '正在删除…' : '确认删除'}</button></div>`)
  } else if (modal.type === 'import') {
    dialogRoot.innerHTML = modalFrame('导入差异预览', importContent(), true)
  } else if (modal.type === 'apply') {
    const enabled = servers.filter((server) => server.enabled).length
    dialogRoot.innerHTML = modalFrame('应用服务器配置', `<p class="confirm-copy">将按当前配置监控 <strong>${enabled} 台服务器</strong>。<br />此操作只停止并重建本版的监控线程和专用 SSH 守护进程，不影响旧版或其他 SSH 守护进程。${enabled ? '' : '当前没有启用服务器，应用后将停止本版全部监控连接。'}</p>${formError()}<div class="modal-actions"><button class="button secondary" type="button" data-action="close-modal">取消</button><button class="button primary" type="button" data-action="confirm-apply" ${busy ? 'disabled' : ''}>${busy ? '正在应用…' : '确认应用'}</button></div>`)
  }
  document.body.style.overflow = 'hidden'
  requestAnimationFrame(() => {
    const target = dialogRoot.querySelector('input:not([type="checkbox"]), button, textarea')
    target?.focus()
  })
}
function openModal(next) {
  lastFocused = document.activeElement
  modal = { ...next, error: '' }
  renderModal()
}
function clearImport() {
  importText = ''
  importFileName = ''
  importPreview = null
  fileInput.value = ''
}
function closeModal() {
  if (busy) return
  if (modal?.type === 'import') clearImport()
  modal = null
  renderModal()
}
function setBusy(value, error = '') {
  busy = value
  if (modal) modal.error = error
  renderSummary()
  renderList()
  renderModal()
}
async function saveServer(form) {
  if (busy) return
  const data = Object.fromEntries(new FormData(form).entries())
  data.enabled = form.elements.enabled.checked
  const editing = modal.type === 'edit'
  const id = modal.id
  setBusy(true)
  try {
    const result = await api(editing ? `/api/servers/${encodeURIComponent(id)}` : '/api/servers', { method: editing ? 'PUT' : 'POST', body: JSON.stringify(data) })
    busy = false
    modal = null
    applyConfiguration(result)
    renderModal()
    showToast(editing ? '服务器配置已更新，应用到监控后生效' : '服务器已新增，应用到监控后生效')
  } catch (error) { setBusy(false, error.message) }
}
async function toggleServer(id, enabled, input) {
  const server = servers.find((item) => item.id === id)
  if (!server || busy) return
  if (enabled && servers.filter((item) => item.enabled).length >= settings.maxMonitorServers) {
    input.checked = false
    showToast(`同时启用监控的服务器不能超过 ${settings.maxMonitorServers} 台`, true)
    return
  }
  if (enabled && !server.passwordConfigured) {
    input.checked = false
    showToast('请先编辑并配置此服务器密码', true)
    openModal({ type: 'edit', id })
    return
  }
  busy = true
  input.disabled = true
  try {
    const result = await api(`/api/servers/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify({ ...server, enabled, password: '' }) })
    busy = false
    applyConfiguration(result)
    showToast(enabled ? '已启用，应用到监控后开始采集' : '已停用，应用到监控后断开连接')
  } catch (error) { busy = false; input.checked = !enabled; input.disabled = false; showToast(error.message, true) }
}

settingsForm.addEventListener('submit', async (event) => {
  event.preventDefault()
  if (settingsBusy || !settingsForm.reportValidity()) return
  const nextSettings = {
    maxMonitorServers: Number(document.querySelector('#max-monitor-servers').value),
    sshDaemonWindow: document.querySelector('#ssh-daemon-window').value,
    npuPollIntervalSeconds: Number(document.querySelector('#npu-poll-interval').value),
  }
  settingsBusy = true
  renderSettings()
  try {
    const result = await api('/api/settings', {
      method: 'PUT',
      body: JSON.stringify(nextSettings),
    })
    settingsBusy = false
    applyConfiguration(result)
    showToast('系统参数已保存；查询间隔已应用，窗口状态在下次创建 SSH 守护进程时生效')
  } catch (error) {
    settingsBusy = false
    renderSettings()
    showToast(error.message, true)
  }
})
addButton.addEventListener('click', () => openModal({ type: 'add' }))
importButton.addEventListener('click', () => { if (!busy) fileInput.click() })
fileInput.addEventListener('change', async () => {
  const file = fileInput.files?.[0]
  if (!file) return
  if (file.size > 2 * 1024 * 1024) { clearImport(); showToast('导入文件不能超过 2 MB', true); return }
  importButton.disabled = true
  try {
    importText = await file.text()
    importFileName = file.name
    importPreview = await api('/api/servers/import/preview', { method: 'POST', body: JSON.stringify({ text: importText }) })
    openModal({ type: 'import' })
  } catch (error) { clearImport(); showToast(error.message, true) }
  finally { importButton.disabled = false }
})
applyButton.addEventListener('click', () => { if (pendingChanges && !applying) openModal({ type: 'apply' }) })
searchInput.addEventListener('input', (event) => { query = event.target.value; renderList() })
filterSelect.addEventListener('change', (event) => { filter = event.target.value; renderList() })
document.querySelector('#reset-filters').addEventListener('click', () => {
  query = ''; filter = 'all'; searchInput.value = ''; filterSelect.value = 'all'; renderList(); searchInput.focus()
})

dialogRoot.addEventListener('submit', (event) => {
  if (event.target.id !== 'server-form') return
  event.preventDefault()
  if (event.target.reportValidity()) saveServer(event.target)
})
dialogRoot.addEventListener('click', async (event) => {
  const control = event.target.closest('[data-action]')
  if (!control) return
  const action = control.dataset.action
  if (action === 'close-modal' || (action === 'backdrop' && event.target.classList.contains('modal-backdrop'))) { closeModal(); return }
  if (action === 'edit') openModal({ type: 'edit', id: control.dataset.id })
  if (action === 'delete') openModal({ type: 'delete', id: control.dataset.id })
  if (action === 'confirm-import' && !busy) {
    setBusy(true)
    try {
      const result = await api('/api/servers/import/apply', { method: 'POST', body: JSON.stringify({ text: importText }) })
      const count = importPreview?.items.length || 0
      busy = false; modal = null; clearImport(); applyConfiguration(result); renderModal(); showToast(`已导入 ${count} 条记录，应用到监控后生效`)
    } catch (error) { setBusy(false, error.message) }
  }
  if (action === 'confirm-delete' && !busy) {
    setBusy(true)
    try {
      const result = await api(`/api/servers/${encodeURIComponent(modal.id)}`, { method: 'DELETE' })
      busy = false; modal = null; applyConfiguration(result); renderModal(); showToast('服务器及本地凭据已删除')
    } catch (error) { setBusy(false, error.message) }
  }
  if (action === 'confirm-apply' && !busy) {
    setBusy(true)
    try {
      const result = await api('/api/monitor/apply', { method: 'POST' })
      busy = false; modal = null; renderModal(); applyConfiguration(await api('/api/servers')); showToast(`配置已应用，当前 ${result.workerCount || 0} 个监控线程`)
    } catch (error) { setBusy(false, error.message) }
  }
})
// Actions are also reachable from the table and mobile cards outside the modal.
document.querySelector('.management-panel').addEventListener('click', (event) => {
  if (dialogRoot.contains(event.target)) return
  const control = event.target.closest('[data-action]')
  if (!control || control.dataset.action === 'toggle') return
  if (control.dataset.action === 'edit') openModal({ type: 'edit', id: control.dataset.id })
  if (control.dataset.action === 'delete') openModal({ type: 'delete', id: control.dataset.id })
})
document.querySelector('.management-panel').addEventListener('change', (event) => {
  const input = event.target.closest('[data-action="toggle"]')
  if (input) toggleServer(input.dataset.id, input.checked, input)
})
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && modal) { closeModal(); return }
  if (event.key !== 'Tab' || !modal) return
  const focusable = [...dialogRoot.querySelectorAll('button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), a[href]')].filter((element) => element.offsetParent !== null)
  if (!focusable.length) return
  const first = focusable[0]
  const last = focusable[focusable.length - 1]
  if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus() }
  if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus() }
})
document.addEventListener('visibilitychange', () => { if (!document.hidden && !busy) loadConfiguration() })

renderSettings()
renderSummary()
renderList()
loadConfiguration()
