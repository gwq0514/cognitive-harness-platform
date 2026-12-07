const DEPTH_NODE_COLORS = {
  D1: '#2dd4bf',
  D2: '#38bdf8',
  D3: '#a78bfa',
  D4: '#fbbf24',
}

const EDGE_TYPE_COLORS = {
  related: '#2dd4bf',
  cause: '#fbbf24',
  evolves: '#38bdf8',
  contradicts: '#fb7185',
  evidence: '#a78bfa',
}

const EDGE_TYPE_LABELS = {
  related: '语义相关',
  cause: '因果驱动',
  evolves: '时间演化',
  contradicts: '张力/矛盾',
  evidence: '证据支撑',
}

function truncateText(text, maxLen = 18) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim()
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean
}

export class AssociationGraph {
  constructor(canvas, options = {}) {
    this.canvas = canvas
    this.ctx = canvas.getContext('2d')
    this.onSelectNode = options.onSelectNode || (() => {})
    this.onStatsChange = options.onStatsChange || (() => {})

    this.rawEdges = []
    this.rawPending = []
    this.showPending = true
    this.activeTypeFilter = 'all'

    this.nodes = []
    this.links = []
    this.nodeMap = new Map()

    this.width = 800
    this.height = 500
    this.dpr = Math.min(window.devicePixelRatio || 1, 2)

    this.camera = { x: 0, y: 0, scale: 1 }
    this.hoveredNode = null
    this.selectedNode = null
    this.draggedNode = null
    this.isPanning = false
    this.pointerDownPos = null
    this.panStart = null
    this.didDrag = false

    this.alpha = 0
    this.rafId = null
    this.stars = []

    this.handleResize = this.handleResize.bind(this)
    this.tick = this.tick.bind(this)

    this.initStars()
    this.bindEvents()
    this.handleResize()

    this.resizeObserver = new ResizeObserver(() => this.handleResize())
    this.resizeObserver.observe(this.canvas.parentElement)
  }

  initStars() {
    this.stars = Array.from({ length: 48 }, () => ({
      x: Math.random(),
      y: Math.random(),
      r: 0.6 + Math.random() * 1.1,
      a: 0.1 + Math.random() * 0.28,
    }))
  }

  handleResize() {
    const parent = this.canvas.parentElement
    if (!parent) return
    const rect = parent.getBoundingClientRect()
    if (rect.width < 10 || rect.height < 10) return
    this.width = rect.width
    this.height = rect.height
    this.dpr = Math.min(window.devicePixelRatio || 1, 2)
    this.canvas.width = Math.round(this.width * this.dpr)
    this.canvas.height = Math.round(this.height * this.dpr)
    this.render()
  }

  setData({ edges = [], pendingCandidates = [] }) {
    this.rawEdges = edges
    this.rawPending = pendingCandidates
    this.rebuildGraph(true)
  }

  setShowPending(show) {
    this.showPending = Boolean(show)
    this.rebuildGraph(false)
  }

  setTypeFilter(type) {
    this.activeTypeFilter = type || 'all'
    this.rebuildGraph(false)
  }

  rebuildGraph(resetCamera = false) {
    const prevPositions = new Map(this.nodes.map(n => [n.id, { x: n.x, y: n.y, vx: n.vx, vy: n.vy }]))
    const prevSelectedId = this.selectedNode?.id || null

    const combined = []
    for (const edge of this.rawEdges) {
      if (this.activeTypeFilter !== 'all' && edge.type !== this.activeTypeFilter) continue
      combined.push({
        sourceId: edge.sourceMemoryId,
        targetId: edge.targetMemoryId,
        sourceMeta: edge.source,
        targetMeta: edge.target,
        type: edge.type,
        strength: edge.strength ?? 0.6,
        direction: edge.direction || (edge.type === 'related' || edge.type === 'contradicts' ? 'bidirectional' : 'outgoing'),
        pending: false,
        reason: edge.reason || '',
      })
    }

    if (this.showPending) {
      for (const item of this.rawPending) {
        if (this.activeTypeFilter !== 'all' && item.type !== this.activeTypeFilter) continue
        combined.push({
          sourceId: item.sourceMemoryId,
          targetId: item.targetMemoryId,
          sourceMeta: item.source,
          targetMeta: item.target,
          type: item.type,
          strength: item.strength ?? 0.55,
          direction: item.type === 'related' || item.type === 'contradicts' ? 'bidirectional' : 'outgoing',
          pending: true,
          reason: item.reason || '',
          candidateId: item.candidateId,
        })
      }
    }

    const nodeMap = new Map()
    const ensureNode = (id, meta) => {
      if (!nodeMap.has(id)) {
        const prev = prevPositions.get(id)
        const angle = nodeMap.size * 2.39996
        const spread = 60 + Math.sqrt(nodeMap.size + 1) * 42
        nodeMap.set(id, {
          id,
          content: meta?.content || id,
          type: meta?.type || 'fact',
          domain: meta?.domain || 'uncategorized',
          depth: meta?.depth || 'D1',
          degree: 0,
          x: prev ? prev.x : Math.cos(angle) * spread,
          y: prev ? prev.y : Math.sin(angle) * spread,
          vx: prev ? prev.vx * 0.3 : 0,
          vy: prev ? prev.vy * 0.3 : 0,
        })
      }
      return nodeMap.get(id)
    }

    const links = []
    for (const item of combined) {
      const source = ensureNode(item.sourceId, item.sourceMeta)
      const target = ensureNode(item.targetId, item.targetMeta)
      if (source.id === target.id) continue
      source.degree += 1
      target.degree += 1
      links.push({ ...item, source, target })
    }

    this.nodeMap = nodeMap
    this.nodes = [...nodeMap.values()]
    this.links = links

    for (const node of this.nodes) {
      node.radius = Math.min(20, 8.5 + Math.sqrt(node.degree) * 3.1)
    }

    this.selectedNode = prevSelectedId ? (nodeMap.get(prevSelectedId) || null) : null
    this.onSelectNode(this.selectedNode, this.getNodeConnections(this.selectedNode))
    this.onStatsChange({ nodeCount: this.nodes.length, linkCount: this.links.length })

    if (resetCamera && this.nodes.length > 0) {
      this.camera = { x: 0, y: 0, scale: 1 }
    }

    this.reheat(this.nodes.length > 0 ? 1 : 0)
    if (resetCamera && this.nodes.length > 0) {
      // Pre-settle a bit so initial layout opens smoothly
      for (let i = 0; i < 45; i++) this.stepPhysics()
      this.fitView(false)
    }
    this.render()
  }

  getNodeConnections(node) {
    if (!node) return []
    return this.links
      .filter(l => l.source.id === node.id || l.target.id === node.id)
      .map(l => {
        const isSource = l.source.id === node.id
        const other = isSource ? l.target : l.source
        return {
          other,
          type: l.type,
          strength: l.strength,
          pending: l.pending,
          reason: l.reason,
          arrow: l.direction === 'bidirectional' ? '↔' : (isSource ? '→' : '←'),
        }
      })
      .sort((a, b) => b.strength - a.strength)
  }

  selectNodeById(nodeId) {
    const node = this.nodeMap.get(nodeId) || null
    this.selectedNode = node
    if (node) {
      this.camera.x = -node.x * this.camera.scale
      this.camera.y = -node.y * this.camera.scale
    }
    this.onSelectNode(node, this.getNodeConnections(node))
    this.render()
  }

  reheat(amount = 0.85) {
    this.alpha = Math.max(this.alpha, amount)
    if (!this.rafId && this.alpha > 0.005) {
      this.rafId = requestAnimationFrame(this.tick)
    }
  }

  relayout() {
    this.nodes.forEach((node, index) => {
      const angle = index * 2.39996
      const spread = 55 + Math.sqrt(index + 1) * 44
      node.x = Math.cos(angle) * spread
      node.y = Math.sin(angle) * spread
      node.vx = 0
      node.vy = 0
    })
    this.reheat(1)
    for (let i = 0; i < 30; i++) this.stepPhysics()
    this.fitView(false)
  }

  zoomBy(factor) {
    this.camera.scale = Math.max(0.32, Math.min(2.8, this.camera.scale * factor))
    this.render()
  }

  fitView(reRender = true) {
    if (!this.nodes.length) {
      this.camera = { x: 0, y: 0, scale: 1 }
      if (reRender) this.render()
      return
    }
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity
    for (const n of this.nodes) {
      minX = Math.min(minX, n.x - 40)
      maxX = Math.max(maxX, n.x + 40)
      minY = Math.min(minY, n.y - 40)
      maxY = Math.max(maxY, n.y + 40)
    }
    const spanX = Math.max(160, maxX - minX)
    const spanY = Math.max(160, maxY - minY)
    const pad = 64
    const scale = Math.min(
      1.35,
      Math.max(0.38, Math.min((this.width - pad * 2) / spanX, (this.height - pad * 2) / spanY)),
    )
    const cx = (minX + maxX) / 2
    const cy = (minY + maxY) / 2
    this.camera.scale = scale
    this.camera.x = -cx * scale
    this.camera.y = -cy * scale
    if (reRender) this.render()
  }

  stepPhysics() {
    const nodes = this.nodes
    const links = this.links
    const n = nodes.length
    if (!n) return

    const repulsion = 3600
    const centerGravity = 0.022
    const baseDist = 135

    // Repulsion between all node pairs
    for (let i = 0; i < n; i++) {
      const a = nodes[i]
      for (let j = i + 1; j < n; j++) {
        const b = nodes[j]
        let dx = b.x - a.x
        let dy = b.y - a.y
        let distSq = dx * dx + dy * dy
        if (distSq < 1) {
          dx = (Math.random() - 0.5) * 2
          dy = (Math.random() - 0.5) * 2
          distSq = dx * dx + dy * dy
        }
        const dist = Math.sqrt(distSq)
        const minGap = a.radius + b.radius + 26
        let force = repulsion / distSq
        if (dist < minGap) force += (minGap - dist) * 0.45
        const fx = (dx / dist) * force * this.alpha
        const fy = (dy / dist) * force * this.alpha
        if (a !== this.draggedNode) { a.vx -= fx; a.vy -= fy }
        if (b !== this.draggedNode) { b.vx += fx; b.vy += fy }
      }
    }

    // Spring attraction along edges
    for (const link of links) {
      const a = link.source
      const b = link.target
      const dx = b.x - a.x
      const dy = b.y - a.y
      const dist = Math.sqrt(dx * dx + dy * dy) || 1
      const targetDist = baseDist * (1.22 - link.strength * 0.42)
      const springK = 0.055 * (0.65 + link.strength * 0.55)
      const displacement = dist - targetDist
      const fx = (dx / dist) * displacement * springK * this.alpha
      const fy = (dy / dist) * displacement * springK * this.alpha
      if (a !== this.draggedNode) { a.vx += fx; a.vy += fy }
      if (b !== this.draggedNode) { b.vx -= fx; b.vy -= fy }
    }

    // Center gravity & velocity integration
    for (const node of nodes) {
      if (node === this.draggedNode) {
        node.vx = 0
        node.vy = 0
        continue
      }
      node.vx += -node.x * centerGravity * this.alpha
      node.vy += -node.y * centerGravity * this.alpha
      node.vx *= 0.84
      node.vy *= 0.84
      const speed = Math.sqrt(node.vx * node.vx + node.vy * node.vy)
      if (speed > 24) {
        node.vx = (node.vx / speed) * 24
        node.vy = (node.vy / speed) * 24
      }
      node.x += node.vx
      node.y += node.vy
    }

    this.alpha *= 0.985
  }

  tick() {
    this.rafId = null
    if (this.alpha > 0.008 || this.draggedNode) {
      if (this.draggedNode) this.alpha = Math.max(this.alpha, 0.25)
      this.stepPhysics()
      this.render()
      this.rafId = requestAnimationFrame(this.tick)
    } else {
      this.alpha = 0
      this.render()
    }
  }

  screenToWorld(clientX, clientY) {
    const rect = this.canvas.getBoundingClientRect()
    const sx = clientX - rect.left
    const sy = clientY - rect.top
    return {
      x: (sx - this.width / 2 - this.camera.x) / this.camera.scale,
      y: (sy - this.height / 2 - this.camera.y) / this.camera.scale,
      sx,
      sy,
    }
  }

  hitTestNode(wx, wy) {
    for (let i = this.nodes.length - 1; i >= 0; i--) {
      const node = this.nodes[i]
      const dx = wx - node.x
      const dy = wy - node.y
      const hitR = node.radius + 7 / this.camera.scale
      if (dx * dx + dy * dy <= hitR * hitR) return node
    }
    return null
  }

  bindEvents() {
    this.canvas.addEventListener('pointerdown', (event) => {
      const pos = this.screenToWorld(event.clientX, event.clientY)
      const hit = this.hitTestNode(pos.x, pos.y)
      this.pointerDownPos = { x: event.clientX, y: event.clientY }
      this.didDrag = false
      if (hit) {
        this.draggedNode = hit
        this.canvas.setPointerCapture(event.pointerId)
        this.canvas.style.cursor = 'grabbing'
        this.reheat(0.45)
      } else {
        this.isPanning = true
        this.panStart = { x: event.clientX - this.camera.x, y: event.clientY - this.camera.y }
        this.canvas.setPointerCapture(event.pointerId)
        this.canvas.style.cursor = 'grabbing'
      }
    })

    this.canvas.addEventListener('pointermove', (event) => {
      const pos = this.screenToWorld(event.clientX, event.clientY)
      if (this.pointerDownPos) {
        const dist = Math.hypot(event.clientX - this.pointerDownPos.x, event.clientY - this.pointerDownPos.y)
        if (dist > 4) this.didDrag = true
      }

      if (this.draggedNode) {
        this.draggedNode.x = pos.x
        this.draggedNode.y = pos.y
        this.reheat(0.35)
        this.render()
        return
      }

      if (this.isPanning && this.panStart) {
        this.camera.x = event.clientX - this.panStart.x
        this.camera.y = event.clientY - this.panStart.y
        this.render()
        return
      }

      const hit = this.hitTestNode(pos.x, pos.y)
      if (hit !== this.hoveredNode) {
        this.hoveredNode = hit
        this.canvas.style.cursor = hit ? 'pointer' : 'grab'
        this.render()
      }
    })

    const endPointer = (event) => {
      if (this.draggedNode && !this.didDrag) {
        this.selectedNode = this.selectedNode?.id === this.draggedNode.id ? null : this.draggedNode
        this.onSelectNode(this.selectedNode, this.getNodeConnections(this.selectedNode))
      } else if (this.isPanning && !this.didDrag) {
        if (this.selectedNode) {
          this.selectedNode = null
          this.onSelectNode(null, [])
        }
      }
      if (this.canvas.hasPointerCapture(event.pointerId)) {
        this.canvas.releasePointerCapture(event.pointerId)
      }
      this.draggedNode = null
      this.isPanning = false
      this.pointerDownPos = null
      this.panStart = null
      this.canvas.style.cursor = this.hoveredNode ? 'pointer' : 'grab'
      this.render()
    }

    this.canvas.addEventListener('pointerup', endPointer)
    this.canvas.addEventListener('pointercancel', endPointer)

    this.canvas.addEventListener('wheel', (event) => {
      event.preventDefault()
      const rect = this.canvas.getBoundingClientRect()
      const sx = event.clientX - rect.left - this.width / 2
      const sy = event.clientY - rect.top - this.height / 2
      const prevScale = this.camera.scale
      const zoomFactor = event.deltaY < 0 ? 1.1 : 0.91
      const nextScale = Math.max(0.32, Math.min(2.8, prevScale * zoomFactor))
      const ratio = nextScale / prevScale
      this.camera.x = sx - (sx - this.camera.x) * ratio
      this.camera.y = sy - (sy - this.camera.y) * ratio
      this.camera.scale = nextScale
      this.render()
    }, { passive: false })
  }

  render() {
    const ctx = this.ctx
    if (!ctx) return
    ctx.save()
    ctx.scale(this.dpr, this.dpr)

    // Deep obsidian starfield canvas background
    ctx.clearRect(0, 0, this.width, this.height)
    const bgGrad = ctx.createRadialGradient(
      this.width * 0.5, this.height * 0.45, 20,
      this.width * 0.5, this.height * 0.5, Math.max(this.width, this.height) * 0.72,
    )
    bgGrad.addColorStop(0, 'rgba(30, 52, 88, 0.22)')
    bgGrad.addColorStop(0.55, 'rgba(13, 21, 36, 0.12)')
    bgGrad.addColorStop(1, 'rgba(7, 11, 20, 0)')
    ctx.fillStyle = bgGrad
    ctx.fillRect(0, 0, this.width, this.height)

    // Subtle background starlight dust
    for (const star of this.stars) {
      ctx.beginPath()
      ctx.arc(star.x * this.width, star.y * this.height, star.r, 0, Math.PI * 2)
      ctx.fillStyle = `rgba(186, 216, 255, ${star.a})`
      ctx.fill()
    }

    if (!this.nodes.length) {
      ctx.restore()
      return
    }

    // Focus set for 1-hop spotlight on hover or selection
    const focusNode = this.hoveredNode || this.selectedNode
    const focusNeighbors = new Set()
    if (focusNode) {
      focusNeighbors.add(focusNode.id)
      for (const link of this.links) {
        if (link.source.id === focusNode.id) focusNeighbors.add(link.target.id)
        if (link.target.id === focusNode.id) focusNeighbors.add(link.source.id)
      }
    }

    ctx.translate(this.width / 2 + this.camera.x, this.height / 2 + this.camera.y)
    ctx.scale(this.camera.scale, this.camera.scale)

    // Draw edges
    for (const link of this.links) {
      const isHighlighted = !focusNode || link.source.id === focusNode.id || link.target.id === focusNode.id
      const color = EDGE_TYPE_COLORS[link.type] || '#38bdf8'
      const alpha = focusNode
        ? (isHighlighted ? (link.pending ? 0.78 : 0.92) : 0.08)
        : (link.pending ? 0.45 : 0.42 + link.strength * 0.36)

      const dx = link.target.x - link.source.x
      const dy = link.target.y - link.source.y
      const dist = Math.sqrt(dx * dx + dy * dy) || 1
      const ux = dx / dist
      const uy = dy / dist
      const sx = link.source.x + ux * (link.source.radius + 3)
      const sy = link.source.y + uy * (link.source.radius + 3)
      const tx = link.target.x - ux * (link.target.radius + 5)
      const ty = link.target.y - uy * (link.target.radius + 5)

      ctx.save()
      ctx.beginPath()
      ctx.moveTo(sx, sy)
      ctx.lineTo(tx, ty)
      ctx.strokeStyle = color
      ctx.globalAlpha = alpha
      ctx.lineWidth = (link.pending ? 1.3 : 1.2 + link.strength * 2.1) / Math.sqrt(this.camera.scale)
      if (link.pending) ctx.setLineDash([5, 5])
      if (isHighlighted && focusNode) {
        ctx.shadowColor = color
        ctx.shadowBlur = 10
      }
      ctx.stroke()

      // Directional arrowhead for directed edges
      if (link.direction !== 'bidirectional' && dist > link.source.radius + link.target.radius + 14) {
        const headLen = 7.5
        const angle = Math.atan2(dy, dx)
        ctx.setLineDash([])
        ctx.beginPath()
        ctx.moveTo(tx, ty)
        ctx.lineTo(tx - headLen * Math.cos(angle - Math.PI / 6), ty - headLen * Math.sin(angle - Math.PI / 6))
        ctx.lineTo(tx - headLen * Math.cos(angle + Math.PI / 6), ty - headLen * Math.sin(angle + Math.PI / 6))
        ctx.closePath()
        ctx.fillStyle = color
        ctx.fill()
      }

      // Edge label when focused
      if (focusNode && isHighlighted && dist > 60) {
        const mx = (sx + tx) / 2
        const my = (sy + ty) / 2
        const label = `${EDGE_TYPE_LABELS[link.type] || link.type} ${Math.round(link.strength * 100)}%`
        ctx.setLineDash([])
        ctx.shadowBlur = 0
        ctx.font = '600 10px Inter, "PingFang SC", sans-serif'
        const tw = ctx.measureText(label).width
        ctx.globalAlpha = 0.92
        ctx.fillStyle = '#0c1424'
        ctx.beginPath()
        ctx.roundRect(mx - tw / 2 - 6, my - 9, tw + 12, 18, 9)
        ctx.fill()
        ctx.strokeStyle = color
        ctx.lineWidth = 0.8
        ctx.stroke()
        ctx.fillStyle = '#e8f1ff'
        ctx.textAlign = 'center'
        ctx.textBaseline = 'middle'
        ctx.fillText(label, mx, my + 0.5)
      }
      ctx.restore()
    }

    // Draw nodes
    for (const node of this.nodes) {
      const color = DEPTH_NODE_COLORS[node.depth] || '#38bdf8'
      const isFocused = focusNode?.id === node.id
      const isNeighbor = !focusNode || focusNeighbors.has(node.id)
      const isSelected = this.selectedNode?.id === node.id

      ctx.save()
      ctx.globalAlpha = isNeighbor ? 1 : 0.18

      // Outer nebula halo
      const haloR = node.radius * (isFocused || isSelected ? 2.6 : 1.9)
      const halo = ctx.createRadialGradient(node.x, node.y, node.radius * 0.4, node.x, node.y, haloR)
      halo.addColorStop(0, `${color}55`)
      halo.addColorStop(1, `${color}00`)
      ctx.beginPath()
      ctx.arc(node.x, node.y, haloR, 0, Math.PI * 2)
      ctx.fillStyle = halo
      ctx.fill()

      // Core orb
      ctx.beginPath()
      ctx.arc(node.x, node.y, node.radius, 0, Math.PI * 2)
      ctx.fillStyle = '#0f1729'
      ctx.fill()
      ctx.lineWidth = isSelected || isFocused ? 2.6 : 1.8
      ctx.strokeStyle = color
      ctx.shadowColor = color
      ctx.shadowBlur = isSelected || isFocused ? 16 : 8
      ctx.stroke()

      // Inner bright nucleus
      ctx.shadowBlur = 0
      ctx.beginPath()
      ctx.arc(node.x, node.y, Math.max(3, node.radius * 0.44), 0, Math.PI * 2)
      ctx.fillStyle = color
      ctx.fill()

      // Selection ring
      if (isSelected) {
        ctx.beginPath()
        ctx.arc(node.x, node.y, node.radius + 5.5, 0, Math.PI * 2)
        ctx.strokeStyle = '#eef6ff'
        ctx.lineWidth = 1.4
        ctx.setLineDash([4, 3])
        ctx.stroke()
        ctx.setLineDash([])
      }

      // Label visibility: show for selected/hovered/neighbors, hubs, or when zoomed in / few nodes
      const showLabel = isFocused || isSelected || (focusNode && isNeighbor) || this.nodes.length <= 18 || node.degree >= 2 || this.camera.scale >= 1.05
      if (showLabel) {
        const text = truncateText(node.content, isFocused || isSelected ? 24 : 15)
        ctx.font = `${isFocused || isSelected ? 600 : 500} 11px Inter, "PingFang SC", sans-serif`
        ctx.textAlign = 'center'
        ctx.textBaseline = 'top'
        const tw = ctx.measureText(text).width
        const ly = node.y + node.radius + 7
        ctx.fillStyle = 'rgba(8, 13, 24, 0.82)'
        ctx.beginPath()
        ctx.roundRect(node.x - tw / 2 - 6, ly - 2, tw + 12, 18, 6)
        ctx.fill()
        ctx.fillStyle = isFocused || isSelected ? '#ffffff' : '#c6d6ec'
        ctx.fillText(text, node.x, ly + 1)
      }

      ctx.restore()
    }

    ctx.restore()
  }
}
