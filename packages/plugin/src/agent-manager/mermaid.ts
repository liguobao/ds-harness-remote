import type { ClientReact } from '../client/types.js'

const MAX_SOURCE_CHARS = 16_384
const MAX_NODES = 80
const MAX_EDGES = 160
const MAX_CACHE = 64

export type GraphShape = 'rect' | 'round' | 'stadium' | 'circle' | 'diamond' | 'database' | 'hexagon' | 'start' | 'end'
export type GraphEdgeStyle = 'solid' | 'dotted' | 'thick'

export type LayoutNode = {
  id: string
  label: string
  shape: GraphShape
  x: number
  y: number
  width: number
  height: number
}

export type LayoutEdge = {
  from: string
  to: string
  label?: string
  style: GraphEdgeStyle
  arrow: boolean
  path: string
  labelX?: number
  labelY?: number
}

export type LayoutSubgraph = {
  title: string
  x: number
  y: number
  width: number
  height: number
}

export type FlowchartLayout = {
  kind: 'flowchart' | 'state'
  width: number
  height: number
  nodes: LayoutNode[]
  edges: LayoutEdge[]
  subgraphs: LayoutSubgraph[]
}

export type SequenceMessage = {
  fromIdx: number
  toIdx: number
  label: string
  y: number
  dashed: boolean
  cross: boolean
  self: boolean
}

export type SequenceNote = {
  x: number
  y: number
  width: number
  height: number
  text: string
}

export type SequenceBlock = {
  kind: string
  label: string
  x: number
  y: number
  width: number
  height: number
  dividers: Array<{ y: number; label: string }>
}

export type SequenceLayout = {
  kind: 'sequence'
  width: number
  height: number
  participants: Array<{ id: string; label: string; x: number; width: number; actor: boolean }>
  messages: SequenceMessage[]
  notes: SequenceNote[]
  blocks: SequenceBlock[]
  lifelineTop: number
  lifelineBottom: number
}

export type PieSlice = {
  label: string
  value: number
  pct: number
  path: string
  color: string
}

export type PieLayout = {
  kind: 'pie'
  title?: string
  showData: boolean
  width: number
  height: number
  cx: number
  cy: number
  radius: number
  slices: PieSlice[]
}

export type MermaidDiagramLayout = FlowchartLayout | SequenceLayout | PieLayout
export type MermaidParseResult = { ok: true; diagram: MermaidDiagramLayout } | { ok: false }

const PIE_COLORS = [
  'var(--ag-brand)',
  'var(--ag-ok)',
  'var(--ag-warn)',
  '#7c6cf0',
  '#2ba3b5',
  'var(--ag-danger)',
  '#c779d0',
  '#8c99a8',
]

function measureTextWidth(text: string, fontSize = 12): number {
  let units = 0
  for (const ch of text) {
    units += ch.charCodeAt(0) > 127 ? 1.0 : 0.62
  }
  return Math.ceil(units * fontSize)
}

function unquote(text: string): string {
  const t = text.trim()
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith('\'') && t.endsWith('\''))) {
    return t.slice(1, -1).trim()
  }
  return t
}

function cleanLabel(text: string): string {
  return unquote(text.replace(/<br\s*\/?>/gi, ' ')).slice(0, 80)
}

const CLASS_SHORTHAND_RE = /(?::::[A-Za-z0-9_-]+)+$/

function stripInlineComment(line: string): string {
  let quote: '\'' | '"' | undefined
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    if (quote) {
      if (ch === '\\') { i++; continue }
      if (ch === quote) quote = undefined
      continue
    }
    if (ch === '"' || (ch === '\'' && (i === 0 || !/[A-Za-z0-9]/.test(line[i - 1]!)))) {
      quote = ch
      continue
    }
    if (ch === '%' && line[i + 1] === '%') return line.slice(0, i)
  }
  return line
}

function parseNodeToken(raw: string): { id: string; label?: string; shape?: GraphShape } | undefined {
  const token = raw.trim().replace(CLASS_SHORTHAND_RE, '').trim()
  if (!token) return undefined
  // Check longer delimiters first.
  const patterns: Array<[RegExp, GraphShape]> = [
    [/^([A-Za-z0-9_.-]+)\(\[([\s\S]*?)\]\)$/, 'stadium'],
    [/^([A-Za-z0-9_.-]+)\(\(([\s\S]*?)\)\)$/, 'circle'],
    [/^([A-Za-z0-9_.-]+)\[\(([\s\S]*?)\)\]$/, 'database'],
    [/^([A-Za-z0-9_.-]+)\{\{([\s\S]*?)\}\}$/, 'hexagon'],
    [/^([A-Za-z0-9_.-]+)\[([\s\S]*?)\]$/, 'rect'],
    [/^([A-Za-z0-9_.-]+)\(([\s\S]*?)\)$/, 'round'],
    [/^([A-Za-z0-9_.-]+)\{([\s\S]*?)\}$/, 'diamond'],
  ]
  for (const [re, shape] of patterns) {
    const m = re.exec(token)
    if (m) return { id: m[1]!, label: cleanLabel(m[2]!), shape }
  }
  const bare = /^([A-Za-z0-9_.-]+)$/.exec(token)
  if (bare) return { id: bare[1]! }
  return undefined
}

const ARROW_RE = /^\s*(-->|---|-\.->|-\.-|==>|===)(\|([^|]*)\|)?\s*/

function splitEdgeChain(line: string): Array<{
  from: { id: string; label?: string; shape?: GraphShape }
  to: { id: string; label?: string; shape?: GraphShape }
  style: GraphEdgeStyle
  arrow: boolean
  label?: string
}> | undefined {
  const parts: Array<{ raw: string; arrow?: { style: GraphEdgeStyle; arrow: boolean; label?: string } }> = []
  let rest = line.trim()
  while (rest.length > 0) {
    let idx = -1
    let matched: { len: number; style: GraphEdgeStyle; arrow: boolean; label?: string } | undefined
    let depthBracket = 0
    let depthParen = 0
    let depthBrace = 0
    let inQuote = false
    for (let i = 0; i < rest.length; i++) {
      const ch = rest[i]!
      if (ch === '"') { inQuote = !inQuote; continue }
      if (inQuote) continue
      if (ch === '[') depthBracket++
      else if (ch === ']') depthBracket = Math.max(0, depthBracket - 1)
      else if (ch === '(') depthParen++
      else if (ch === ')') depthParen = Math.max(0, depthParen - 1)
      else if (ch === '{') depthBrace++
      else if (ch === '}') depthBrace = Math.max(0, depthBrace - 1)
      if (depthBracket === 0 && depthParen === 0 && depthBrace === 0) {
        if (ch === '-' && rest.startsWith('-- ', i) && rest[i + 3] && rest[i + 3] !== '-') {
          const endIdx = rest.indexOf(' -->', i + 3)
          if (endIdx > i + 3) {
            const rawLabel = rest.slice(i + 3, endIdx).trim()
            if (rawLabel) {
              idx = i
              matched = { len: endIdx + 4 - i, style: 'solid', arrow: true, label: cleanLabel(rawLabel) }
              break
            }
          }
        }
        if (ch === '-' || ch === '=' || ch === ' ') {
          const sub = rest.slice(i)
          const m = ARROW_RE.exec(sub)
          if (m) {
            const op = m[1]!
            idx = i
            matched = {
              len: m[0].length,
              style: op.startsWith('-.') ? 'dotted' : op.startsWith('==') ? 'thick' : 'solid',
              arrow: op.endsWith('>'),
              ...(m[3] ? { label: cleanLabel(m[3]) } : {}),
            }
            break
          }
        }
      }
    }
    if (idx < 0 || !matched) {
      parts.push({ raw: rest.trim() })
      break
    }
    parts.push({ raw: rest.slice(0, idx).trim(), arrow: matched })
    rest = rest.slice(idx + matched.len).trim()
  }
  if (parts.length < 2) return undefined
  const edges: Array<{
    from: { id: string; label?: string; shape?: GraphShape }
    to: { id: string; label?: string; shape?: GraphShape }
    style: GraphEdgeStyle
    arrow: boolean
    label?: string
  }> = []
  for (let i = 0; i < parts.length - 1; i++) {
    const left = parseNodeToken(parts[i]!.raw)
    const right = parseNodeToken(parts[i + 1]!.raw)
    const arr = parts[i]!.arrow
    if (!left || !right || !arr) return undefined
    edges.push({
      from: left,
      to: right,
      style: arr.style,
      arrow: arr.arrow,
      ...(arr.label ? { label: arr.label } : {}),
    })
  }
  return edges
}

function layoutDirectedGraph(
  kind: 'flowchart' | 'state',
  direction: 'TD' | 'BT' | 'LR' | 'RL',
  nodeMap: Map<string, { id: string; label: string; shape: GraphShape; group?: number }>,
  edges: Array<{ from: string; to: string; label?: string; style: GraphEdgeStyle; arrow: boolean }>,
  groupTitles: string[],
): FlowchartLayout {
  const ids = [...nodeMap.keys()]
  const incoming = new Map<string, number>()
  const adj = new Map<string, string[]>()
  for (const id of ids) {
    incoming.set(id, 0)
    adj.set(id, [])
  }
  for (const e of edges) {
    if (e.from === e.to) continue
    adj.get(e.from)?.push(e.to)
    incoming.set(e.to, (incoming.get(e.to) ?? 0) + 1)
  }
  // BFS longest-path layer assignment (cycle-safe).
  const layer = new Map<string, number>()
  const queue = ids.filter(id => (incoming.get(id) ?? 0) === 0)
  if (!queue.length && ids.length) queue.push(ids[0]!)
  for (const id of queue) layer.set(id, 0)
  const visitedCount = new Map<string, number>()
  let qIdx = 0
  while (qIdx < queue.length) {
    const u = queue[qIdx++]!
    const lu = layer.get(u) ?? 0
    for (const v of adj.get(u) ?? []) {
      const nextLayer = lu + 1
      if (nextLayer > (layer.get(v) ?? -1) && (visitedCount.get(v) ?? 0) < ids.length) {
        layer.set(v, nextLayer)
        visitedCount.set(v, (visitedCount.get(v) ?? 0) + 1)
        queue.push(v)
      }
    }
  }
  for (const id of ids) if (!layer.has(id)) layer.set(id, 0)

  const maxLayer = Math.max(0, ...layer.values())
  const ranks: string[][] = Array.from({ length: maxLayer + 1 }, () => [])
  for (const id of ids) ranks[layer.get(id)!]!.push(id)

  // Simple barycenter pass to reduce crossings.
  for (let r = 1; r < ranks.length; r++) {
    const prevPos = new Map(ranks[r - 1]!.map((id, idx) => [id, idx]))
    ranks[r]!.sort((a, b) => {
      const avg = (nodeId: string) => {
        const preds = edges.filter(e => e.to === nodeId && prevPos.has(e.from)).map(e => prevPos.get(e.from)!)
        return preds.length ? preds.reduce((s, p) => s + p, 0) / preds.length : Number.MAX_SAFE_INTEGER
      }
      return avg(a) - avg(b)
    })
  }
  if (direction === 'BT' || direction === 'RL') ranks.reverse()

  const horizontal = direction === 'LR' || direction === 'RL'
  const sized = new Map<string, { w: number; h: number }>()
  for (const [id, n] of nodeMap) {
    if (n.shape === 'start' || n.shape === 'end') {
      sized.set(id, { w: 22, h: 22 })
      continue
    }
    const textW = measureTextWidth(n.label, 12)
    const w = Math.max(n.shape === 'circle' ? 56 : 76, Math.min(220, textW + (n.shape === 'diamond' ? 40 : 28)))
    const h = n.shape === 'diamond' ? 50 : n.shape === 'circle' ? Math.min(90, w) : n.shape === 'database' ? 44 : 36
    sized.set(id, { w, h })
  }

  const pad = 28
  const gapMain = horizontal ? 62 : 48
  const gapCross = horizontal ? 24 : 28
  const rankCross = ranks.map(rank => {
    const total = rank.reduce((sum, id) => sum + (horizontal ? sized.get(id)!.h : sized.get(id)!.w), 0)
    return total + Math.max(0, rank.length - 1) * gapCross
  })
  const maxCross = Math.max(120, ...rankCross)
  const rankMain = ranks.map(rank => Math.max(24, ...rank.map(id => horizontal ? sized.get(id)!.w : sized.get(id)!.h)))

  const placed = new Map<string, LayoutNode>()
  let mainOffset = pad
  ranks.forEach((rank, rIdx) => {
    const crossUsed = rankCross[rIdx]!
    let crossOffset = pad + (maxCross - crossUsed) / 2
    const span = rankMain[rIdx]!
    for (const id of rank) {
      const n = nodeMap.get(id)!
      const { w, h } = sized.get(id)!
      const x = horizontal ? mainOffset + (span - w) / 2 : crossOffset
      const y = horizontal ? crossOffset : mainOffset + (span - h) / 2
      placed.set(id, { id, label: n.label, shape: n.shape, x, y, width: w, height: h })
      crossOffset += (horizontal ? h : w) + gapCross
    }
    mainOffset += span + gapMain
  })

  const totalMain = mainOffset - gapMain + pad
  const totalCross = maxCross + pad * 2
  const width = Math.max(180, Math.ceil(horizontal ? totalMain : totalCross))
  const height = Math.max(96, Math.ceil(horizontal ? totalCross : totalMain))

  const subgraphs: LayoutSubgraph[] = []
  groupTitles.forEach((title, gIdx) => {
    const members = [...nodeMap.values()].filter(n => n.group === gIdx).map(n => placed.get(n.id)!).filter(Boolean)
    if (!members.length) return
    const minX = Math.min(...members.map(m => m.x)) - 14
    const minY = Math.min(...members.map(m => m.y)) - 26
    const maxX = Math.max(...members.map(m => m.x + m.width)) + 14
    const maxY = Math.max(...members.map(m => m.y + m.height)) + 14
    subgraphs.push({ title, x: minX, y: minY, width: maxX - minX, height: maxY - minY })
  })

  const layoutEdges: LayoutEdge[] = []
  for (const e of edges) {
    const a = placed.get(e.from)
    const b = placed.get(e.to)
    if (!a || !b) continue
    if (a.id === b.id) {
      const sx = a.x + a.width
      const sy = a.y + a.height / 2
      const path = `M ${sx} ${sy - 5} C ${sx + 34} ${sy - 26}, ${sx + 34} ${sy + 26}, ${sx} ${sy + 5}`
      layoutEdges.push({ ...e, path, ...(e.label ? { labelX: sx + 30, labelY: sy } : {}) })
      continue
    }
    const aRank = layer.get(a.id) ?? 0
    const bRank = layer.get(b.id) ?? 0
    const forward = (direction === 'BT' || direction === 'RL') ? aRank >= bRank : aRank <= bRank
    if (horizontal) {
      const x1 = forward ? a.x + a.width : a.x
      const y1 = a.y + a.height / 2
      const x2 = forward ? b.x : b.x + b.width
      const y2 = b.y + b.height / 2
      const dx = Math.max(24, Math.abs(x2 - x1) * 0.5) * (forward ? 1 : -1)
      const path = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`
      layoutEdges.push({ ...e, path, ...(e.label ? { labelX: (x1 + x2) / 2, labelY: (y1 + y2) / 2 } : {}) })
    } else {
      const x1 = a.x + a.width / 2
      const y1 = forward ? a.y + a.height : a.y
      const x2 = b.x + b.width / 2
      const y2 = forward ? b.y : b.y + b.height
      const dy = Math.max(20, Math.abs(y2 - y1) * 0.5) * (forward ? 1 : -1)
      const path = `M ${x1} ${y1} C ${x1} ${y1 + dy}, ${x2} ${y2 - dy}, ${x2} ${y2}`
      layoutEdges.push({ ...e, path, ...(e.label ? { labelX: (x1 + x2) / 2, labelY: (y1 + y2) / 2 } : {}) })
    }
  }

  return { kind, width, height, nodes: [...placed.values()], edges: layoutEdges, subgraphs }
}

const stripSemi = (s: string) => stripInlineComment(s).trim().replace(/;+\s*$/, '').trim()

function parseFlowchart(header: string, bodyLines: string[]): MermaidParseResult {
  const dirMatch = /^(?:flowchart|graph)(?:\s+(TD|TB|BT|LR|RL))?\s*$/i.exec(header)
  if (!dirMatch) return { ok: false }
  const rawDir = (dirMatch[1] ?? 'TD').toUpperCase()
  const direction: 'TD' | 'BT' | 'LR' | 'RL' = rawDir === 'TB' ? 'TD' : rawDir as 'TD' | 'BT' | 'LR' | 'RL'

  const nodes = new Map<string, { id: string; label: string; shape: GraphShape; group?: number }>()
  const edges: Array<{ from: string; to: string; label?: string; style: GraphEdgeStyle; arrow: boolean }> = []
  const groupTitles: string[] = []
  const groupStack: number[] = []

  const ensureNode = (tok: { id: string; label?: string; shape?: GraphShape }) => {
    const existing = nodes.get(tok.id)
    if (existing) {
      if (tok.label !== undefined) existing.label = tok.label
      if (tok.shape !== undefined) existing.shape = tok.shape
      if (existing.group === undefined && groupStack.length > 0) existing.group = groupStack.at(-1)!
      return
    }
    if (nodes.size >= MAX_NODES) throw new Error('MERMAID_LIMIT')
    nodes.set(tok.id, {
      id: tok.id,
      label: tok.label ?? tok.id,
      shape: tok.shape ?? 'rect',
      ...(groupStack.length > 0 ? { group: groupStack.at(-1)! } : {}),
    })
  }

  try {
    for (const rawLine of bodyLines) {
      const line = stripSemi(rawLine)
      if (!line || line.startsWith('%%')) continue
      if (/^(?:classDef|class|style|linkStyle|click)\s+/i.test(line)) continue
      const subMatch = /^subgraph\s+(?:[A-Za-z0-9_.-]+\s+\[([^\]]+)\]|(.+))$/i.exec(line)
      if (subMatch) {
        groupTitles.push(cleanLabel(subMatch[1] ?? subMatch[2] ?? 'Group'))
        groupStack.push(groupTitles.length - 1)
        continue
      }
      if (line === 'end') {
        groupStack.pop()
        continue
      }
      const chain = splitEdgeChain(line)
      if (chain) {
        for (const e of chain) {
          ensureNode(e.from)
          ensureNode(e.to)
          if (edges.length >= MAX_EDGES) throw new Error('MERMAID_LIMIT')
          edges.push({ from: e.from.id, to: e.to.id, style: e.style, arrow: e.arrow, ...(e.label ? { label: e.label } : {}) })
        }
        continue
      }
      const single = parseNodeToken(line)
      if (single) ensureNode(single)
    }
    if (nodes.size === 0) return { ok: false }
    return { ok: true, diagram: layoutDirectedGraph('flowchart', direction, nodes, edges, groupTitles) }
  } catch {
    return { ok: false }
  }
}

function parseStateDiagram(bodyLines: string[]): MermaidParseResult {
  const nodes = new Map<string, { id: string; label: string; shape: GraphShape }>()
  const edges: Array<{ from: string; to: string; label?: string; style: GraphEdgeStyle; arrow: boolean }> = []
  let starCounter = 0

  const ensureState = (rawId: string, isEnd = false): string => {
    const t = rawId.trim()
    if (t === '[*]') {
      const id = isEnd ? '__end__' : `__start_${starCounter++}`
      if (!nodes.has(id)) {
        if (nodes.size >= MAX_NODES) throw new Error('MERMAID_LIMIT')
        nodes.set(id, { id, label: '', shape: isEnd ? 'end' : 'start' })
      }
      return id
    }
    if (!nodes.has(t)) {
      if (nodes.size >= MAX_NODES) throw new Error('MERMAID_LIMIT')
      nodes.set(t, { id: t, label: t, shape: 'round' })
    }
    return t
  }

  try {
    for (const rawLine of bodyLines) {
      const line = stripSemi(rawLine)
      if (!line || line.startsWith('%%') || /^direction\s+/i.test(line)) continue
      const alias = /^state\s+"([^"]+)"\s+as\s+([A-Za-z0-9_.-]+)$/i.exec(line)
      if (alias) {
        ensureState(alias[2]!)
        nodes.get(alias[2]!)!.label = cleanLabel(alias[1]!)
        continue
      }
      const trans = /^(\[\*\]|[A-Za-z0-9_.-]+?)(?::::[A-Za-z0-9_-]+)*\s*-->\s*(\[\*\]|[A-Za-z0-9_.-]+)(?::::[A-Za-z0-9_-]+)*(?:\s*:\s*(.+))?$/.exec(line)
      if (trans) {
        const fromId = ensureState(trans[1]!, false)
        const toId = ensureState(trans[2]!, trans[2] === '[*]')
        if (edges.length >= MAX_EDGES) throw new Error('MERMAID_LIMIT')
        edges.push({ from: fromId, to: toId, style: 'solid', arrow: true, ...(trans[3] ? { label: cleanLabel(trans[3]) } : {}) })
        continue
      }
      const desc = /^([A-Za-z0-9_.-]+)(?::::[A-Za-z0-9_-]+)*\s*:\s*(.+)$/.exec(line)
      if (desc) {
        const id = ensureState(desc[1]!)
        nodes.get(id)!.label = cleanLabel(desc[2]!)
      }
    }
    if (nodes.size === 0) return { ok: false }
    return { ok: true, diagram: layoutDirectedGraph('state', 'TD', nodes, edges, []) }
  } catch {
    return { ok: false }
  }
}

function parseSequenceDiagram(bodyLines: string[]): MermaidParseResult {
  const participants: Array<{ id: string; label: string; actor: boolean }> = []
  const idxMap = new Map<string, number>()
  const messages: SequenceMessage[] = []
  const notes: SequenceNote[] = []
  const blocks: SequenceBlock[] = []
  const openBlocks: Array<{ block: SequenceBlock; startY: number }> = []

  const ensurePart = (id: string, label?: string, actor = false): number => {
    const clean = id.trim()
    const existing = idxMap.get(clean)
    if (existing !== undefined) {
      if (label) participants[existing]!.label = cleanLabel(label)
      if (actor) participants[existing]!.actor = true
      return existing
    }
    if (participants.length >= MAX_NODES) throw new Error('MERMAID_LIMIT')
    const idx = participants.length
    participants.push({ id: clean, label: cleanLabel(label ?? clean), actor })
    idxMap.set(clean, idx)
    return idx
  }

  let y = 74
  try {
    for (const rawLine of bodyLines) {
      const line = stripInlineComment(rawLine).trim()
      if (!line || /^(?:activate|deactivate|autonumber)\b/i.test(stripSemi(line))) continue
      const partMatch = /^(participant|actor)\s+([A-Za-z0-9_.-]+)(?:\s+as\s+(.+))?$/i.exec(stripSemi(line))
      if (partMatch) {
        ensurePart(partMatch[2]!, partMatch[3], partMatch[1]!.toLowerCase() === 'actor')
        continue
      }
      const blockStart = /^(alt|opt|loop|par|critical|break)\b\s*(.*)$/i.exec(line)
      if (blockStart) {
        const block: SequenceBlock = {
          kind: blockStart[1]!.toLowerCase(),
          label: cleanLabel(blockStart[2] ?? ''),
          x: 0,
          y: y - 8,
          width: 0,
          height: 0,
          dividers: [],
        }
        openBlocks.push({ block, startY: y - 8 })
        blocks.push(block)
        y += 22
        continue
      }
      const blockMid = /^(else|and)\b\s*(.*)$/i.exec(line)
      if (blockMid && openBlocks.length > 0) {
        openBlocks.at(-1)!.block.dividers.push({ y, label: cleanLabel(blockMid[2] ?? '') })
        y += 22
        continue
      }
      if (stripSemi(line) === 'end' && openBlocks.length > 0) {
        const closed = openBlocks.pop()!
        closed.block.height = Math.max(30, y - closed.startY + 6)
        y += 14
        continue
      }
      const noteMatch = /^Note\s+(left of|right of|over)\s+([A-Za-z0-9_.,\s-]+?)\s*:\s*(.+)$/i.exec(line)
      if (noteMatch) {
        const targets = noteMatch[2]!.split(',').map(s => ensurePart(s)).filter(Number.isInteger)
        if (targets.length) {
          notes.push({
            x: targets[0]!, // temp participant index; resolved below
            y,
            width: Math.max(70, Math.min(200, measureTextWidth(cleanLabel(noteMatch[3]!), 11) + 18)),
            height: 24,
            text: cleanLabel(noteMatch[3]!),
          })
          y += 36
        }
        continue
      }
      const msgMatch = /^([A-Za-z0-9_.-]+?)\s*(-->>|->>|-->|->|--x|-x)\s*([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line)
      if (msgMatch) {
        const fromIdx = ensurePart(msgMatch[1]!)
        const toIdx = ensurePart(msgMatch[3]!)
        const op = msgMatch[2]!
        const self = fromIdx === toIdx
        if (messages.length >= MAX_EDGES) throw new Error('MERMAID_LIMIT')
        messages.push({
          fromIdx,
          toIdx,
          label: cleanLabel(msgMatch[4] ?? ''),
          y,
          dashed: op.startsWith('--'),
          cross: op.endsWith('x'),
          self,
        })
        y += self ? 44 : 38
      }
    }
    if (participants.length === 0 || (messages.length === 0 && notes.length === 0)) return { ok: false }
    while (openBlocks.length > 0) {
      const open = openBlocks.pop()!
      open.block.height = Math.max(30, y - open.startY + 6)
    }

    const colGap = 32
    const minColW = 92
    const placedParts: SequenceLayout['participants'] = []
    let x = 24
    for (const p of participants) {
      const w = Math.max(minColW, Math.min(180, measureTextWidth(p.label, 12) + 24))
      placedParts.push({ id: p.id, label: p.label, x: x + w / 2, width: w, actor: p.actor })
      x += w + colGap
    }
    const width = Math.max(240, Math.ceil(x - colGap + 24))
    const resolvedNotes = notes.map(n => {
      const cx = placedParts[n.x]?.x ?? width / 2
      return { ...n, x: Math.max(10, Math.min(width - n.width - 10, cx - n.width / 2)) }
    })
    for (const b of blocks) {
      b.x = 14
      b.width = width - 28
    }
    const lifelineBottom = y + 12
    return {
      ok: true,
      diagram: {
        kind: 'sequence',
        width,
        height: lifelineBottom + 44,
        participants: placedParts,
        messages,
        notes: resolvedNotes,
        blocks,
        lifelineTop: 46,
        lifelineBottom,
      },
    }
  } catch {
    return { ok: false }
  }
}

function parsePie(header: string, bodyLines: string[]): MermaidParseResult {
  const showData = /\bshowData\b/i.test(header)
  let title: string | undefined
  const raw: Array<{ label: string; value: number }> = []
  for (const rawLine of bodyLines) {
    const line = stripInlineComment(rawLine).trim()
    if (!line) continue
    const tMatch = /^title\s+(.+)$/i.exec(line)
    if (tMatch) { title = cleanLabel(tMatch[1]!); continue }
    const sMatch = /^"([^"]+)"\s*:\s*([0-9]+(?:\.[0-9]+)?)$/.exec(line)
    if (sMatch) {
      const val = Number(sMatch[2])
      if (Number.isFinite(val) && val > 0 && raw.length < 24) raw.push({ label: cleanLabel(sMatch[1]!), value: val })
    }
  }
  const total = raw.reduce((s, r) => s + r.value, 0)
  if (!raw.length || total <= 0) return { ok: false }

  const cx = 92
  const cy = title ? 112 : 92
  const radius = 66
  let angle = -Math.PI / 2
  const slices: PieSlice[] = raw.map((item, idx) => {
    const pct = item.value / total
    const sweep = pct * Math.PI * 2
    const x1 = cx + radius * Math.cos(angle)
    const y1 = cy + radius * Math.sin(angle)
    const end = angle + sweep
    const x2 = cx + radius * Math.cos(end)
    const y2 = cy + radius * Math.sin(end)
    const largeArc = sweep > Math.PI ? 1 : 0
    const path = raw.length === 1
      ? `M ${cx} ${cy - radius} A ${radius} ${radius} 0 1 1 ${cx - 0.01} ${cy - radius} Z`
      : `M ${cx} ${cy} L ${x1.toFixed(2)} ${y1.toFixed(2)} A ${radius} ${radius} 0 ${largeArc} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} Z`
    angle = end
    return { label: item.label, value: item.value, pct, path, color: PIE_COLORS[idx % PIE_COLORS.length]! }
  })
  const legendH = slices.length * 22 + 24
  const height = Math.max(cy + radius + 24, (title ? 40 : 18) + legendH)
  return { ok: true, diagram: { kind: 'pie', title, showData, width: 420, height, cx, cy, radius, slices } }
}

const cache = new Map<string, MermaidParseResult>()

/** Parse supported Mermaid diagram types into pure layout geometry (cached LRU). */
export function parseMermaidDiagram(source: string): MermaidParseResult {
  if (!source || source.length > MAX_SOURCE_CHARS) return { ok: false }
  const cached = cache.get(source)
  if (cached) {
    cache.delete(source)
    cache.set(source, cached)
    return cached
  }
  const lines = source.replace(/\r\n/g, '\n').split('\n')
  let firstIdx = 0
  while (firstIdx < lines.length && !stripInlineComment(lines[firstIdx]!).trim()) {
    firstIdx += 1
  }
  let result: MermaidParseResult = { ok: false }
  if (firstIdx < lines.length) {
    const header = stripSemi(lines[firstIdx]!)
    const body = lines.slice(firstIdx + 1)
    if (/^(?:flowchart|graph)\b/i.test(header)) result = parseFlowchart(header, body)
    else if (/^stateDiagram(?:-v2)?\s*$/i.test(header)) result = parseStateDiagram(body)
    else if (/^sequenceDiagram\s*$/i.test(header)) result = parseSequenceDiagram(body)
    else if (/^pie\b/i.test(header)) result = parsePie(header, body)
  }
  cache.set(source, result)
  if (cache.size > MAX_CACHE) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  return result
}

function renderFlowchartSvg(React: ClientReact, diagram: FlowchartLayout, key: string): unknown {
  const h = React.createElement
  const markerId = `ag-arr-${key.replace(/[^A-Za-z0-9_-]/g, '')}`
  const renderShape = (n: LayoutNode) => {
    const { x, y, width: w, height: ht } = n
    const cx = x + w / 2
    const cy = y + ht / 2
    const baseStyle = { fill: 'var(--ag-surface-2)', stroke: 'var(--ag-border)', strokeWidth: 1.25 }
    if (n.shape === 'start') return h('circle', { key: `${key}-n-${n.id}`, cx, cy, r: 8, fill: 'var(--ag-ink)' })
    if (n.shape === 'end') {
      return h('g', { key: `${key}-n-${n.id}` },
        h('circle', { cx, cy, r: 10, fill: 'none', stroke: 'var(--ag-ink)', strokeWidth: 1.5 }),
        h('circle', { cx, cy, r: 5.5, fill: 'var(--ag-ink)' }))
    }
    let shapeEl: unknown
    if (n.shape === 'diamond') {
      shapeEl = h('polygon', { points: `${cx},${y} ${x + w},${cy} ${cx},${y + ht} ${x},${cy}`, ...baseStyle })
    } else if (n.shape === 'circle') {
      shapeEl = h('ellipse', { cx, cy, rx: w / 2, ry: ht / 2, ...baseStyle })
    } else if (n.shape === 'hexagon') {
      const dx = 12
      shapeEl = h('polygon', { points: `${x + dx},${y} ${x + w - dx},${y} ${x + w},${cy} ${x + w - dx},${y + ht} ${x + dx},${y + ht} ${x},${cy}`, ...baseStyle })
    } else if (n.shape === 'stadium') {
      shapeEl = h('rect', { x, y, width: w, height: ht, rx: ht / 2, ry: ht / 2, ...baseStyle })
    } else if (n.shape === 'round') {
      shapeEl = h('rect', { x, y, width: w, height: ht, rx: 10, ry: 10, ...baseStyle })
    } else if (n.shape === 'database') {
      const ry = 6
      shapeEl = h('g', null,
        h('path', { d: `M ${x} ${y + ry} A ${w / 2} ${ry} 0 0 1 ${x + w} ${y + ry} L ${x + w} ${y + ht - ry} A ${w / 2} ${ry} 0 0 1 ${x} ${y + ht - ry} Z`, ...baseStyle }),
        h('ellipse', { cx, cy: y + ry, rx: w / 2, ry, fill: 'var(--ag-surface-3)', stroke: 'var(--ag-border)', strokeWidth: 1.25 }))
    } else {
      shapeEl = h('rect', { x, y, width: w, height: ht, rx: 5, ry: 5, ...baseStyle })
    }
    return h('g', { key: `${key}-n-${n.id}` },
      shapeEl,
      h('text', {
        x: cx,
        y: cy + 4,
        textAnchor: 'middle',
        fill: 'var(--ag-ink)',
        fontSize: 12,
        fontFamily: 'var(--ag-font)',
      }, n.label))
  }

  return h('svg', {
    key,
    className: 'agMermaidSvg',
    viewBox: `0 0 ${diagram.width} ${diagram.height}`,
    width: diagram.width,
    height: diagram.height,
    role: 'img',
    'aria-label': 'Mermaid diagram',
  },
  h('defs', null,
    h('marker', {
      id: markerId,
      viewBox: '0 0 10 10',
      refX: 8.5,
      refY: 5,
      markerWidth: 6.5,
      markerHeight: 6.5,
      orient: 'auto-start-reverse',
    }, h('path', { d: 'M 0 1 L 10 5 L 0 9 z', fill: 'var(--ag-muted)' }))),
  ...diagram.subgraphs.map((g, i) =>
    h('g', { key: `${key}-sg-${i}` },
      h('rect', {
        x: g.x, y: g.y, width: g.width, height: g.height, rx: 8,
        fill: 'var(--ag-surface-2)', fillOpacity: 0.45, stroke: 'var(--ag-border)', strokeDasharray: '4 3', strokeWidth: 1,
      }),
      h('text', { x: g.x + 10, y: g.y + 15, fontSize: 10.5, fontWeight: 600, fill: 'var(--ag-muted)' }, g.title))),
  ...diagram.edges.map((e, i) =>
    h('g', { key: `${key}-e-${i}` },
      h('path', {
        d: e.path,
        fill: 'none',
        stroke: 'var(--ag-muted)',
        strokeWidth: e.style === 'thick' ? 2.4 : 1.35,
        strokeDasharray: e.style === 'dotted' ? '4 3' : undefined,
        markerEnd: e.arrow ? `url(#${markerId})` : undefined,
      }),
      e.label && e.labelX !== undefined && e.labelY !== undefined ? (() => {
        const lw = Math.max(24, measureTextWidth(e.label, 10.5) + 10)
        return h('g', null,
          h('rect', { x: e.labelX - lw / 2, y: e.labelY - 8.5, width: lw, height: 17, rx: 4, fill: 'var(--ag-surface-1)', stroke: 'var(--ag-border-soft)', strokeWidth: 0.8 }),
          h('text', { x: e.labelX, y: e.labelY + 3.5, textAnchor: 'middle', fontSize: 10.5, fill: 'var(--ag-muted)' }, e.label))
      })() : null)),
  ...diagram.nodes.map(renderShape))
}

function renderSequenceSvg(React: ClientReact, diagram: SequenceLayout, key: string): unknown {
  const h = React.createElement
  const markerId = `ag-seq-${key.replace(/[^A-Za-z0-9_-]/g, '')}`
  return h('svg', {
    key,
    className: 'agMermaidSvg',
    viewBox: `0 0 ${diagram.width} ${diagram.height}`,
    width: diagram.width,
    height: diagram.height,
    role: 'img',
    'aria-label': 'Mermaid sequence diagram',
  },
  h('defs', null,
    h('marker', {
      id: markerId,
      viewBox: '0 0 10 10',
      refX: 8.5,
      refY: 5,
      markerWidth: 6.5,
      markerHeight: 6.5,
      orient: 'auto',
    }, h('path', { d: 'M 0 1 L 10 5 L 0 9 z', fill: 'var(--ag-muted)' }))),
  ...diagram.blocks.map((b, i) =>
    h('g', { key: `${key}-b-${i}` },
      h('rect', {
        x: b.x, y: b.y, width: b.width, height: b.height, rx: 4,
        fill: 'none', stroke: 'var(--ag-border)', strokeWidth: 1,
      }),
      h('rect', {
        x: b.x, y: b.y, width: Math.max(40, measureTextWidth(b.kind, 10) + 14), height: 16, rx: 3,
        fill: 'var(--ag-surface-3)', stroke: 'var(--ag-border)', strokeWidth: 0.8,
      }),
      h('text', { x: b.x + 7, y: b.y + 11.5, fontSize: 10, fontWeight: 600, fill: 'var(--ag-ink)' }, b.kind),
      b.label ? h('text', { x: b.x + Math.max(46, measureTextWidth(b.kind, 10) + 22), y: b.y + 11.5, fontSize: 10, fill: 'var(--ag-muted)' }, b.label) : null,
      ...b.dividers.map((d, di) =>
        h('g', { key: `${key}-b-${i}-d-${di}` },
          h('line', { x1: b.x, y1: d.y, x2: b.x + b.width, y2: d.y, stroke: 'var(--ag-border)', strokeDasharray: '4 3', strokeWidth: 1 }),
          d.label ? h('text', { x: b.x + 8, y: d.y + 12, fontSize: 10, fill: 'var(--ag-muted)' }, d.label) : null)))),
  ...diagram.participants.map((p, i) =>
    h('g', { key: `${key}-p-${i}` },
      h('line', { x1: p.x, y1: diagram.lifelineTop, x2: p.x, y2: diagram.lifelineBottom, stroke: 'var(--ag-border)', strokeDasharray: '3 3', strokeWidth: 1 }),
      h('rect', { x: p.x - p.width / 2, y: 14, width: p.width, height: 32, rx: p.actor ? 16 : 6, fill: 'var(--ag-surface-2)', stroke: 'var(--ag-border)', strokeWidth: 1.2 }),
      h('text', { x: p.x, y: 34, textAnchor: 'middle', fontSize: 12, fontWeight: 500, fill: 'var(--ag-ink)' }, p.label),
      h('rect', { x: p.x - p.width / 2, y: diagram.lifelineBottom, width: p.width, height: 30, rx: p.actor ? 15 : 6, fill: 'var(--ag-surface-2)', stroke: 'var(--ag-border)', strokeWidth: 1.2 }),
      h('text', { x: p.x, y: diagram.lifelineBottom + 19, textAnchor: 'middle', fontSize: 12, fontWeight: 500, fill: 'var(--ag-ink)' }, p.label))),
  ...diagram.messages.map((m, i) => {
    const x1 = diagram.participants[m.fromIdx]!.x
    const x2 = diagram.participants[m.toIdx]!.x
    if (m.self) {
      return h('g', { key: `${key}-m-${i}` },
        h('path', {
          d: `M ${x1} ${m.y} L ${x1 + 36} ${m.y} L ${x1 + 36} ${m.y + 20} L ${x1 + 2} ${m.y + 20}`,
          fill: 'none', stroke: 'var(--ag-muted)', strokeWidth: 1.3, strokeDasharray: m.dashed ? '4 3' : undefined,
          markerEnd: m.cross ? undefined : `url(#${markerId})`,
        }),
        m.label ? h('text', { x: x1 + 42, y: m.y + 13, fontSize: 11, fill: 'var(--ag-ink)' }, m.label) : null)
    }
    return h('g', { key: `${key}-m-${i}` },
      h('line', {
        x1, y1: m.y, x2, y2: m.y,
        stroke: 'var(--ag-muted)', strokeWidth: 1.3, strokeDasharray: m.dashed ? '4 3' : undefined,
        markerEnd: m.cross ? undefined : `url(#${markerId})`,
      }),
      m.cross ? h('text', { x: x2 + (x2 > x1 ? -4 : 4), y: m.y + 4, textAnchor: 'middle', fontSize: 12, fontWeight: 700, fill: 'var(--ag-danger)' }, '×') : null,
      m.label ? h('text', { x: (x1 + x2) / 2, y: m.y - 6, textAnchor: 'middle', fontSize: 11, fill: 'var(--ag-ink)' }, m.label) : null)
  }),
  ...diagram.notes.map((n, i) =>
    h('g', { key: `${key}-nt-${i}` },
      h('rect', { x: n.x, y: n.y, width: n.width, height: n.height, rx: 4, fill: 'color-mix(in srgb, var(--ag-warn) 14%, var(--ag-surface-1))', stroke: 'color-mix(in srgb, var(--ag-warn) 42%, transparent)', strokeWidth: 1 }),
      h('text', { x: n.x + n.width / 2, y: n.y + 16, textAnchor: 'middle', fontSize: 10.5, fill: 'var(--ag-ink)' }, n.text))))
}

function renderPieSvg(React: ClientReact, diagram: PieLayout, key: string): unknown {
  const h = React.createElement
  const legendTop = diagram.title ? 40 : 18
  return h('svg', {
    key,
    className: 'agMermaidSvg',
    viewBox: `0 0 ${diagram.width} ${diagram.height}`,
    width: diagram.width,
    height: diagram.height,
    role: 'img',
    'aria-label': diagram.title ?? 'Mermaid pie chart',
  },
  diagram.title ? h('text', { x: diagram.width / 2, y: 20, textAnchor: 'middle', fontSize: 13, fontWeight: 600, fill: 'var(--ag-ink)' }, diagram.title) : null,
  ...diagram.slices.map((s, i) =>
    h('path', { key: `${key}-s-${i}`, d: s.path, fill: s.color, stroke: 'var(--ag-surface-1)', strokeWidth: 1.5 })),
  ...diagram.slices.map((s, i) => {
    const ly = legendTop + i * 22 + 12
    const pctText = `${Math.round(s.pct * 100)}%`
    return h('g', { key: `${key}-lg-${i}` },
      h('rect', { x: 184, y: ly - 9, width: 10, height: 10, rx: 2, fill: s.color }),
      h('text', { x: 200, y: ly, fontSize: 11.5, fill: 'var(--ag-ink)' },
        `${s.label} (${diagram.showData ? `${s.value} · ` : ''}${pctText})`))
  }))
}

/** Render a parsed Mermaid layout as pure-React SVG (no innerHTML / foreignObject). */
export function renderMermaidSvg(React: ClientReact, diagram: MermaidDiagramLayout, key: string): unknown {
  if (diagram.kind === 'pie') return renderPieSvg(React, diagram, key)
  if (diagram.kind === 'sequence') return renderSequenceSvg(React, diagram, key)
  return renderFlowchartSvg(React, diagram, key)
}
