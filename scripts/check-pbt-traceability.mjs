// Automated gate verifying 100% traceability from every historical bug-fix
// commit in fixtures/pbt-traceability.json to an executable PBT family test.

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const manifestPath = join(root, 'fixtures', 'pbt-traceability.json')
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))

function walkPbtTests(dir, found = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git' || entry.name === 'generated') {
      continue
    }
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walkPbtTests(full, found)
    else if (entry.name.endsWith('.pbt.test.ts')) found.push(full)
  }
  return found
}

const pbtFiles = [
  ...walkPbtTests(join(root, 'packages')),
  ...walkPbtTests(join(root, 'apps')),
]

const implementedIds = new Map()
const idRe = /id:\s*['"](PBT-[A-Z0-9-]+)['"]/g
for (const file of pbtFiles) {
  const src = readFileSync(file, 'utf8')
  for (const match of src.matchAll(idRe)) {
    const id = match[1]
    if (!implementedIds.has(id)) implementedIds.set(id, [])
    implementedIds.get(id).push(file.slice(root.length).replaceAll('\\', '/'))
  }
}

const errors = []
const declaredFamilies = Object.keys(manifest.families ?? {}).sort()
if (declaredFamilies.length === 0) errors.push('No PBT families declared in fixtures/pbt-traceability.json')

for (const fid of declaredFamilies) {
  if (!implementedIds.has(fid)) {
    errors.push(`Missing executable property test for declared family: ${fid}`)
  }
}

let mappedCommits = 0
for (const entry of manifest.commits ?? []) {
  if (!Array.isArray(entry.propertyIds) || entry.propertyIds.length === 0) {
    errors.push(`Commit ${entry.commit} has no mapped propertyIds`)
    continue
  }
  for (const pid of entry.propertyIds) {
    if (!Object.hasOwn(manifest.families, pid)) {
      errors.push(`Commit ${entry.commit} references undeclared family ${pid}`)
    }
    if (!implementedIds.has(pid)) {
      errors.push(`Commit ${entry.commit} maps to unimplemented family ${pid}`)
    }
  }
  mappedCommits += 1
}

if (mappedCommits !== manifest.totalBugFixCommitsMapped) {
  errors.push(`Count mismatch: mappedCommits=${mappedCommits} vs totalBugFixCommitsMapped=${manifest.totalBugFixCommitsMapped}`)
}

if (errors.length > 0) {
  console.error(`PBT traceability gate FAILED (${errors.length} issue(s)):`)
  for (const e of errors.slice(0, 30)) console.error(`  - ${e}`)
  process.exit(1)
}

console.log(
  `PBT traceability verified: ${mappedCommits}/${mappedCommits} historical bug-fix commits -> `
  + `${declaredFamilies.length}/${declaredFamilies.length} executable PBT families across ${pbtFiles.length} test files.`,
)
