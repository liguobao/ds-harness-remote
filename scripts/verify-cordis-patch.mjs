import assert from 'node:assert/strict'
import { load } from 'js-yaml'

export function verifyCordisPatch(label, manifest, source) {
  assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml', `${label} package must declare the DSH bundle patch`)
  assert.ok(
    manifest.files?.some(file => file === 'cordis.patch.yml' || file === './cordis.patch.yml'),
    `${label} package must ship cordis.patch.yml`,
  )
  assert.doesNotMatch(source, /ds-harness-remote-tui/, `${label} patch must not insert the retired dsh-TUI Host entry`)
  assert.doesNotMatch(source, /!!js/, `${label} patch must stay static while dsh-TUI integration is deferred`)

  const patch = load(source)
  assert.ok(Array.isArray(patch) && patch.length === 1, `${label} patch must contain one operation`)
  const entries = patch[0]?.insert
  assert.ok(Array.isArray(entries) && entries.length === 1, `${label} patch must insert one Host`)
  const host = entries[0]
  assert.equal(host?.id, manifest.name, `${label} patch must use the canonical Cordis instance id`)
  assert.equal(host?.name, manifest.name, `${label} patch must load the installed package`)
  assert.ok(Array.isArray(host.inject) && host.inject.includes('webServer'), `${label} patch must inject webServer`)
}
