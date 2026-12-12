export class Prng {
  constructor(seed: number)
  nextUint32(): number
  nextFloat(): number
  nextInt(min: number, max: number): number
  nextBool(p?: number): boolean
  fork(): Prng
}

export interface ShrinkTree<T> {
  value: T
  children: () => Iterable<ShrinkTree<T>>
}

export class Arbitrary<T> {
  constructor(generateFn: (rng: Prng) => ShrinkTree<T>)
  generate(rng: Prng): ShrinkTree<T>
  map<U>(fn: (value: T) => U): Arbitrary<U>
  chain<U>(fn: (value: T) => Arbitrary<U>): Arbitrary<U>
  filter(pred: (value: T) => boolean, maxAttempts?: number): Arbitrary<T>
}

export const arb: {
  constant<T>(value: T): Arbitrary<T>
  boolean(p?: number): Arbitrary<boolean>
  integer(min?: number, max?: number): Arbitrary<number>
  oneOf<T>(...arbs: Arbitrary<T>[]): Arbitrary<T>
  constantFrom<T>(...values: readonly T[]): Arbitrary<T>
  tuple<T extends readonly unknown[]>(...arbs: { [K in keyof T]: Arbitrary<T[K]> }): Arbitrary<T>
  record<T extends Record<string, unknown>>(shape: { [K in keyof T]: Arbitrary<T[K]> }): Arbitrary<T>
  array<T>(itemArb: Arbitrary<T>, options?: { minLength?: number; maxLength?: number }): Arbitrary<T[]>
  uint8Array(options?: { minLength?: number; maxLength?: number }): Arbitrary<Uint8Array>
  string(options?: { minLength?: number; maxLength?: number; alphabet?: string }): Arbitrary<string>
  asciiIdentifier(options?: { minLength?: number; maxLength?: number }): Arbitrary<string>
}

export interface PropertyConfig<T> {
  id: string
  arbitrary: Arbitrary<T>
  predicate: (value: T) => boolean | void | Promise<boolean | void>
  runs?: number
  seed?: number
  maxShrinks?: number
}

export interface ModelCommand<TModel, TSut> {
  name: string
  check?: (model: TModel) => boolean
  run: (model: TModel, sut: TSut) => void | Promise<void>
}

export interface ModelConfig<TModel, TSut> {
  id: string
  commandsArb: Arbitrary<readonly ModelCommand<TModel, TSut>[]>
  createModel: () => TModel
  createSut: () => TSut | Promise<TSut>
  teardown?: (sut: TSut, model: TModel) => void | Promise<void>
  runs?: number
  seed?: number
  maxShrinks?: number
}

export function hashSeed(label: string): number
export function getRegisteredPropertyIds(): string[]
export function assertProperty<T>(config: PropertyConfig<T>): Promise<void>
export function assertModel<TModel, TSut>(config: ModelConfig<TModel, TSut>): Promise<void>
export function interleave<T>(tasks: ReadonlyArray<() => Promise<T>>, rng: Prng): Promise<T[]>
