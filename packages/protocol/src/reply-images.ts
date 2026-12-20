type Block = Record<string, unknown>
function record(value: unknown): value is Block {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** ACP messages have a single block, tools may wrap each block in ToolCallContent. */
export function acpContentBlocks(content: unknown): Block[] {
  const values = record(content) && Array.isArray(content.content) ? content.content : content
  return (Array.isArray(values) ? values : [values]).flatMap(value => {
    if (!record(value)) return []
    return [value.type === 'content' && record(value.content) ? value.content : value]
  })
}

/** Some adapters mirror tool content into rawOutput. Do not duplicate those images. */
export function acpReplyImages(update: Block): Block[] {
  for (const value of [update.content, update.rawOutput, update.output]) {
    const images = acpContentBlocks(value).filter(block => block.type === 'image')
    if (images.length) return images
  }
  return []
}

export function codexToolImageSources(item: Block): Block[][] {
  const sources = [
    record(item.result) ? item.result.content : undefined,
    record(item.output) ? item.output.content : undefined,
    item.contentItems, item.output, item.content,
  ].filter(Array.isArray)
  if (item.type === 'imageGeneration' || item.type === 'imageView') {
    for (const value of [item.result, item]) {
      if (typeof value === 'string') sources.push([value.startsWith('data:')
        ? { type: 'image', url: value } : { type: 'image', data: value }])
      else if (record(value)) sources.push([{ ...value, type: 'image' }])
    }
  }
  return sources
}

/** Plain Host paths only. Never let remote results select a device-local URI. */
export function codexImagePath(item: Block): string | undefined {
  const path = item.type === 'imageGeneration' ? item.savedPath : item.type === 'imageView' ? item.path : undefined
  if (typeof path !== 'string' || !path.trim() || path.length > 4096 || path !== path.trim()
    || /[\u0000-\u001f]|^[\\/]{2}/u.test(path)
    || (/^[a-z][a-z\d+.-]*:/iu.test(path) && !/^[A-Za-z]:[\\/]/u.test(path))) return undefined
  return path
}
