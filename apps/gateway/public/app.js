const TYPES = [['fact','事实'],['pragmatic','语用模式'],['protocol','交互协议'],['emotional','情绪模式'],['value','价值观'],['procedure','行为程序'],['episodic','情景记忆']]
const DOMAINS = [['intimate','亲密关系'],['family','家庭'],['career','事业'],['social','社交'],['entertainment','娱乐'],['health','健康'],['finance','财务'],['growth','成长'],['basic_cognition','基础认知'],['uncategorized','未分类']]
const DEPTHS = [['D1','D1 局部事实'],['D2','D2 场景模式'],['D3','D3 稳定模式'],['D4','D4 核心认知']]
const TEMPORAL_KINDS = [['timeless','长期稳定'],['state','阶段状态'],['event','具体事件']]
const TEMPORAL_STATUS = [['current','当前有效'],['ended','已经结束'],['planned','计划中'],['occurred','已经发生'],['cancelled','已经取消'],['uncertain','尚不确定']]
const TEMPORAL_PRECISION = [['instant','精确时刻'],['day','精确到日'],['month','精确到月'],['year','精确到年'],['approximate','大致时间'],['unknown','未知']]
const DEPTH_COLORS = {D1:'#4e9b75',D2:'#4f82b3',D3:'#8466ad',D4:'#bb7437'}
const TITLES = {overview:'记忆概览',initialize:'记忆初始化',candidates:'待审核候选',memories:'当前记忆',settings:'系统配置'}
const RUN_STATUS = {queued:'排队中',running:'分析中',completed:'已完成',failed:'失败',interrupted:'已中断'}
let state = null
let toastTimer
let pendingImportBatchId = null
let activeAnalysisJobId = null
let activeMemoryDomain = 'all'
let memoryViewMode = 'matrix'
let currentMemories = []
let selectedMemoryCell = null
let activeReviewCandidate = null
let activeEditMemory = null

const $ = (selector) => document.querySelector(selector)
const $$ = (selector) => [...document.querySelectorAll(selector)]
const escapeHtml = (value) => String(value).replace(/[&<>'"]/g, character => ({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[character]))
const textContent = (content) => typeof content === 'string' ? content : JSON.stringify(content, null, 2)

async function api(path, options = {}) {
  const response = await fetch(path, options)
  const result = await response.json().catch(() => ({error:`HTTP ${response.status}`}))
  if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`)
  return result
}

function toast(message, error = false) {
  const element = $('#toast')
  element.textContent = message
  element.className = `toast show${error ? ' error' : ''}`
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { element.className = 'toast' }, 3200)
}

function fillSelect(element, values) {
  element.innerHTML = values.map(([value,label]) => `<option value="${value}">${label}</option>`).join('')
}

function configureSelects() {
  for (const id of ['defaultMemoryType','reviewType']) fillSelect($(`#${id}`), TYPES)
  for (const id of ['defaultDomain','reviewDomain']) fillSelect($(`#${id}`), DOMAINS)
  fillSelect($('#reviewDepth'), DEPTHS)
  fillSelect($('#editMemoryType'), TYPES)
  fillSelect($('#editMemoryDomain'), DOMAINS)
  fillSelect($('#editMemoryDepth'), DEPTHS)
  fillSelect($('#reviewTemporalKind'), TEMPORAL_KINDS)
  fillSelect($('#reviewTemporalStatus'), TEMPORAL_STATUS)
  fillSelect($('#reviewTemporalPrecision'), TEMPORAL_PRECISION)
}

async function loadState() {
  state = await api('/api/state')
  $('#memoryCount').textContent = state.counts.memories
  $('#candidateCount').textContent = state.counts.candidates
  $('#candidateBadge').textContent = state.counts.candidates
  $('#scopeStat').textContent = state.config.namespace
  $('#identityUser').textContent = state.config.userId
  $('#identityNamespace').textContent = state.config.namespace
  $('#databasePath').textContent = state.databasePath
  $('#databaseStat').textContent = '本地 SQLite'
  const embedding = state.embeddingModel
  if (embedding) {
    const size = embedding.files.reduce((sum,file)=>sum+(file.bytes||0),0)
    $('#embeddingModelStatus').textContent = embedding.installed
      ? `已安装 · ${embedding.sourceModelId} · ${(size/1024/1024).toFixed(1)} MB · 512 维`
      : `尚未完整安装 · ${embedding.sourceModelId}`
    $('#embeddingModelPath').textContent = embedding.modelDirectory
  } else {
    $('#embeddingModelStatus').textContent = '管理服务重启后显示'
    $('#embeddingModelPath').textContent = '模型已安装到本机固定目录'
  }
  const secretStatus = $('#llmSecretStatus')
  if (secretStatus) secretStatus.textContent = state.llmConfigured ? '已配置（密钥仅驻留当前运行进程）' : '未配置；密钥不会写入本地配置文件。'
  for (const [key,value] of Object.entries(state.config)) {
    const input = document.getElementById(key)
    if (!input) continue
    if (input.type === 'checkbox') input.checked = value
    else input.value = value
  }
}

const wait = (milliseconds) => new Promise(resolve => setTimeout(resolve, milliseconds))

function showJobProgress(job) {
  $('#importProgress').classList.remove('hidden')
  $('#importResult').classList.add('hidden')
  $('#importProgressTitle').textContent = job.status === 'queued' ? '分析任务排队中' : '正在理解对话中的你'
  $('#importProgressText').textContent = job.message
  const percent = job.totalChunks ? Math.max(4, Math.round(job.completedChunks / job.totalChunks * 100)) : 4
  $('#analysisProgressBar').style.width = `${percent}%`
  $('#analysisProgressMeta').textContent = job.totalChunks
    ? `对话批次 ${job.completedChunks}/${job.totalChunks} · 已提炼 ${job.producedCandidates} 条认知`
    : '正在准备对话…'
}

function showJobResult(job) {
  $('#importProgress').classList.add('hidden')
  const result = $('#importResult')
  if (job.status === 'completed') {
    result.innerHTML = `<strong>认知初始化完成</strong><p>${escapeHtml(job.message)}它们在你确认前不会进入长期记忆。</p><button class="primary" id="goReview">查看并审核认知</button>`
    result.classList.remove('hidden')
    $('#goReview').addEventListener('click',()=>navigate('candidates'))
    toast(`已提炼 ${job.producedCandidates} 条认知`)
  } else {
    result.innerHTML = `<strong>认知分析失败</strong><p>${escapeHtml(job.error || '未知错误')}</p><button class="primary" id="retryAnalysis">重试分析</button>`
    result.classList.remove('hidden')
    $('#retryAnalysis').addEventListener('click',()=>startAnalysis(job.importBatchId))
    toast(job.error || '认知分析失败', true)
  }
}

async function monitorAnalysis(jobId) {
  activeAnalysisJobId = jobId
  while (activeAnalysisJobId === jobId) {
    const {job} = await api(`/api/initialization/jobs/${encodeURIComponent(jobId)}`)
    if (job.status === 'completed' || job.status === 'failed' || job.status === 'interrupted') {
      activeAnalysisJobId = null
      showJobResult(job)
      pendingImportBatchId = null
      await loadState()
      await loadInitializationHistory()
      return job
    }
    showJobProgress(job)
    await wait(900)
  }
}

async function startAnalysis(importBatchId) {
  await navigate('initialize')
  $('#importResult').classList.add('hidden')
  $('#importProgress').classList.remove('hidden')
  $('#importProgressTitle').textContent = '正在创建分析任务'
  $('#importProgressText').textContent = '即将开始分批理解完整对话。'
  $('#analysisProgressBar').style.width = '4%'
  $('#analysisProgressMeta').textContent = '正在准备…'
  try {
    const {job} = await api('/api/initialization/jobs',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({importBatchId})})
    return await monitorAnalysis(job.jobId)
  } catch (error) {
    activeAnalysisJobId = null
    showJobResult({status:'failed',error:error.message,importBatchId})
    return null
  }
}

async function loadSummary() {
  const {summary} = await api('/api/summary')
  $('#summaryText').textContent = summary || '尚未建立认知摘要。导入历史对话后，在待审核页面确认值得保留的内容。'
}

async function loadInitializationHistory() {
  const {runs} = await api('/api/initialization/runs?limit=50')
  const list = $('#initializationHistory')
  if (!runs.length) { list.innerHTML = '<div class="empty">暂无初始化历史。</div>'; return }
  list.innerHTML = runs.map(run => {
    const percent = run.status === 'completed' ? 100 : (run.totalChunks ? Math.round(run.completedChunks / run.totalChunks * 100) : 2)
    const action = run.status === 'completed'
      ? '<button class="ghost" data-history-review>查看认知</button>'
      : (run.status === 'failed' || run.status === 'interrupted')
        ? (state?.llmConfigured
          ? `<button class="ghost" data-history-retry="${escapeHtml(run.importBatchId)}">重试</button>`
          : '<button class="ghost" data-history-configure>配置 API Key 后重试</button>') : ''
    return `<article class="history-card"><header><h4>${run.sourceAgent === 'chatgpt' ? 'ChatGPT' : escapeHtml(run.sourceAgent)} 历史初始化</h4><span class="run-status ${escapeHtml(run.status)}">${escapeHtml(RUN_STATUS[run.status] || run.status)}</span></header><p class="history-meta">${run.conversationCount} 个会话 · ${run.eventCount} 条消息 · ${escapeHtml(run.modelName)}<br>任务 ${escapeHtml(run.runId)} · ${new Date(run.createdAt).toLocaleString()}</p><div class="history-progress"><span style="width:${percent}%"></span></div><p class="history-message">${escapeHtml(run.message)}</p>${run.error ? `<p class="history-error">${escapeHtml(run.error)}</p>` : ''}<footer><span>${run.totalChunks ? `进度 ${run.completedChunks}/${run.totalChunks} · ` : ''}已提炼 ${run.producedCandidates} 条认知</span>${action}</footer></article>`
  }).join('')
  $$('[data-history-review]').forEach(button => button.addEventListener('click',()=>navigate('candidates')))
  $$('[data-history-retry]').forEach(button => button.addEventListener('click',()=>startAnalysis(button.dataset.historyRetry)))
  $$('[data-history-configure]').forEach(button => button.addEventListener('click',()=>navigate('settings')))
}

async function navigate(view) {
  $$('.nav-item').forEach(item => item.classList.toggle('active', item.dataset.view === view))
  $$('.view').forEach(item => item.classList.toggle('active', item.id === `view-${view}`))
  $('#pageTitle').textContent = TITLES[view]
  if (view === 'overview') await Promise.all([loadState(), loadSummary()])
  if (view === 'initialize') await loadInitializationHistory()
  if (view === 'candidates') await loadCandidates()
  if (view === 'memories') await loadMemories()
  if (view === 'settings') await loadState()
  window.scrollTo({top:0,behavior:'smooth'})
}

async function loadCandidates() {
  const {candidates} = await api('/api/candidates')
  const list = $('#candidateList')
  if (!candidates.length) { list.innerHTML = '<div class="empty">没有待审核的认知。请先配置分析模型，再导入 ChatGPT 或 TeleAgent 历史。</div>'; return }
  list.innerHTML = candidates.map(candidate => `<article class="candidate-card"><div><p>${escapeHtml(candidate.content)}</p><small>模型推断· ${escapeHtml(candidate.reason)} · ${candidate.evidenceEventIds?.length || 1} 条对话证据 · ${new Date(candidate.createdAt).toLocaleString()}</small></div><div class="card-actions"><button class="danger-ghost" data-reject="${escapeHtml(candidate.candidateId)}">拒绝</button><button class="primary" data-review="${escapeHtml(candidate.candidateId)}">审核</button></div></article>`).join('')
  $$('[data-review]').forEach(button => button.addEventListener('click', () => openReview(candidates.find(item => item.candidateId === button.dataset.review))))
  $$('[data-reject]').forEach(button => button.addEventListener('click', () => rejectCandidate(button.dataset.reject)))
}

function openReview(candidate) {
  activeReviewCandidate = candidate
  const suggestion = candidate.suggestedDraft || {}
  const temporal = suggestion.temporal || {}
  $('#reviewCandidateId').value = candidate.candidateId
  $('#reviewContent').value = candidate.content
  $('#reviewType').value = suggestion.type || state.config.defaultMemoryType
  $('#reviewDomain').value = suggestion.domain?.primary || state.config.defaultDomain
  $('#reviewDepth').value = suggestion.depth || 'D1'
  $('#reviewConfidence').value = suggestion.confidence ?? state.config.defaultConfidence
  $('#reviewScope').value = (suggestion.scope || []).join('，')
  $('#reviewDynamic').value = String(Boolean(suggestion.isDynamic))
  $('#reviewPendingFollowUp').value = String(Boolean(suggestion.pendingFollowUp))
  $('#reviewTemporalKind').value = temporal.kind || (suggestion.type === 'episodic' ? 'event' : suggestion.isDynamic ? 'state' : 'timeless')
  $('#reviewTemporalStatus').value = temporal.status || (suggestion.type === 'episodic' ? 'uncertain' : 'current')
  $('#reviewTemporalPrecision').value = temporal.precision || 'unknown'
  $('#reviewTemporalStart').value = dateInputValue(temporal.startAt)
  $('#reviewTemporalEnd').value = dateInputValue(temporal.endAt)
  updateReviewTemporalPreview()
  $('#reviewDialog').showModal()
}

function dateInputValue(value) {
  return value && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString().slice(0,10) : ''
}

function dateInputIso(value) {
  return value ? `${value}T00:00:00.000Z` : undefined
}

function updateReviewTemporalPreview() {
  const kind = $('#reviewTemporalKind').value
  const status = $('#reviewTemporalStatus').value
  const dynamic = $('#reviewDynamic').value === 'true'
  const end = dateInputIso($('#reviewTemporalEnd').value)
  const start = dateInputIso($('#reviewTemporalStart').value)
  let validity = status === 'ended' || status === 'cancelled' ? 0 : status === 'uncertain' ? 0.7 : 1
  if (kind === 'state' && end && Date.parse(end) < Date.now()) validity = 0
  const isDynamicState = dynamic || kind === 'state'
  const isEpisode = kind === 'event' || $('#reviewType').value === 'episodic'
  let salience = 1
  if (isDynamicState || isEpisode) {
    const reference = Date.parse(end || start || activeReviewCandidate?.createdAt || new Date().toISOString())
    const ageDays = Math.max(0,(Date.now()-reference)/86400000)
    const halfLife = isDynamicState ? 90 : 365
    const floor = isDynamicState ? 0.2 : 0.35
    salience = floor + (1-floor) * 2 ** (-ageDays/halfLife)
  }
  $('#reviewValidity').value = `${Math.round(validity*100)}%`
  $('#reviewSalience').value = `${Math.round(salience*100)}%`
}

async function rejectCandidate(candidateId) {
  if (!confirm('确定拒绝这条候选吗？原始导入事件仍可以追溯。')) return
  try {
    await api(`/api/candidates/${encodeURIComponent(candidateId)}/reject`, {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({reason:'用户在管理台拒绝'})})
    toast('候选已拒绝')
    await Promise.all([loadCandidates(),loadState()])
  } catch (error) { toast(error.message,true) }
}

async function loadMemories() {
  const keyword = $('#memorySearch').value.trim()
  const {memories} = await api(`/api/memories${keyword ? `?keyword=${encodeURIComponent(keyword)}` : ''}`)
  currentMemories = memories
  renderMemoryDomainTabs(memories)
  renderMemoryMatrix(memories)
  renderMemoryView()
}

function renderMemoryView() {
  const isMatrix = memoryViewMode === 'matrix'
  $('#memoryMatrixMode').classList.toggle('active',isMatrix)
  $('#memoryListMode').classList.toggle('active',!isMatrix)
  $('#memoryMatrixMode').setAttribute('aria-pressed',String(isMatrix))
  $('#memoryListMode').setAttribute('aria-pressed',String(!isMatrix))
  $('#memoryMatrixPanel').classList.toggle('hidden',!isMatrix)
  $('#memoryDomainTabs').classList.toggle('hidden',isMatrix)
  $('#memoryViewHint').textContent = isMatrix
    ? '横轴是内容类型，纵轴是生活域。点击有数字的格子查看具体记忆。'
    : '按生活域筛选并逐条查看记忆。'

  if (isMatrix) {
    const selected = selectedMemoryCell
      ? currentMemories.filter(memory => memory.type === selectedMemoryCell.type && memory.domain.primary === selectedMemoryCell.domain)
      : []
    $('#memoryDetailHeading').classList.toggle('hidden',!selectedMemoryCell)
    renderMemoryCards(selected, selectedMemoryCell ? '这个格子中没有匹配的已确认记忆。' : '')
  } else {
    $('#memoryDetailHeading').classList.add('hidden')
    const visible = activeMemoryDomain === 'all' ? currentMemories : currentMemories.filter(memory => memory.domain.primary === activeMemoryDomain)
    renderMemoryCards(visible,'当前分类中没有匹配的已确认记忆。')
  }
}

function renderMemoryCards(visibleMemories, emptyMessage) {
  const list = $('#memoryList')
  if (!visibleMemories.length) {
    list.innerHTML = emptyMessage ? `<div class="empty" style="grid-column:1/-1">${escapeHtml(emptyMessage)}</div>` : ''
    return
  }
  list.innerHTML = visibleMemories.map(memory => {
    const metrics = memory.metrics || {confidence:memory.confidence,validity:1,salience:1,relevance:null,effectiveRecall:null}
    const depthLabel = DEPTHS.find(([value])=>value===memory.depth)?.[1] || `${memory.depth || '未标注深度'}`
    const depthColor = DEPTH_COLORS[memory.depth] || '#64766d'
    const depthStyle = `--depth-color:${depthColor};--depth-border:${mixWithWhite(depthColor,.5)};--depth-background:${mixWithWhite(depthColor,.86)}`
    return `<article class="memory-card"><div class="meta"><span class="pill">${escapeHtml(TYPES.find(([value])=>value===memory.type)?.[1] || memory.type)}</span><span class="pill domain">${escapeHtml(DOMAINS.find(([value])=>value===memory.domain.primary)?.[1] || memory.domain.primary)}</span><span class="pill depth" style="${depthStyle}" title="这条记忆的抽象深度">${escapeHtml(depthLabel)}</span></div><div class="meta"><span class="pill" title="证据对这条记忆的支持强度，不因时间自然下降">事实可信度 ${Math.round(metrics.confidence*100)}%</span><span class="pill" title="这条状态或事实在当前时间是否仍成立">时间有效性 ${Math.round(metrics.validity*100)}%</span><span class="pill" title="当前对话中优先想起它的程度，不改变事实真假">当前显著性 ${Math.round(metrics.salience*100)}%</span></div><p>${escapeHtml(textContent(memory.content))}</p>${memoryTimeLabel(memory) ? `<small>${escapeHtml(memoryTimeLabel(memory))}</small>` : ''}<footer><span>v${memory.version} · ${new Date(memory.lastVerifiedAt).toLocaleDateString()}</span><span><button data-edit-labels="${escapeHtml(memory.memoryId)}">编辑标签</button><button data-degrade="${escapeHtml(memory.memoryId)}">降权</button><button data-delete="${escapeHtml(memory.memoryId)}">删除</button></span></footer></article>`
  }).join('')
  $$('[data-edit-labels]').forEach(button => button.addEventListener('click', () => openMemoryTagEditor(button.dataset.editLabels)))
  $$('[data-degrade]').forEach(button => button.addEventListener('click', () => forgetMemory(button.dataset.degrade,'degrade')))
  $$('[data-delete]').forEach(button => button.addEventListener('click', () => forgetMemory(button.dataset.delete,'delete')))
}

function openMemoryTagEditor(memoryId) {
  const memory = currentMemories.find(item=>item.memoryId===memoryId)
  if (!memory) { toast('没有找到这条记忆，请刷新后重试',true); return }
  activeEditMemory = memory
  $('#editMemoryId').value = memory.memoryId
  $('#editMemoryDomain').value = memory.domain.primary
  $('#editMemoryType').value = memory.type
  $('#editMemoryDepth').value = memory.depth
  $('#editMemoryTagsDialog').showModal()
}

function closeMemoryTagEditor() {
  $('#editMemoryTagsDialog').close()
  activeEditMemory = null
}

function mixWithWhite(hex, amount) {
  const normalized = hex.replace('#','')
  const channels = [0,2,4].map(index => Number.parseInt(normalized.slice(index,index+2),16))
  const mixed = channels.map(channel => Math.round(channel+(255-channel)*amount).toString(16).padStart(2,'0'))
  return `#${mixed.join('')}`
}

function cellBackground(memories) {
  if (!memories.length) return '#f6f7f5'
  const validity = memories.reduce((sum,memory)=>sum+(memory.metrics?.validity ?? 1),0)/memories.length
  const whiten = Math.min(.76,.08+(1-validity)*.68)
  const counts = Object.fromEntries(DEPTHS.map(([depth])=>[depth,memories.filter(memory=>memory.depth===depth).length]))
  const unclassified = memories.length-Object.values(counts).reduce((sum,count)=>sum+count,0)
  if (unclassified === memories.length) return mixWithWhite('#7b8b83',whiten)
  let cursor = 0
  const stops = []
  for (const [depth] of DEPTHS) {
    if (!counts[depth]) continue
    const start = cursor
    cursor += counts[depth]/memories.length*100
    const color = mixWithWhite(DEPTH_COLORS[depth],whiten)
    stops.push(`${color} ${start.toFixed(2)}%`,`${color} ${cursor.toFixed(2)}%`)
  }
  if (unclassified) {
    const color = mixWithWhite('#7b8b83',whiten)
    stops.push(`${color} ${cursor.toFixed(2)}%`,`${color} 100%`)
  }
  return `linear-gradient(90deg,${stops.join(',')})`
}

function cellSummary(memories) {
  const validity = memories.length ? memories.reduce((sum,memory)=>sum+(memory.metrics?.validity ?? 1),0)/memories.length : 0
  const depths = DEPTHS.map(([depth])=>`${depth} ${memories.filter(memory=>memory.depth===depth).length}`).filter(item=>!item.endsWith(' 0')).join('、')
  return {validity,depths:depths || '未标注抽象深度'}
}

function renderMemoryMatrix(memories) {
  const matrix = $('#memoryMatrix')
  if (selectedMemoryCell) {
    const selectedItems = memories.filter(memory=>memory.type===selectedMemoryCell.type && memory.domain.primary===selectedMemoryCell.domain)
    if (!selectedItems.length) selectedMemoryCell = null
  }
  const headers = `<div class="matrix-axis-corner">生活域 ↓<br>内容类型 →</div>${TYPES.map(([,label])=>`<div class="matrix-column-label">${escapeHtml(label)}</div>`).join('')}`
  const rows = DOMAINS.map(([domain,domainLabel]) => {
    const cells = TYPES.map(([type,typeLabel]) => {
      const items = memories.filter(memory=>memory.domain.primary===domain && memory.type===type)
      const {validity,depths} = cellSummary(items)
      const selected = selectedMemoryCell?.domain===domain && selectedMemoryCell?.type===type
      const label = items.length
        ? `${domainLabel}，${typeLabel}，${items.length} 条记忆，${depths}，平均时间有效性 ${Math.round(validity*100)}%`
        : `${domainLabel}，${typeLabel}，暂无记忆`
      return `<button type="button" class="matrix-cell${selected ? ' selected' : ''}" data-matrix-domain="${escapeHtml(domain)}" data-matrix-type="${escapeHtml(type)}" aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}" style="background:${cellBackground(items)}" ${items.length ? '' : 'disabled'}><span class="matrix-cell-count">${items.length || '—'}</span></button>`
    }).join('')
    return `<div class="matrix-row-label">${escapeHtml(domainLabel)}</div>${cells}`
  }).join('')
  matrix.innerHTML = headers+rows
  $$('[data-matrix-domain]').forEach(button=>button.addEventListener('click',()=>selectMemoryCell(button.dataset.matrixType,button.dataset.matrixDomain)))
  renderMatrixSelection()
}

function selectMemoryCell(type,domain) {
  selectedMemoryCell = {type,domain}
  renderMemoryMatrix(currentMemories)
  renderMemoryView()
}

function renderMatrixSelection() {
  const selection = $('#memoryMatrixSelection')
  if (!selectedMemoryCell) {
    selection.innerHTML = '<span>选择一个有记忆的格子，下方会显示该分类的具体内容。</span>'
    return
  }
  const items = currentMemories.filter(memory=>memory.type===selectedMemoryCell.type && memory.domain.primary===selectedMemoryCell.domain)
  const {validity,depths} = cellSummary(items)
  const typeLabel = TYPES.find(([value])=>value===selectedMemoryCell.type)?.[1] || selectedMemoryCell.type
  const domainLabel = DOMAINS.find(([value])=>value===selectedMemoryCell.domain)?.[1] || selectedMemoryCell.domain
  selection.innerHTML = `<span><strong>${escapeHtml(domainLabel)} × ${escapeHtml(typeLabel)}</strong> · ${items.length} 条 · ${escapeHtml(depths)} · 平均时间有效性 ${Math.round(validity*100)}%</span><button type="button" id="clearMemoryCell">取消选择</button>`
  $('#memoryDetailHeading').textContent = `${domainLabel} × ${typeLabel} 的具体记忆`
  $('#clearMemoryCell').addEventListener('click',()=>{
    selectedMemoryCell = null
    renderMemoryMatrix(currentMemories)
    renderMemoryView()
  })
}

function memoryTimeLabel(memory) {
  const temporal = memory.temporal
  const format = value => value && !Number.isNaN(Date.parse(value)) ? new Date(value).toLocaleDateString() : ''
  const memoryTime = format(memory.lastVerifiedAt)
  if (!temporal) return memoryTime ? `记忆时间：${memoryTime}` : ''
  const start = format(temporal.startAt)
  const end = format(temporal.endAt)
  const details = []
  if (memoryTime) details.push(`记忆时间：${memoryTime}`)
  if (temporal.kind === 'event' && start) details.push(`事件时间：${start}${end && end !== start ? ` 至 ${end}` : ''} · ${temporal.status}`)
  if (temporal.kind === 'state' && (start || end)) details.push(`状态有效期：${start || '未知'}${end ? ` 至 ${end}` : ' 起'} · ${temporal.status}`)
  return details.join(' · ')
}

function renderMemoryDomainTabs(memories) {
  const counts = Object.fromEntries(DOMAINS.map(([domain]) => [domain, memories.filter(memory => memory.domain.primary === domain).length]))
  const tabs = [['all','全部'], ...DOMAINS]
  $('#memoryDomainTabs').innerHTML = tabs.map(([domain,label]) => {
    const count = domain === 'all' ? memories.length : counts[domain]
    return `<button type="button" role="tab" aria-selected="${activeMemoryDomain === domain}" class="domain-tab${activeMemoryDomain === domain ? ' active' : ''}" data-memory-domain="${domain}">${escapeHtml(label)} <span>${count}</span></button>`
  }).join('')
  $$('[data-memory-domain]').forEach(button => button.addEventListener('click', () => {
    activeMemoryDomain = button.dataset.memoryDomain
    renderMemoryDomainTabs(currentMemories)
    renderMemoryView()
  }))
}

async function exportMemories() {
  try {
    const response = await fetch('/api/memories/export')
    if (!response.ok) throw new Error((await response.json().catch(()=>({}))).error || `HTTP ${response.status}`)
    const blob = await response.blob()
    const disposition = response.headers.get('content-disposition') || ''
    const encodedName = disposition.match(/filename\*=UTF-8''([^;]+)/i)?.[1]
    const filename = encodedName ? decodeURIComponent(encodedName) : 'cognitive-memory-export.json'
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = filename
    document.body.appendChild(link)
    link.click()
    link.remove()
    URL.revokeObjectURL(url)
    toast('记忆已按生活域和类型分层导出')
  } catch (error) { toast(error.message,true) }
}

async function forgetMemory(memoryId, mode) {
  const wording = mode === 'delete' ? '彻底删除' : '降低置信度'
  if (!confirm(`确定${wording}这条记忆吗？`)) return
  try {
    await api(`/api/memories/${encodeURIComponent(memoryId)}/forget`, {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({mode,reason:`用户在管理台${wording}`})})
    toast(`已${wording}`)
    await Promise.all([loadMemories(),loadState()])
  } catch (error) { toast(error.message,true) }
}

async function importFile(input) {
  const file = input.files[0]
  if (!file) return
  const platform = input.dataset.platform
  $('#importProgress').classList.remove('hidden')
  $('#importResult').classList.add('hidden')
  $('#importProgressTitle').textContent = `正在解析 ${file.name}`
  try {
    const result = await api(`/api/import/${platform}`, {method:'POST',headers:{'content-type':'application/octet-stream','x-file-name':encodeURIComponent(file.name)},body:file})
    $('#importProgressTitle').textContent = '正在理解对话中的你'
    $('#importProgressText').textContent = '模型正在综合用户与助手的完整上下文，原话只作为证据。'
    if (!state.llmConfigured) {
      pendingImportBatchId = result.importBatchId
      $('#importResult').innerHTML = `<strong>对话证据已保存</strong><p>已解析 ${result.parsedConversations} 个会话、${result.parsedMessages} 条消息。尚未生成认知记忆，因为分析模型还没有配置。</p><button class="primary" id="goConfigure">配置分析模型</button>`
      $('#importResult').classList.remove('hidden')
      $('#goConfigure').addEventListener('click',()=>navigate('settings'))
      toast('对话已保存，待配置模型后分析')
      return
    }
    await startAnalysis(result.importBatchId)
  } catch (error) { toast(error.message,true); $('#importResult').innerHTML = `<strong>导入失败</strong><p>${escapeHtml(error.message)}</p>`; $('#importResult').classList.remove('hidden') }
  finally { input.value='' }
}

$$('.nav-item').forEach(item => item.addEventListener('click',()=>navigate(item.dataset.view)))
$$('[data-go]').forEach(item => item.addEventListener('click',()=>navigate(item.dataset.go)))
$$('input[type=file][data-platform]').forEach(input => input.addEventListener('change',()=>importFile(input)))
$('#refreshSummary').addEventListener('click',loadSummary)
$('#refreshCandidates').addEventListener('click',loadCandidates)
$('#refreshInitializationHistory').addEventListener('click',loadInitializationHistory)
$('#searchMemory').addEventListener('click',loadMemories)
$('#memorySearch').addEventListener('keydown',event=>{if(event.key==='Enter')loadMemories()})
$('#exportMemories').addEventListener('click',exportMemories)
$('#memoryMatrixMode').addEventListener('click',()=>{memoryViewMode='matrix';renderMemoryView()})
$('#memoryListMode').addEventListener('click',()=>{memoryViewMode='list';renderMemoryView()})
$$('[data-memory-edit-close]').forEach(button=>button.addEventListener('click',closeMemoryTagEditor))

$('#editMemoryTagsForm').addEventListener('submit',async event=>{
  event.preventDefault()
  if (!activeEditMemory) { closeMemoryTagEditor(); return }
  try {
    const memoryId = activeEditMemory.memoryId
    const result = await api(`/api/memories/${encodeURIComponent(memoryId)}/update`,{
      method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({
        patch:{
          domain:{primary:$('#editMemoryDomain').value,secondary:activeEditMemory.domain.secondary || []},
          type:$('#editMemoryType').value,
          depth:$('#editMemoryDepth').value,
        },
        reason:'用户在本机管理页编辑分类标签',
      }),
    })
    if (!result.memory) throw new Error('没有找到这条记忆，请刷新后重试')
    closeMemoryTagEditor()
    toast('记忆标签已更新，并保留了修改前版本')
    await loadMemories()
  } catch (error) { toast(error.message,true) }
})

$('#reviewForm').addEventListener('submit',async event=>{
  event.preventDefault()
  try {
    const candidateId = $('#reviewCandidateId').value
    const suggestedTemporal = activeReviewCandidate?.suggestedDraft?.temporal || {}
    const payload = {
      type:$('#reviewType').value,content:$('#reviewContent').value,domain:$('#reviewDomain').value,
      depth:$('#reviewDepth').value,confidence:Number($('#reviewConfidence').value),
      scope:$('#reviewScope').value.split(/[,，]/).map(item=>item.trim()).filter(Boolean),
      isDynamic:$('#reviewDynamic').value === 'true',pendingFollowUp:$('#reviewPendingFollowUp').value === 'true',
      temporal:{
        kind:$('#reviewTemporalKind').value,status:$('#reviewTemporalStatus').value,
        precision:$('#reviewTemporalPrecision').value,
        observedAt:suggestedTemporal.observedAt || activeReviewCandidate?.createdAt || new Date().toISOString(),
        anchorAt:suggestedTemporal.anchorAt || activeReviewCandidate?.createdAt || new Date().toISOString(),
        ...(dateInputIso($('#reviewTemporalStart').value) ? {startAt:dateInputIso($('#reviewTemporalStart').value)} : {}),
        ...(dateInputIso($('#reviewTemporalEnd').value) ? {endAt:dateInputIso($('#reviewTemporalEnd').value)} : {}),
        ...(suggestedTemporal.originalExpression ? {originalExpression:suggestedTemporal.originalExpression} : {}),
      },
    }
    await api(`/api/candidates/${encodeURIComponent(candidateId)}/accept`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload)})
    $('#reviewDialog').close()
    activeReviewCandidate = null
    toast('已写入长期记忆')
    await Promise.all([loadCandidates(),loadState()])
  } catch(error){toast(error.message,true)}
})

for (const id of ['reviewType','reviewDynamic','reviewTemporalKind','reviewTemporalStatus','reviewTemporalStart','reviewTemporalEnd']) {
  $(`#${id}`).addEventListener('input',updateReviewTemporalPreview)
  $(`#${id}`).addEventListener('change',updateReviewTemporalPreview)
}

$$('[data-review-close]').forEach(button => button.addEventListener('click',()=>{
  $('#reviewDialog').close('cancel')
  activeReviewCandidate = null
  $('#reviewForm').reset()
}))
$('#reviewDialog').addEventListener('cancel',()=>{ activeReviewCandidate = null })

$('#settingsForm').addEventListener('submit',async event=>{
  event.preventDefault()
  const payload = {userId:$('#userId').value,namespace:$('#namespace').value,defaultMemoryType:$('#defaultMemoryType').value,defaultDomain:$('#defaultDomain').value,defaultConfidence:Number($('#defaultConfidence').value),candidatePageSize:Number($('#candidatePageSize').value),includeDynamicMemories:$('#includeDynamicMemories').checked,llmProvider:$('#llmProvider').value,llmBaseUrl:$('#llmBaseUrl').value,llmModel:$('#llmModel').value,targetCandidateCount:Number($('#targetCandidateCount').value),analysisInstructions:$('#analysisInstructions').value}
  try {
    await api('/api/config',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify(payload)})
    if ($('#llmApiKey').value) await api('/api/llm-secret',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({apiKey:$('#llmApiKey').value})})
    $('#llmApiKey').value = ''
    toast('配置已保存')
    await loadState()
    const batchToAnalyze = pendingImportBatchId || state.pendingInitialization?.importBatchId
    if (batchToAnalyze && state.llmConfigured) {
      toast('正在用新配置分析刚才的对话')
      await startAnalysis(batchToAnalyze)
    }
  } catch(error){toast(error.message,true)}
})

configureSelects()
loadState().then(async()=>{
  await loadSummary()
  if (state.analysisJob?.status === 'queued' || state.analysisJob?.status === 'running') {
    await navigate('initialize')
    void monitorAnalysis(state.analysisJob.jobId)
  }
}).catch(error=>toast(error.message,true))

setInterval(()=>{
  if ($('#view-initialize').classList.contains('active')) loadInitializationHistory().catch(error=>toast(error.message,true))
},1500)
