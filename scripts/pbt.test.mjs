import test from 'node:test'
import assert from 'node:assert/strict'
import { Prng, arb, assertModel, assertProperty, interleave } from './pbt.mjs'

void test('Prng produces identical sequences for the same seed', () => {
  const a = new Prng(123456789)
  const b = new Prng(123456789)
  for (let i = 0; i < 100; i += 1) {
    assert.equal(a.nextUint32(), b.nextUint32())
  }
})

void test('assertProperty passes valid properties and shrinks counterexamples minimally', async () => {
  await assertProperty({
    id: 'PBT-SELF-01',
    arbitrary: arb.tuple(arb.integer(0, 100), arb.integer(0, 100)),
    runs: 80,
    predicate: ([a, b]) => a + b === b + a,
  })

  await assert.rejects(
    () => assertProperty({
      id: 'PBT-SELF-SHRINK',
      arbitrary: arb.array(arb.integer(0, 50), { minLength: 0, maxLength: 20 }),
      seed: 42,
      runs: 100,
      predicate: arr => {
        if (arr.some(x => x >= 10)) throw new Error('found >= 10')
      },
    }),
    error => {
      assert.match(error.message, /\[PBT-SELF-SHRINK\] falsified/)
      assert.match(error.message, /counterexample: \[10\]/)
      return true
    },
  )
})

void test('assertModel shrinks stateful failing command sequences to minimal repro', async () => {
  const cmdArb = arb.oneOf(
    arb.constant({ name: 'inc', run: (m, s) => { m.n += 1; s.n += 1 } }),
    arb.constant({ name: 'noop', run: () => {} }),
    arb.constant({
      name: 'badAtTwo',
      run: (m, s) => {
        if (m.n >= 2) assert.equal(s.n, -1, 'intentional bug at n>=2')
      },
    }),
  )
  await assert.rejects(
    () => assertModel({
      id: 'PBT-SELF-MODEL',
      commandsArb: arb.array(cmdArb, { minLength: 1, maxLength: 15 }),
      createModel: () => ({ n: 0 }),
      createSut: () => ({ n: 0 }),
      seed: 7,
      runs: 100,
    }),
    error => {
      assert.match(error.message, /sequence=\[inc -> inc -> badAtTwo\]/)
      return true
    },
  )
})

void test('interleave executes all tasks deterministically', async () => {
  const rng = new Prng(99)
  const res = await interleave([async () => 'a', async () => 'b', async () => 'c'], rng)
  assert.deepEqual(res, ['a', 'b', 'c'])
})
