export function createManualStream(initialFrames: readonly unknown[] = []) {
  const queue: unknown[] = [...initialFrames]
  const waiters = new Set<(result: IteratorResult<unknown>) => void>()
  let ended = false
  let opened = false

  const finishWaiters = () => {
    for (const resolve of waiters) {
      resolve({ done: true, value: undefined })
    }
    waiters.clear()
  }

  return {
    isOpened: () => opened,
    push(frame: unknown) {
      if (ended) return
      const next = waiters.values().next()
      if (!next.done) {
        const resolve = next.value
        waiters.delete(resolve)
        resolve({ done: false, value: frame })
        return
      }
      queue.push(frame)
    },
    end() {
      if (ended) return
      ended = true
      finishWaiters()
    },
    open(signal?: AbortSignal): AsyncIterable<unknown> {
      opened = true
      return {
        [Symbol.asyncIterator](): AsyncIterator<unknown> {
          let iteratorClosed = false
          let activeResolve: ((result: IteratorResult<unknown>) => void) | undefined
          const closeIterator = () => {
            if (iteratorClosed) return
            iteratorClosed = true
            signal?.removeEventListener('abort', closeIterator)
            if (activeResolve !== undefined) {
              const resolve = activeResolve
              activeResolve = undefined
              waiters.delete(resolve)
              resolve({ done: true, value: undefined })
            }
          }
          if (signal?.aborted) {
            iteratorClosed = true
          } else {
            signal?.addEventListener('abort', closeIterator, { once: true })
          }
          return {
            next() {
              if (iteratorClosed || signal?.aborted) {
                closeIterator()
                return Promise.resolve({ done: true, value: undefined })
              }
              if (queue.length > 0) {
                return Promise.resolve({ done: false, value: queue.shift() })
              }
              if (ended) {
                closeIterator()
                return Promise.resolve({ done: true, value: undefined })
              }
              return new Promise<IteratorResult<unknown>>(resolve => {
                activeResolve = result => {
                  if (activeResolve === resolve) activeResolve = undefined
                  resolve(result)
                }
                waiters.add(activeResolve)
              })
            },
            return() {
              closeIterator()
              return Promise.resolve({ done: true, value: undefined })
            },
          }
        },
      }
    },
  }
}
