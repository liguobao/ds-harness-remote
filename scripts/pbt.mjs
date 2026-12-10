// Zero-dependency deterministic Property-Based Testing engine with
// Rose-Tree integrated shrinking, stateful model-based testing, and async
// race interleaving. Designed to align with scripts/test-scenarios.mjs.

/** Deterministic 32-bit PRNG (SplitMix32 seeding Xoshiro128**). */
export class Prng {
  constructor(seed) {
    let s = (seed >>> 0) || 0x9e3779b9
    const next32 = () => {
      s = (s + 0x9e3779b9) >>> 0
      let z = s
      z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0
      z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0
      return (z ^ (z >>> 16)) >>> 0
    }
    this.s0 = next32()
    this.s1 = next32()
    this.s2 = next32()
    this.s3 = next32()
    if ((this.s0 | this.s1 | this.s2 | this.s3) === 0) this.s0 = 1
  }

  nextUint32() {
    const rotl = (x, k) => ((x << k) | (x >>> (32 - k))) >>> 0
    const result = Math.imul(rotl(Math.imul(this.s1, 5) >>> 0, 7), 9) >>> 0
    const t = (this.s1 << 9) >>> 0
    this.s2 ^= this.s0
    this.s3 ^= this.s1
    this.s1 ^= this.s2
    this.s0 ^= this.s3
    this.s2 ^= t
    this.s3 = rotl(this.s3, 11)
    return result
  }

  nextFloat() {
    return this.nextUint32() / 4294967296
  }

  nextInt(min, max) {
    if (max <= min) return min
    const span = max - min + 1
    return min + (this.nextUint32() % span)
  }

  nextBool(p = 0.5) {
    return this.nextFloat() < p
  }

  fork() {
    return new Prng(this.nextUint32() ^ (this.nextUint32() << 1))
  }
}

export function hashSeed(label) {
  let h = 2166136261 >>> 0
  for (let i = 0; i < label.length; i += 1) {
    h ^= label.charCodeAt(i)
    h = Math.imul(h, 16777619) >>> 0
  }
  return h || 1
}

function makeTree(value, children = () => []) {
  return { value, children }
}

function mapTree(tree, fn) {
  return makeTree(fn(tree.value), function* () {
    for (const child of tree.children()) yield mapTree(child, fn)
  })
}

function flatMapTree(tree, fn) {
  const inner = fn(tree.value)
  return makeTree(inner.value, function* () {
    for (const child of tree.children()) yield flatMapTree(child, fn)
    for (const innerChild of inner.children()) yield innerChild
  })
}

function filterTree(tree, pred) {
  return makeTree(tree.value, function* () {
    for (const child of tree.children()) {
      if (pred(child.value)) yield filterTree(child, pred)
    }
  })
}

function* shrinkIntTowards(value, target) {
  if (value === target) return
  yield target
  let diff = value - target
  while (Math.abs(diff) > 1) {
    diff = diff > 0 ? Math.floor(diff / 2) : Math.ceil(diff / 2)
    const candidate = value - diff
    if (candidate !== value && candidate !== target) yield candidate
  }
}

function intTree(value, min, max) {
  const target = min <= 0 && max >= 0 ? 0 : min
  return makeTree(value, function* () {
    for (const next of shrinkIntTowards(value, target)) {
      if (next >= min && next <= max) yield intTree(next, min, max)
    }
  })
}

export class Arbitrary {
  constructor(generateFn) {
    this._gen = generateFn
  }

  generate(rng) {
    return this._gen(rng)
  }

  map(fn) {
    return new Arbitrary(rng => mapTree(this._gen(rng), fn))
  }

  chain(fn) {
    return new Arbitrary(rng => {
      const subRng = rng.fork()
      return flatMapTree(this._gen(rng), v => fn(v).generate(subRng.fork()))
    })
  }

  filter(pred, maxAttempts = 64) {
    return new Arbitrary(rng => {
      for (let i = 0; i < maxAttempts; i += 1) {
        const tree = this._gen(rng)
        if (pred(tree.value)) return filterTree(tree, pred)
      }
      throw new Error('Arbitrary.filter exhausted maxAttempts without matching predicate')
    })
  }
}

export const arb = {
  constant(value) {
    return new Arbitrary(() => makeTree(value))
  },

  boolean(p = 0.5) {
    return new Arbitrary(rng => {
      const v = rng.nextBool(p)
      return makeTree(v, v ? () => [makeTree(false)] : () => [])
    })
  },

  integer(min = -1000, max = 1000) {
    return new Arbitrary(rng => {
      // Bias slightly toward boundary values for high bug discovery density.
      const roll = rng.nextUint32() % 16
      let v
      if (roll === 0) v = min
      else if (roll === 1) v = max
      else if (roll === 2 && min <= 0 && max >= 0) v = 0
      else v = rng.nextInt(min, max)
      return intTree(v, min, max)
    })
  },

  oneOf(...arbs) {
    return new Arbitrary(rng => {
      const idx = rng.nextInt(0, arbs.length - 1)
      return arbs[idx].generate(rng)
    })
  },

  constantFrom(...values) {
    return new Arbitrary(rng => {
      const idx = rng.nextInt(0, values.length - 1)
      const val = values[idx]
      return makeTree(val, function* () {
        if (idx > 0) yield makeTree(values[0])
      })
    })
  },

  tuple(...arbs) {
    return new Arbitrary(rng => {
      const trees = arbs.map(a => a.generate(rng))
      const build = current => makeTree(
        current.map(t => t.value),
        function* () {
          for (let i = 0; i < current.length; i += 1) {
            for (const child of current[i].children()) {
              const next = current.slice()
              next[i] = child
              yield build(next)
            }
          }
        },
      )
      return build(trees)
    })
  },

  record(shape) {
    const keys = Object.keys(shape)
    const tupleArb = arb.tuple(...keys.map(k => shape[k]))
    return tupleArb.map(values => {
      const out = {}
      for (let i = 0; i < keys.length; i += 1) out[keys[i]] = values[i]
      return out
    })
  },

  array(itemArb, { minLength = 0, maxLength = 20 } = {}) {
    return new Arbitrary(rng => {
      const len = rng.nextInt(minLength, maxLength)
      const trees = Array.from({ length: len }, () => itemArb.generate(rng))
      const build = current => makeTree(
        current.map(t => t.value),
        function* () {
          if (current.length > minLength) {
            if (minLength === 0 && current.length > 0) yield build([])
            if (current.length - minLength >= 2) {
              const mid = Math.max(minLength, Math.floor(current.length / 2))
              yield build(current.slice(0, mid))
              yield build(current.slice(current.length - mid))
            }
            for (let i = 0; i < current.length; i += 1) {
              yield build(current.slice(0, i).concat(current.slice(i + 1)))
            }
          }
          for (let i = 0; i < current.length; i += 1) {
            for (const child of current[i].children()) {
              const next = current.slice()
              next[i] = child
              yield build(next)
            }
          }
        },
      )
      return build(trees)
    })
  },

  uint8Array({ minLength = 0, maxLength = 256 } = {}) {
    return new Arbitrary(rng => {
      const roll = rng.nextUint32() % 12
      let len
      if (roll === 0) len = minLength
      else if (roll === 1) len = maxLength
      else len = rng.nextInt(minLength, maxLength)
      const bytes = new Uint8Array(len)
      for (let i = 0; i < len; i += 1) bytes[i] = rng.nextUint32() & 0xff
      const build = arr => makeTree(arr, function* () {
        if (arr.length > minLength) {
          if (minLength === 0) yield build(new Uint8Array(0))
          const half = Math.max(minLength, Math.floor(arr.length / 2))
          if (half < arr.length) {
            yield build(arr.slice(0, half))
            yield build(arr.slice(arr.length - half))
          }
          if (arr.length - 1 >= minLength) yield build(arr.slice(0, arr.length - 1))
        }
      })
      return build(bytes)
    })
  },

  string({
    minLength = 0,
    maxLength = 32,
    alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-./ \\"\n\t',
  } = {}) {
    return new Arbitrary(rng => {
      const len = rng.nextInt(minLength, maxLength)
      let out = ''
      for (let i = 0; i < len; i += 1) {
        out += alphabet[rng.nextUint32() % alphabet.length]
      }
      const build = s => makeTree(s, function* () {
        if (s.length > minLength) {
          if (minLength === 0) yield build('')
          const half = Math.max(minLength, Math.floor(s.length / 2))
          if (half < s.length) {
            yield build(s.slice(0, half))
            yield build(s.slice(s.length - half))
          }
          if (s.length - 1 >= minLength) yield build(s.slice(0, s.length - 1))
        }
      })
      return build(out)
    })
  },

  asciiIdentifier({ minLength = 1, maxLength = 16 } = {}) {
    return arb.string({
      minLength,
      maxLength,
      alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789_-',
    })
  },
}

function safeFormat(value) {
  try {
    return JSON.stringify(value, (_k, v) => {
      if (v instanceof Uint8Array) {
        const preview = Array.from(v.slice(0, 16), b => b.toString(16).padStart(2, '0')).join('')
        return `Uint8Array(${v.length})[${preview}${v.length > 16 ? '...' : ''}]`
      }
      if (typeof v === 'bigint') return `${v}n`
      return v
    })
  } catch {
    return String(value)
  }
}

function resolveSeed(id, explicitSeed) {
  if (explicitSeed !== undefined) return explicitSeed >>> 0
  const envSeed = process.env.PBT_SEED
  if (envSeed === 'random') return (Date.now() ^ Math.floor(Math.random() * 0xffffffff)) >>> 0
  if (envSeed !== undefined && /^\d+$/.test(envSeed)) return Number(envSeed) >>> 0
  return hashSeed(id)
}

function resolveRuns(explicitRuns) {
  const envRuns = process.env.PBT_RUNS
  if (envRuns !== undefined && /^\d+$/.test(envRuns)) return Math.max(1, Number(envRuns))
  return explicitRuns ?? 60
}

function resolveShrinkMax(explicitMax) {
  const envMax = process.env.PBT_SHRINK_MAX
  if (envMax !== undefined && /^\d+$/.test(envMax)) return Math.max(0, Number(envMax))
  return explicitMax ?? 150
}

const registeredProperties = new Set()

export function getRegisteredPropertyIds() {
  return [...registeredProperties].sort()
}

export async function assertProperty(config) {
  const { id, arbitrary, predicate, runs, seed, maxShrinks } = config
  if (typeof id === 'string' && id.length > 0) registeredProperties.add(id)
  const resolvedSeed = resolveSeed(id ?? 'pbt', seed)
  const resolvedRuns = resolveRuns(runs)
  const shrinkLimit = resolveShrinkMax(maxShrinks)
  const rng = new Prng(resolvedSeed)

  for (let run = 1; run <= resolvedRuns; run += 1) {
    const tree = arbitrary.generate(rng)
    let firstError
    try {
      const res = await predicate(tree.value)
      if (res === false) firstError = new Error('Property predicate returned false')
    } catch (error) {
      firstError = error instanceof Error ? error : new Error(String(error))
    }
    if (firstError === undefined) continue

    // Greedy BFS/DFS shrinking over the Rose Tree.
    let bestTree = tree
    let bestError = firstError
    let shrinkSteps = 0
    let improved = true
    while (improved && shrinkSteps < shrinkLimit) {
      improved = false
      for (const candidate of bestTree.children()) {
        if (shrinkSteps >= shrinkLimit) break
        shrinkSteps += 1
        let candError
        try {
          const res = await predicate(candidate.value)
          if (res === false) candError = new Error('Property predicate returned false')
        } catch (error) {
          candError = error instanceof Error ? error : new Error(String(error))
        }
        if (candError !== undefined) {
          bestTree = candidate
          bestError = candError
          improved = true
          break
        }
      }
    }

    bestError.message = `[${id ?? 'PBT'}] falsified after ${run}/${resolvedRuns} runs `
      + `(shrunk ${shrinkSteps} steps, seed=${resolvedSeed})\n`
      + `counterexample: ${safeFormat(bestTree.value)}\n`
      + `repro: PBT_SEED=${resolvedSeed}\n`
      + `cause: ${bestError.message}`
    throw bestError
  }
}

/**
 * Stateful model-based property testing with automatic command sequence shrinking.
 * Each command: { name: string, check?: (model) => boolean, run: (model, sut) => void | Promise<void> }
 */
export async function assertModel(config) {
  const { id, commandsArb, createModel, createSut, teardown, runs, seed, maxShrinks } = config
  await assertProperty({
    id,
    arbitrary: commandsArb,
    runs,
    seed,
    maxShrinks,
    predicate: async commands => {
      const model = createModel()
      const sut = await createSut()
      const executed = []
      try {
        for (const cmd of commands) {
          if (cmd.check && !cmd.check(model)) continue
          executed.push(cmd.name ?? 'cmd')
          await cmd.run(model, sut)
        }
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error))
        err.message = `sequence=[${executed.join(' -> ')}]\n${err.message}`
        throw err
      } finally {
        if (teardown) await teardown(sut, model)
      }
    },
  })
}

/** Deterministic async interleaving helper for race-condition PBT. */
export async function interleave(tasks, rng) {
  const order = tasks.map((_, idx) => idx)
  for (let i = order.length - 1; i > 0; i -= 1) {
    const j = rng.nextInt(0, i)
    const tmp = order[i]
    order[i] = order[j]
    order[j] = tmp
  }
  const results = new Array(tasks.length)
  await Promise.all(order.map(async idx => {
    const yieldTicks = rng.nextInt(0, 3)
    for (let t = 0; t < yieldTicks; t += 1) await Promise.resolve()
    results[idx] = await tasks[idx]()
  }))
  return results
}
