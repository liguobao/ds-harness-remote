interface RenderedNode {
  type?: unknown
  props?: Record<string, unknown>
}

export function expandNode(node: unknown): unknown {
  if (node === null || node === undefined || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(expandNode)
  const el = node as RenderedNode
  if (typeof el.type === 'function') {
    const rendered = (el.type as (props: Record<string, unknown>) => unknown)(el.props ?? {})
    return expandNode(rendered)
  }
  if (el.props && 'children' in el.props) {
    return {
      ...el,
      props: {
        ...el.props,
        children: expandNode(el.props.children),
      },
    }
  }
  return el
}

export function flattenStyle(style: unknown): Record<string, unknown> {
  if (typeof style === 'function') return flattenStyle((style as (state: { pressed: boolean }) => unknown)({ pressed: false }))
  if (Array.isArray(style)) {
    return style.reduce<Record<string, unknown>>((acc, item) => ({ ...acc, ...flattenStyle(item) }), {})
  }
  if (style !== null && typeof style === 'object') {
    return style as Record<string, unknown>
  }
  return {}
}

export function findNodes(node: unknown, targetType: unknown, out: RenderedNode[] = []): RenderedNode[] {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) findNodes(child, targetType, out)
    return out
  }
  const el = node as RenderedNode
  if (el.type === targetType) out.push(el)
  if (el.props && 'children' in el.props) {
    findNodes(el.props.children, targetType, out)
  }
  return out
}
