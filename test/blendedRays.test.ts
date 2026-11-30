import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { gunzipSync } from 'node:zlib'
import { Euler, Matrix3, Matrix4, Quaternion, Vector3 } from 'three'
import {
  bakeLattice,
  blendCells,
  blendedStretch,
  blendPose,
  carryNormal,
  createAnswer,
  createBlendedRay,
  createBlendFrames,
  createGathered,
  createLattice,
  gather,
  latticeCell,
  latticeCount,
  latticeSize,
  latticeSources,
  latticeTexels,
  packLattice,
  readStep,
  warmGathers,
  type BlendPose,
  type Lattice,
} from '../src/render/blendedRays.ts'
import { createJointFrames, settleFrames, type JointFrames } from '../src/render/posedRays.ts'
import { sceneToTexture, slab } from '../src/render/rays.ts'
import { skinPoint, unskinPoint } from '../src/rig/inverse.ts'
import { jointCellBoxes, jointSceneBoxes } from '../src/rig/owners.ts'
import { bindSkeleton, scanPose, skinningMatrices, sourceOfScene, type Placement, type Pose } from '../src/rig/pose.ts'
import { chainNames, jointNames, scenePoint, type JointName } from '../src/rig/rig.ts'
import { noChain, readRigFile } from '../src/rig/rigFile.ts'
import { chainsOnGrid, sideMeasure, skinningAtSource, type Skinning } from '../src/rig/sampling.ts'
import { readVolume, type Triple } from '../src/volume/format.ts'
import { bodyBounds } from '../src/volume/levels.ts'

// The blended read on the CPU (src/render/blendedRays.ts), the twin of the per-pixel styles' read of a posed body whose
// flesh bends with the bones, on the male's committed 4 mm level and rig file: its gather against the surface's
// skinning, its wall against the mesher's, and its reads made through camera rays, step by step, as the shader makes
// them, against the reference inverse (src/rig/inverse.ts) on test/inverse.test.ts's pose

const read = (path: string) => new Uint8Array(gunzipSync(readFileSync(new URL(path, import.meta.url))))
const volume = readVolume(read('../public/volume/male-4mm.bin'))
const file = readRigFile(read('../public/volume/male.rig.bin'))
const bounds = bodyBounds(volume)
const placement: Placement = { axes: volume.axes, origin: volume.origin, center: bounds.center }
const bound = bindSkeleton(file.rig, placement)
const boxes = jointSceneBoxes(file, jointCellBoxes(file), placement, bounds.half)
const cells = blendCells(file, placement)
const toTexture = sceneToTexture(volume, bounds.center)
// The body's voxels, by the coverage of the voxel a point lies in
const isBody = (point: Vector3) => {
  const uvw = point.clone().applyMatrix4(toTexture)
  const [i, j, k] = [uvw.x, uvw.y, uvw.z].map((value, axis) => Math.min(Math.max(Math.floor(value * volume.size[axis]), 0), volume.size[axis] - 1))
  return volume.coverage[i + volume.size[0] * (j + volume.size[1] * k)] >= 128
}
const sources = latticeSources(file, cells, bounds.half, isBody)
const [nx, ny] = file.size

// The coverage at a point of the scan, read between the voxels as the shader's filtered read does
function coverageAt(rest: Vector3) {
  const uvw = rest.clone().applyMatrix4(toTexture)
  const [vx, vy, vz] = volume.size
  const g = [uvw.x * vx - 0.5, uvw.y * vy - 0.5, uvw.z * vz - 0.5]
  const base = g.map(Math.floor)
  let sum = 0
  for (let corner = 0; corner < 8; corner++) {
    const at = [0, 1, 2].map((axis) => Math.min(Math.max(base[axis] + ((corner >> axis) & 1), 0), volume.size[axis] - 1))
    const near = [0, 1, 2].reduce((product, axis) => product * ((corner >> axis) & 1 ? g[axis] - base[axis] : 1 - (g[axis] - base[axis])), 1)
    sum += near * volume.coverage[at[0] + vx * (at[1] + vy * at[2])]
  }
  return sum / 255
}

const cellCentre = (n: number) =>
  scenePoint(placement, placement.center, [
    file.origin[0] + (n % nx) * file.spacing[0],
    file.origin[1] + (Math.floor(n / nx) % ny) * file.spacing[1],
    file.origin[2] + Math.floor(n / (nx * ny)) * file.spacing[2],
  ])

// A skinning's shares by joint, which its order of joints doesn't change
const byJoint = (skinning: { joints: ArrayLike<number>; weights: ArrayLike<number> }, count: number) => {
  const shares = new Map<number, number>()
  for (let n = 0; n < count; n++) shares.set(skinning.joints[n], skinning.weights[n])
  return shares
}

// The scan's pose with some joints turned further, as test/inverse.test.ts bends it
function bentPose(): Pose {
  const pose = scanPose(bound)
  const turn = (joint: JointName, x: number, y: number, z: number) => pose.rotations[joint].multiply(new Quaternion().setFromEuler(new Euler(x, y, z)))
  turn('rightForearm', -0.5, 0, 0)
  turn('leftArm', 0, 0, 0.6)
  turn('rightThigh', -0.5, 0, 0)
  turn('leftShin', 0.6, 0, 0)
  turn('spine1', 0.15, 0, 0)
  turn('neck', 0, 0.4, 0)
  return pose
}

interface Posing {
  matrices: Matrix4[]
  rigid: JointFrames
  frames: ReturnType<typeof createBlendFrames>
  lattice: Lattice
  blend: BlendPose
}

function posingOf(pose: Pose): Posing {
  const byName = skinningMatrices(bound, pose)
  const matrices = jointNames.map((name) => byName[name])
  const rigid = createJointFrames()
  settleFrames(rigid, matrices, boxes, bounds.half)
  const frames = createBlendFrames()
  const lattice = createLattice()
  const blend = blendPose(matrices)
  bakeLattice(lattice, frames, rigid, sources, blend, cells.cellStep)
  return { matrices, rigid, frames, lattice, blend }
}

// Three cameras the reads are made from in turn, outside any pose's reach: from the front, round to the body's left
// and above, and from behind and below
const cameras = [new Vector3(0, 200, 3000), new Vector3(1800, 900, 1800), new Vector3(-600, -1200, -2600)]
// The step the reads are made at, the 4 mm level's whole voxel, the fallback's step
const stepMm = Math.min(...file.spacing)

// A posed point read through the ray to it from a camera, step by step from where the ray's stretch begins, the steps
// set so that the last lands on the point, as the march's lattice of steps lands somewhere along every ray
function readThrough(posing: Posing, camera: Vector3, posed: Vector3) {
  const direction = posed.clone().sub(camera).normalize()
  const distance = posed.distanceTo(camera)
  const { tEnter, tExit } = slab(camera, direction, posing.frames.bounds.min, posing.frames.bounds.max)
  const stretch = blendedStretch(posing.rigid, posing.frames, posing.blend, camera, direction, Math.max(tEnter, 0), tExit)
  assert.ok(stretch.from <= distance && distance <= stretch.to, 'the point lies off the stretch its ray may find flesh on')
  const ray = createBlendedRay()
  const answer = createAnswer()
  let found = false
  for (let t = distance - Math.floor((distance - stretch.from) / stepMm) * stepMm; t <= distance + 1e-6; t += stepMm) {
    found = readStep(cells, posing.blend, posing.lattice, ray, camera.clone().addScaledVector(direction, t), coverageAt, answer)
  }
  return { found, answer, ray }
}

// Every hundredth cell of the body, at its centre, with its chain
function sampledCells() {
  const sampled: { cell: number; rest: Vector3; side: number }[] = []
  for (let n = 0; n < file.cells.chain.length; n += 100) {
    if (file.cells.chain[n] === noChain || volume.coverage[n] < 128) continue
    sampled.push({ cell: n, rest: cellCentre(n), side: file.cells.chain[n] })
  }
  return sampled
}

const sided = (point: Vector3, side: number) => skinningAtSource(file, sourceOfScene(placement, point), side)

void test('the gather blends the eight cells about a point as the surface skins it, joints and shares, for every side', () => {
  const pose = posingOf(bentPose())
  const gathered = createGathered()
  let checked = 0
  let most = 0
  // Points between the cells: every hundredth cell's centre moved part of a cell along each axis, for each chain its
  // cells or the cells across their walls name
  for (let n = 0; n < file.cells.chain.length; n += 97) {
    if (file.cells.chain[n] === noChain) continue
    const point = cellCentre(n).add(new Vector3(0.37, -0.21, 0.44).multiply(new Vector3(...file.spacing)))
    const sides = new Set([file.cells.chain[n], file.cells.otherChain[n]].filter((chain) => chain !== noChain))
    for (const side of sides) {
      const reference: Skinning | null = sided(point, side)
      const found = gather(cells, pose.blend, point, side, gathered)
      assert.equal(found, reference !== null)
      if (!reference) continue
      checked++
      most = Math.max(most, reference.joints.length)
      const ours = byJoint(gathered, gathered.count)
      const theirs = byJoint(reference, reference.joints.length)
      assert.deepEqual([...ours.keys()].sort((a, b) => a - b), [...theirs.keys()].sort((a, b) => a - b), `the joints differ at cell ${n}, ${chainNames[side]}'s side`)
      for (const [joint, share] of theirs) assert.ok(Math.abs((ours.get(joint) ?? 0) - share) < 1e-9, `${jointNames[joint]}'s share differs`)
      // And the point it carries the point to is the surface's
      assert.ok(gathered.posed.distanceTo(skinPoint(pose.matrices, reference, point)) < 1e-6)
    }
  }
  assert.ok(checked > 15000, `only ${checked} points checked`)
  assert.equal(most, 4, 'no point kept the most joints a place takes')
})

void test("a surface's normal is carried by the joints' turns summed by their shares, as the surface's skinning carries its own", (t) => {
  const pose = posingOf(bentPose())
  const gathered = createGathered()
  const carried = new Vector3()
  const bySlope = new Vector3()
  // Ways out of a surface, one along each axis and one askew
  const normals = [new Vector3(1, 0, 0), new Vector3(0, 1, 0), new Vector3(0, 0, 1), new Vector3(0.48, -0.6, 0.64)]
  let checked = 0
  let shared = 0
  let apart = 0
  let widest = 0
  for (let n = 0; n < file.cells.chain.length; n += 97) {
    if (file.cells.chain[n] === noChain) continue
    const point = cellCentre(n).add(new Vector3(0.37, -0.21, 0.44).multiply(new Vector3(...file.spacing)))
    const side = file.cells.chain[n]
    const reference = sided(point, side)
    if (!reference || !gather(cells, pose.blend, point, side, gathered)) continue
    checked++
    if (reference.joints.length > 1) shared++
    for (const normal of normals) {
      // As three's skinning carries a vertex's normal: by each joint's matrix, as a direction, summed by the shares
      const expected = new Vector3()
      reference.joints.forEach((joint, slot) => expected.addScaledVector(normal.clone().transformDirection(pose.matrices[joint]), reference.weights[slot]))
      expected.normalize()
      assert.ok(carryNormal(gathered.turn, normal, carried).distanceTo(expected) < 1e-9, `the normal is carried elsewhere at cell ${n}`)
      assert.ok(Math.abs(carried.length() - 1) < 1e-12)
      // Against the blend's whole slope, which carries it by its inverse's transpose
      const inverse = gathered.inverse
      bySlope
        .set(
          inverse[0] * normal.x + inverse[3] * normal.y + inverse[6] * normal.z,
          inverse[1] * normal.x + inverse[4] * normal.y + inverse[7] * normal.z,
          inverse[2] * normal.x + inverse[5] * normal.y + inverse[8] * normal.z,
        )
        .normalize()
      const angle = (Math.acos(Math.min(1, Math.max(-1, carried.dot(bySlope)))) * 180) / Math.PI
      widest = Math.max(widest, angle)
      if (angle > 3) apart++
    }
  }
  t.diagnostic(`${checked} points, ${shared} sharing joints; the whole slope would carry ${apart} of ${checked * normals.length} normals over 3° off, at most ${widest.toFixed(0)}°`)
  assert.ok(checked > 15000 && shared > 5000, `only ${checked} points checked, ${shared} sharing joints`)
  // Where one joint holds a point the two agree, and the test would prove nothing if they agreed everywhere
  assert.ok(apart > 0)
})

void test("the wall the gather filters is the mesher's, among the cells that record the nearest's pair", () => {
  const pose = posingOf(scanPose(bound))
  const gathered = createGathered()
  // A finer grid over the male's left armpit and chest, where his upper arm lay against him
  const at = sourceOfScene(placement, new Vector3(150, 300, 0))
  const grid = { size: [60, 80, 50] satisfies Triple, spacing: [1.98, 1.98, 2] satisfies Triple, origin: [at[0] - 60, at[1] - 80, at[2] - 50] satisfies Triple }
  const laid = chainsOnGrid(file, grid)
  let walled = 0
  for (let k = 0, n = 0; k < grid.size[2]; k++) {
    for (let j = 0; j < grid.size[1]; j++) {
      for (let i = 0; i < grid.size[0]; i++, n++) {
        if (laid.chain[n] === noChain) continue
        const source = [grid.origin[0] + i * grid.spacing[0], grid.origin[1] + j * grid.spacing[1], grid.origin[2] + k * grid.spacing[2]]
        const point = scenePoint(placement, placement.center, [source[0], source[1], source[2]])
        for (const side of new Set([laid.chain[n], laid.other[n]].filter((chain) => chain !== noChain))) {
          if (!gather(cells, pose.blend, point, side, gathered)) continue
          assert.equal(gathered.nearChain, laid.chain[n])
          // The mesher rounds the field to a byte
          const expected = sideMeasure(laid.chain[n], laid.other[n], laid.wall[n], side)
          assert.ok(Math.abs(gathered.measure - expected) <= 0.5 + 1e-9, `${gathered.measure} against ${expected}`)
          if (laid.other[n] !== noChain) walled++
        }
      }
    }
  }
  assert.ok(walled > 2000, `only ${walled} points beside a wall`)
})

void test("at the scan's pose every sampled cell of the body is read as itself, its flesh unparted", () => {
  const pose = posingOf(scanPose(bound))
  // At the scan's pose nothing grows: the bounds are the body's own and each joint's box its rigid one
  for (let axis = 0; axis < 3; axis++) {
    assert.ok(Math.abs(pose.frames.bounds.min[axis] + bounds.half[axis]) < 1e-6 && Math.abs(pose.frames.bounds.max[axis] - bounds.half[axis]) < 1e-6)
  }
  assert.deepEqual(pose.frames.boxes, pose.rigid.boxes)
  const sampled = sampledCells()
  assert.ok(sampled.length > 10000)
  sampled.forEach(({ rest }, n) => {
    const { found, answer } = readThrough(pose, cameras[n % cameras.length], rest)
    assert.ok(found, 'nothing read')
    assert.ok(!answer.parted)
    // And a normal there is carried as it is
    assert.deepEqual([...answer.turn], [1, 0, 0, 0, 1, 0, 0, 0, 1])
    // The read is the step's own point, which the ray's arithmetic puts on the cell's centre but for its rounding
    assert.ok(answer.read.distanceTo(rest) < 1e-9, `read ${answer.read.distanceTo(rest)} mm away`)
  })
})

void test('on a bent pose the read sends back every point to where it was posed, finds the sampled cells, and costs a warm start no more than 16 fetches', (t) => {
  const pose = posingOf(bentPose())
  const sampled = sampledCells()
  let tried = 0
  let exact = 0
  let pressed = 0
  let several = 0
  let warmMost = 0
  const nowhere: Record<string, number> = {}
  for (const [n, { rest, side }] of sampled.entries()) {
    const posed = skinPoint(pose.matrices, sided(rest, side)!, rest)
    // Where the pose folds the flesh, or squeezes or swells it fivefold, the way back isn't one point, as
    // test/inverse.test.ts leaves such cells out
    const columns = [0, 1, 2].map((axis) => {
      const nudged = rest.clone()
      nudged.setComponent(axis, nudged.getComponent(axis) + 0.5)
      return skinPoint(pose.matrices, sided(nudged, side)!, nudged).sub(posed).divideScalar(0.5)
    })
    const [a, b, c] = columns
    const swell = new Matrix3().set(a.x, b.x, c.x, a.y, b.y, c.y, a.z, b.z, c.z).determinant()
    if (swell < 0.2 || swell > 5) continue
    tried++
    const { found, answer, ray } = readThrough(pose, cameras[n % cameras.length], posed)
    warmMost = Math.max(warmMost, ray.warmMost)
    if (found) {
      // Every point read is sent back by its side's skinning to within half a millimetre of the posed point
      const skinning = sided(answer.read, answer.side)
      assert.ok(skinning && skinPoint(pose.matrices, skinning, answer.read).distanceTo(posed) <= 0.5, 'a point read is sent elsewhere')
    }
    const references = unskinPoint(file, placement, pose.matrices, posed)
    if (references.filter((point) => coverageAt(point) >= 0.5).length > 1) several++
    if (found && answer.read.distanceTo(rest) < 0.5) {
      exact++
      continue
    }
    // Where the pose presses two points of the flesh into one place, the read gives one; it's counted as recovered
    // where the reference inverse finds that point of the flesh too
    if (found && references.some((point) => coverageAt(point) >= 0.5 && point.distanceTo(answer.read) < 0.5)) {
      pressed++
      continue
    }
    const where = `${found ? 'another place' : 'nothing'} in the ${jointNames[file.cells.jointA[sampled[n].cell]]}`
    nowhere[where] = (nowhere[where] ?? 0) + 1
  }
  const share = (count: number) => `${((100 * count) / tried).toFixed(2)} %`
  t.diagnostic(
    `${tried} cells read; the cell itself ${exact} (${share(exact)}), flesh the reference also finds there ${pressed} (${share(pressed)}); ` +
      `the reference finds two or more points of the flesh for ${several} (${share(several)}); missed ${tried - exact - pressed} (${share(tried - exact - pressed)}): ${JSON.stringify(nowhere)}; ` +
      `a warm start made at most ${warmMost} fetches`,
  )
  assert.ok(tried > 10000, `only ${tried} cells read`)
  assert.ok((exact + pressed) / tried >= 0.99, `recovered ${share(exact + pressed)}`)
  // A start carried on from the last step is one gather: eight cells, and across a wall a second texel for each of
  // the cells across it and for the nearest
  assert.equal(warmGathers, 1)
  assert.ok(warmMost <= 16, `a warm start made ${warmMost} fetches`)
})

void test("the lattice's texels name each seed's cell, and nothing where it has none", () => {
  const pose = posingOf(bentPose())
  const texels = new Uint8Array(latticeTexels)
  packLattice(pose.lattice, file.size, texels)
  let seeds = 0
  for (let layer = 0; layer < 2; layer++) {
    const seedsOf = layer === 0 ? pose.lattice.first : pose.lattice.second
    for (let n = 0; n < latticeCount; n++) {
      const at = (layer * latticeCount + n) * 4
      if (seedsOf[n] === 0) {
        assert.equal(texels[at + 3], 0)
        continue
      }
      seeds++
      const k = texels[at + 2] + (texels[at + 3] - 1) * 256
      assert.equal(texels[at] + nx * (texels[at + 1] + ny * k), seedsOf[n] - 1)
    }
  }
  assert.ok(seeds > 40000, `only ${seeds} seeds`)
  // A posed point's lattice cell holds its seeds, the first and one of another chain
  const point = cellCentre(sampledCells()[5000].cell).applyMatrix4(pose.matrices[jointNames.indexOf('spine')])
  const index = latticeCell(pose.lattice, point)
  assert.ok(index >= 0 && index < latticeSize[0] * latticeSize[1] * latticeSize[2])
  const second = pose.lattice.second[index] - 1
  if (second >= 0) assert.notEqual(file.cells.chain[second], file.cells.chain[pose.lattice.first[index] - 1])
})
