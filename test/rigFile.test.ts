import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { gunzipSync } from 'node:zlib'
import { readRig } from '../src/rig/rig.ts'
import { cellCountOf, readRigFile, writeRigFile, type RigCells, type RigFile } from '../src/rig/rigFile.ts'
import { defaultLevel, readBodies } from '../src/volume/bodies.ts'
import { isBodyVoxel, readVolume, type Triple } from '../src/volume/format.ts'

// The rig file (src/rig/rigFile.ts): written and read back, and refused where its parts disagree

const rig = readRig(JSON.parse(readFileSync(new URL('../data/male/rig.json', import.meta.url), 'utf8')))
const size: Triple = [5, 4, 3]

function sample(): RigFile {
  const count = cellCountOf(size)
  const block = (seed: number) => Uint8Array.from({ length: count }, (_, n) => (n * seed + 7) % 256)
  const cells: RigCells = {
    chain: block(3),
    otherChain: block(5),
    wall: block(7),
    jointA: block(11),
    jointB: block(13),
    weight: block(17),
    otherJointA: block(19),
    otherJointB: block(23),
    otherWeight: block(29),
  }
  return { size, spacing: [3.96, 3.96, 4], origin: [53.295, 33.495, -2.5], rig, cells }
}

void test('a rig file reads back as written', () => {
  const file = sample()
  const read = readRigFile(writeRigFile(file))
  assert.deepEqual(read.size, file.size)
  assert.deepEqual(
    read.spacing.map((value) => Math.fround(value)),
    file.spacing.map((value) => Math.fround(value)),
  )
  assert.deepEqual(read.rig, file.rig)
  const names: (keyof RigCells)[] = ['chain', 'otherChain', 'wall', 'jointA', 'jointB', 'weight', 'otherJointA', 'otherJointB', 'otherWeight']
  for (const name of names) assert.deepEqual(read.cells[name], file.cells[name], name)
})

void test("a rig file is refused where it isn't one, or its length or its rig disagrees with its header", () => {
  const bytes = writeRigFile(sample())
  assert.throws(() => readRigFile(bytes.subarray(0, 40)), /shorter than its 64-byte header/)
  const wrongMagic = bytes.slice()
  wrongMagic[3] = 0x32
  assert.throws(() => readRigFile(wrongMagic), /rather than VHR1/)
  assert.throws(() => readRigFile(bytes.subarray(0, bytes.length - 1)), /but its header/)
  const wrongBody = bytes.slice()
  wrongBody[48] = 'f'.charCodeAt(0)
  assert.throws(() => readRigFile(wrongBody), /header names the fale, its rig the male/)
  const wrongVersion = bytes.slice()
  wrongVersion[4] = 9
  assert.throws(() => readRigFile(wrongVersion), /version 9 isn't supported/)
})

// Each body's committed rig file, as the page fetches it: read strictly, whole, on its body's default level's grid,
// holding the body's rig as data/<body>/rig.json writes it, and the size bodies.json records for it
const volumeFolder = new URL('../public/volume/', import.meta.url)
const bodies = readBodies(JSON.parse(readFileSync(new URL('bodies.json', volumeFolder), 'utf8')))

for (const body of ['male', 'female']) {
  void test(`the ${body}'s committed rig file reads back strictly, on the grid of the level it was built on`, () => {
    const entry = bodies.bodies.find((candidate) => candidate.id === body)
    assert.ok(entry?.rig, `bodies.json records no rig for the ${body}`)
    const gzipped = readFileSync(new URL(entry.rig.file.replace(/^volume\//, ''), volumeFolder))
    assert.equal(gzipped.length, entry.rig.bytes)
    const file = readRigFile(new Uint8Array(gunzipSync(gzipped)))
    assert.deepEqual(file.rig, readRig(JSON.parse(readFileSync(new URL(`../data/${body}/rig.json`, import.meta.url), 'utf8'))))
    const level = readVolume(new Uint8Array(gunzipSync(readFileSync(new URL(defaultLevel(entry).file.replace(/^volume\//, ''), volumeFolder)))))
    assert.deepEqual(file.size, level.size)
    assert.deepEqual(file.spacing.map(Math.fround), level.spacing.map(Math.fround))
    assert.deepEqual(file.origin.map(Math.fround), level.origin.map(Math.fround))
    for (const plane of Object.values(file.cells)) assert.equal(plane.length, cellCountOf(file.size))
  })

  void test(`each of the ${body}'s chains is one piece of face-connected cells of the body, so none is left behind by its limb`, () => {
    const entry = bodies.bodies.find((candidate) => candidate.id === body)
    assert.ok(entry?.rig)
    const file = readRigFile(new Uint8Array(gunzipSync(readFileSync(new URL(entry.rig.file.replace(/^volume\//, ''), volumeFolder)))))
    const level = readVolume(new Uint8Array(gunzipSync(readFileSync(new URL(defaultLevel(entry).file.replace(/^volume\//, ''), volumeFolder)))))
    const [nx, ny, nz] = file.size
    const { chain } = file.cells
    const seen = new Uint8Array(chain.length)
    const pieces = new Map<number, number>()
    const steps = [1, -1, nx, -nx, nx * ny, -nx * ny]
    for (let start = 0; start < chain.length; start++) {
      if (seen[start] || !isBodyVoxel(level.coverage[start])) continue
      pieces.set(chain[start], (pieces.get(chain[start]) ?? 0) + 1)
      const stack = [start]
      seen[start] = 1
      while (stack.length > 0) {
        const at = stack.pop() ?? 0
        const [i, j, k] = [at % nx, Math.floor(at / nx) % ny, Math.floor(at / (nx * ny))]
        steps.forEach((step, n) => {
          const along = [i, i, j, j, k, k][n] + (n % 2 === 0 ? 1 : -1)
          if (along < 0 || along >= [nx, nx, ny, ny, nz, nz][n]) return
          const next = at + step
          if (seen[next] || chain[next] !== chain[at] || !isBodyVoxel(level.coverage[next])) return
          seen[next] = 1
          stack.push(next)
        })
      }
    }
    for (const [chainOf, count] of pieces) assert.equal(count, 1, `chain ${chainOf} is ${count} pieces`)
    assert.equal(pieces.size, 5)
  })
}
