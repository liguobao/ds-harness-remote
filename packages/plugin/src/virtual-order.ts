/** DOM insertBefore semantics. Never interpret an unknown anchor as "append". */
export function moveBefore(ids: string[], id: string, before: unknown): string[] | undefined {
  if (!ids.includes(id) || (before !== undefined && (typeof before !== 'string' || !ids.includes(before)))) return undefined
  if (before === id) return ids
  const next = ids.filter(item => item !== id)
  next.splice(before === undefined ? next.length : next.indexOf(before), 0, id)
  return next.every((item, i) => item === ids[i]) ? ids : next
}
