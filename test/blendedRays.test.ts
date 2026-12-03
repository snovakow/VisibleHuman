import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { gunzipSync } from 'node:zlib'
import { Euler, Matrix3, Matrix4, PerspectiveCamera, Quaternion, Vector3 } from 'three'
import { readAnglePose, rotationsOfAngles } from '../src/motion/angles.ts'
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
  cutField,
  gather,
  heldCutsNear,
  latticeCell,
  latticeCount,
  latticeSize,
  latticeSources,
  latticeTexels,
  packLattice,
  readStep,
  solve,
  traceSkin,
  wallCoverage,
  wallRise,
  warmGathers,
  type Answer,
  type BlendPose,
  type Gathered,
  type Lattice,
  type SkinHit,
} from '../src/render/blendedRays.ts'
import { cutBox, cutPlanes } from '../src/render/cuts.ts'
import { createJointFrames, cutTest, settleFrames, type HeldPlanes, type JointFrames } from '../src/render/posedRays.ts'
import { cameraRay, sceneToTexture, slab } from '../src/render/rays.ts'
import { jointPlaneCount, jointPlanes, planeStride } from '../src/rig/cutPose.ts'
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

// The library's arms out, which raises both arms from the chest and folds the flesh of each shoulder over itself
function armsOut(): Pose {
  const json: unknown = JSON.parse(readFileSync(new URL('../public/motion/arms-out.json', import.meta.url), 'utf8'))
  return { rotations: rotationsOfAngles(readAnglePose(json, 'arms out')), root: bound.offsets.hips.clone() }
}

void test("flesh of another chain with no wall to a side is read as its own chain's, not as the side's", (t) => {
  const pose = posingOf(armsOut())
  const gathered = createGathered()
  const answer = createAnswer()
  const counts = { fetches: 0 }
  let checked = 0
  let apart = 0
  let farthest = 0
  // Points between the cells, each gathered for every chain: where the nearest cell is another chain's and records no
  // wall to the chain asked for, the flesh is foreign to it
  for (let n = 0; n < file.cells.chain.length; n += 61) {
    if (file.cells.chain[n] === noChain || volume.coverage[n] < 128) continue
    const point = cellCentre(n).add(new Vector3(0.37, -0.21, 0.44).multiply(new Vector3(...file.spacing)))
    for (let side = 0; side < chainNames.length; side++) {
      if (!gather(cells, pose.blend, point, side, gathered) || !gathered.foreign) continue
      const own = gathered.nearChain
      const asSide = gathered.posed.clone()
      assert.ok(gather(cells, pose.blend, point, own, gathered) && !gathered.foreign)
      const asOwn = gathered.posed.clone()
      // Solved for from there as the side's, the point its own chain carries it to is found as that chain's, where it is
      assert.ok(solve(cells, pose.blend, asOwn, point, side, 2, answer, counts), 'the point is not found')
      assert.equal(answer.side, own)
      assert.ok(answer.gathered.distanceTo(point) < 1e-9)
      checked++
      // Read as the side's it would lie elsewhere wherever a cell about it gives the side's joints across a wall
      const off = asSide.distanceTo(asOwn)
      farthest = Math.max(farthest, off)
      if (off > 0.5) apart++
    }
  }
  t.diagnostic(`${checked} foreign points; read as the side's, ${apart} would be carried over half a millimetre from where their own chain carries them, at most ${farthest.toFixed(0)} mm`)
  assert.ok(checked > 20000, `only ${checked} foreign points`)
  assert.ok(apart > 100, `only ${apart} carried elsewhere as the side's`)
})

void test("a side's measure of its wall, read as a coverage, stands whole within a voxel of a wall the pose has parted", (t) => {
  const pose = posingOf(armsOut())
  const gathered = createGathered()
  const voxel = Math.min(...volume.spacing)
  // At the wall it's the body decision itself, so a face lies just where the measure crosses the wall
  assert.equal(wallCoverage(128, voxel), 128 / 255)
  assert.ok(wallCoverage(127, voxel) < 128 / 255 && wallCoverage(129, voxel) > 128 / 255)
  let beside = 0
  let whole = 0
  let asItStands = 0
  const slopes: number[] = []
  for (let n = 0; n < file.cells.chain.length; n += 7) {
    const side = file.cells.chain[n]
    if (side === noChain || file.cells.otherChain[n] === noChain || volume.coverage[n] < 250) continue
    const point = cellCentre(n).add(new Vector3(0.37, -0.21, 0.44).multiply(new Vector3(...file.spacing)))
    // The side's own flesh beside a wall the pose has parted, from half a voxel into it to four voxels in, which is as
    // far ahead of a crossing as the trace looks for a skin to stand
    if (!gather(cells, pose.blend, point, side, gathered) || !gathered.walled || !gathered.parted) continue
    const depth = (gathered.measure - 128) / wallRise
    if (depth < voxel / 2 || depth > 4 * voxel) continue
    beside++
    slopes.push(gathered.measureSlope.length())
    if (wallCoverage(gathered.measure, voxel) === 1) whole++
    // The trace draws a skin in full once its field stands a quarter over the body decision
    if (gathered.measure / 255 >= 128 / 255 + 0.25) asItStands++
  }
  slopes.sort((a, b) => a - b)
  const median = slopes[Math.floor(slopes.length / 2)]
  t.diagnostic(`${beside} points of flesh beside a parted wall; the measure rises a median ${median.toFixed(1)} to the millimetre there; read as a coverage ${whole} are whole, where the measure as it stands is a quarter over the body decision at ${asItStands}`)
  assert.ok(beside > 1500, `only ${beside} points beside a parted wall`)
  assert.equal(whole, beside)
  // As it stands the measure gets there only at the look's very end, so a skin by a wall never stood in full
  assert.ok(asItStands < beside / 50)
  // And it rises about as wallRise says, half the wall field's own slope, in the flesh beside a wall
  assert.ok(median > wallRise * 0.6 && median < wallRise * 1.5, `the measure rises ${median} to the millimetre`)
})

// Whether a posed point lies in the body, by a search far wider than the read's: for each side a start's cell names, from
// every joint's own inverse and from every seed of the 27 lattice cells about the point, Newton's steps with the
// gather's slope, each halved until it brings the point nearer, and once more keeping straight on through any stretch
// the blend has folded; flesh found where the point is the side's own, as the read owns it, and in the body
function fleshBySearch(posing: Posing, q: Vector3): boolean {
  const gathered: Gathered = createGathered()
  const at = new Vector3()
  const tried = new Vector3()
  const residual = new Vector3()
  const step = new Vector3()
  const heading = new Vector3()
  const [gx, gy, gz] = file.size
  let side = 0
  // A gather for the side the flesh is of
  const gatherAt = (rest: Vector3) => {
    for (let turn = 0; turn < 4; turn++) {
      if (!gather(cells, posing.blend, rest, side, gathered)) return false
      if (!gathered.foreign) return true
      side = gathered.nearChain
    }
    return false
  }
  const search = (start: Vector3, startSide: number, through: boolean) => {
    side = startSide
    at.copy(start)
    if (!gatherAt(at)) return false
    let miss = residual.copy(q).sub(gathered.posed).length()
    heading.set(0, 0, 0)
    for (let n = 0; n < 24 && miss > 1e-3; n++) {
      const inverse = gathered.inverse
      step.set(
        inverse[0] * residual.x + inverse[1] * residual.y + inverse[2] * residual.z,
        inverse[3] * residual.x + inverse[4] * residual.y + inverse[5] * residual.z,
        inverse[6] * residual.x + inverse[7] * residual.y + inverse[8] * residual.z,
      )
      if (step.length() > cells.cellStep) step.setLength(cells.cellStep)
      if (through && gathered.det < 0) {
        if (heading.lengthSq() > 0) step.copy(heading).multiplyScalar(cells.cellStep)
        else step.negate()
        at.add(step)
        if (!gatherAt(at)) return false
        miss = residual.copy(q).sub(gathered.posed).length()
        continue
      }
      if (step.lengthSq() === 0) break
      heading.copy(step).normalize()
      let taken = false
      for (let halving = 0; halving < 6 && !taken; halving++) {
        tried.copy(at).addScaledVector(step, 0.5 ** halving)
        if (!gatherAt(tried)) continue
        const there = q.distanceTo(gathered.posed)
        if (there < miss || (through && halving === 0 && gathered.det < 0)) {
          at.copy(tried)
          miss = there
          residual.copy(q).sub(gathered.posed)
          taken = true
        }
      }
      if (!taken) break
    }
    if (miss > 0.5 || !gatherAt(at)) return false
    return (!gathered.parted || gathered.measure >= 128) && coverageAt(at) >= 0.5
  }
  const cell = new Vector3()
  const from = (start: Vector3) => {
    cell.copy(start).applyMatrix4(cells.toCell)
    const [i, j, k] = [Math.floor(cell.x), Math.floor(cell.y), Math.floor(cell.z)]
    if (i < 0 || j < 0 || k < 0 || i >= gx || j >= gy || k >= gz) return false
    const n = i + gx * (j + gy * k)
    for (const chain of new Set([file.cells.chain[n], file.cells.otherChain[n]])) {
      if (chain !== noChain && (search(start, chain, false) || search(start, chain, true))) return true
    }
    return false
  }
  const start = new Vector3()
  const inverse = new Matrix4()
  for (const matrix of posing.matrices) if (from(start.copy(q).applyMatrix4(inverse.copy(matrix).invert()))) return true
  const [lx, ly, lz] = latticeSize
  const [i, j, k] = [0, 1, 2].map((axis) => Math.floor((q.getComponent(axis) - posing.lattice.min[axis]) / posing.lattice.spacing[axis]))
  for (let near = 0; near < 27; near++) {
    const [a, b, c] = [i + (near % 3) - 1, j + (Math.floor(near / 3) % 3) - 1, k + Math.floor(near / 9) - 1]
    if (a < 0 || b < 0 || c < 0 || a >= lx || b >= ly || c >= lz) continue
    for (const seeds of [posing.lattice.first, posing.lattice.second]) {
      const seed = seeds[a + lx * (b + ly * c)] - 1
      if (seed >= 0 && from(start.set(seed % gx, Math.floor(seed / gx) % gy, Math.floor(seed / (gx * gy))).applyMatrix4(cells.fromCell))) return true
    }
  }
  return false
}

void test('where a raised arm folds the shoulder over itself, few of the rays close by lose the flesh', (t) => {
  const pose = posingOf(armsOut())
  // The male's chest and shoulders seen close from the front and a little to his left: the harness's close view, from
  // 900 mm, 20° round and 10° up, looking at a point 550 mm above the body's middle, 1280 by 713 pixels of which the 925
  // left of the page's panel are drawn
  const camera = new PerspectiveCamera(50, 1280 / 713, 1, 20000)
  const [round, up] = [(20 * Math.PI) / 180, (10 * Math.PI) / 180]
  camera.position.set(900 * Math.cos(up) * Math.sin(round), 550 + 900 * Math.sin(up), 900 * Math.cos(up) * Math.cos(round))
  camera.lookAt(0, 550, 0)
  camera.updateMatrixWorld()
  const answer = createAnswer()
  let meeting = 0
  let losing = 0
  let steps = 0
  let fetches = 0
  let warmMost = 0
  // Every sixteenth pixel each way, each ray stepped through the stretch it may find flesh on
  for (let py = 0; py < 713; py += 16) {
    for (let px = 0; px < 925; px += 16) {
      const ray = cameraRay([((px + 0.5) / 1280) * 2 - 1, 1 - ((py + 0.5) / 713) * 2], camera.projectionMatrixInverse, camera.matrixWorld)
      const { tEnter, tExit } = slab(ray.origin, ray.direction, pose.frames.bounds.min, pose.frames.bounds.max)
      if (tExit < tEnter) continue
      const stretch = blendedStretch(pose.rigid, pose.frames, pose.blend, ray.origin, ray.direction, Math.max(tEnter, 0), tExit)
      const blended = createBlendedRay()
      let wasBody = false
      let met = false
      let lost = false
      for (let distance = stretch.from; distance <= stretch.to; distance += stepMm) {
        steps++
        const q = ray.origin.clone().addScaledVector(ray.direction, distance)
        const body = readStep(cells, pose.blend, pose.lattice, blended, q, coverageAt, answer) && coverageAt(answer.read) >= 0.5
        // A step read as none after one read as the body, where the wider search still finds flesh
        if (!body && wasBody && !lost && fleshBySearch(pose, q)) lost = true
        if (body) met = true
        wasBody = body
      }
      fetches += blended.fetches
      warmMost = Math.max(warmMost, blended.warmMost)
      if (met) meeting++
      if (lost) losing++
    }
  }
  const share = losing / meeting
  t.diagnostic(`${meeting} rays meet the body; ${losing} lose flesh for a step or more (${(100 * share).toFixed(2)} %); ${(fetches / steps).toFixed(2)} fetches a step, a warm start at most ${warmMost}`)
  assert.ok(meeting > 800, `only ${meeting} rays meet the body`)
  // Before a start carried on went through a fold, and with fewer gathers on from it and from the lattice, 5 % did
  assert.ok(share <= 0.025, `${(100 * share).toFixed(2)} % of the rays lose the flesh`)
  assert.ok(warmMost <= 16, `a warm start made ${warmMost} fetches`)
  assert.ok(fetches / steps < 14, `${(fetches / steps).toFixed(2)} fetches a step`)
})

void test('where the read loses the flesh for a step inside the body, the trace lays no skin there', (t) => {
  const pose = posingOf(armsOut())
  // The close view of the chest and shoulders again, where the raised arms fold the flesh
  const camera = new PerspectiveCamera(50, 1280 / 713, 1, 20000)
  const [round, up] = [(20 * Math.PI) / 180, (10 * Math.PI) / 180]
  camera.position.set(900 * Math.cos(up) * Math.sin(round), 550 + 900 * Math.sin(up), 900 * Math.cos(up) * Math.cos(round))
  camera.lookAt(0, 550, 0)
  camera.updateMatrixWorld()
  const hits: SkinHit[] = []
  const at = new Vector3()
  // The layers of skin laid, by how solidly each stands; those laid with flesh on both sides, 3 mm before and after
  // along the ray, by the wider search; and the ways out the search agrees with, air beyond them, which holding a way
  // out must not cost
  let laid = 0
  let inFlesh = 0
  let waysOut = 0
  let waysOutLaid = 0
  let rays = 0
  for (let py = 0; py < 713; py += 16) {
    for (let px = 0; px < 925; px += 16) {
      const ray = cameraRay([((px + 0.5) / 1280) * 2 - 1, 1 - ((py + 0.5) / 713) * 2], camera.projectionMatrixInverse, camera.matrixWorld)
      const { tEnter, tExit } = slab(ray.origin, ray.direction, pose.frames.bounds.min, pose.frames.bounds.max)
      if (tExit < tEnter) continue
      const enter = Math.max(tEnter, 0)
      const stretch = blendedStretch(pose.rigid, pose.frames, pose.blend, ray.origin, ray.direction, enter, tExit)
      traceSkin(cells, pose.blend, pose.lattice, createBlendedRay(), ray.origin, ray.direction, { enter, exit: tExit }, stretch, stepMm, stepMm, coverageAt, hits)
      if (hits.length > 0) rays++
      for (const hit of hits) {
        // A crossing that barely stands is all but unseen, as the trace means it to be
        if (hit.standing < 0.05) continue
        const before = fleshBySearch(pose, at.copy(ray.origin).addScaledVector(ray.direction, hit.distance - 3))
        const after = fleshBySearch(pose, at.copy(ray.origin).addScaledVector(ray.direction, hit.distance + 3))
        laid += hit.standing
        if (before && after) inFlesh += hit.standing
        if (!hit.entering && before && !after) {
          waysOut++
          waysOutLaid += hit.standing
        }
      }
    }
  }
  t.diagnostic(
    `${rays} rays lay skin, ${laid.toFixed(1)} layers in all; ${inFlesh.toFixed(1)} of them inside the flesh (${((100 * inFlesh) / laid).toFixed(2)} %); ${waysOut} ways out into air laid as ${waysOutLaid.toFixed(1)} layers`,
  )
  assert.ok(rays > 800, `only ${rays} rays lay skin`)
  // With a way out into a step of nothing laid at once, and the way in after it, 2.0 % of the layers lay in the flesh
  assert.ok(inFlesh / laid <= 0.015, `${((100 * inFlesh) / laid).toFixed(2)} % of the layers lie inside the flesh`)
  // And the ways out into air stand as they did, all but in full
  assert.ok(waysOutLaid / waysOut >= 0.9, `the ways out into air are laid at ${(waysOutLaid / waysOut).toFixed(2)} of a layer`)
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

// The cuts as the panel sets them, each open: Axial placed standing and Coronal with a knee up, tested by their
// joints' planes, and Sagittal placed as the body was scanned, tested by the box the cuts leave
const placedCuts = { axial: 0.27, coronal: 0.55, sagittal: 0.4 }
const placedPlanes = cutPlanes(bounds.half, placedCuts)
const placedTest = cutTest(cutBox(bounds.half, placedCuts), bounds.half, [true, true, false])
const libraryPose = (name: string): Pose => {
  const json: unknown = JSON.parse(readFileSync(new URL(`../public/motion/${name}.json`, import.meta.url), 'utf8'))
  return { rotations: rotationsOfAngles(readAnglePose(json, name)), root: bound.offsets.hips.clone() }
}
const placedIn = [libraryPose('standing'), libraryPose('knee-up'), null].map((pose) => {
  if (!pose) return null
  const byName = skinningMatrices(bound, pose)
  return jointNames.map((name) => byName[name])
})
const heldPlanes = new Float32Array(jointPlaneCount * 3)
placedPlanes.forEach((plane, cut) => jointPlanes(plane, placedIn[cut], heldPlanes, cut * jointPlaneCount))
const placedHeld: HeldPlanes = { planes: heldPlanes, bent: placedTest.bent }
const planeAt = (cut: number, point: Vector3) => {
  const { normal, constant } = placedPlanes[cut]
  return normal[0] * point.x + normal[1] * point.y + normal[2] * point.z + constant
}

// The planes summed about an answer's point read, as the shaders sum them after the step's read, against the reference:
// the point read carried by its side's skinning into each held cut's pose, measured against the cut's plane there; and
// its field, the least over the open cuts, against the least of those and Sagittal's distance from its face of the box.
// The worst differences so far, in millimetres. Where the blend moves nothing the point read is the posed point, within
// the tolerance of the point gathered, and may lie just past the side's reach, where there is neither
const cuts = new Float64Array(3 * planeStride)
function checkCuts(answer: Answer, worst: { plane: number; field: number; offReach: number }) {
  const skinning = sided(answer.read, answer.side)
  const found = heldCutsNear(cells, placedHeld, answer.read, answer.side, cuts)
  if (!skinning || !found) {
    assert.ok(answer.still, 'a point read where the blend moves something has no skinning')
    worst.offReach++
    return
  }
  const reference = placedIn.map((matrices, cut) => (matrices ? planeAt(cut, skinPoint(matrices, skinning, answer.read)) : answer.read.x - placedTest.min[0]))
  for (let cut = 0; cut < 2; cut++) {
    const p = cut * planeStride
    const twin = cuts[p] * answer.read.x + cuts[p + 1] * answer.read.y + cuts[p + 2] * answer.read.z + cuts[p + 3]
    worst.plane = Math.max(worst.plane, Math.abs(twin - reference[cut]))
    assert.ok(Math.abs(twin - reference[cut]) <= 0.5, `cut ${cut}: ${twin} against ${reference[cut]}`)
  }
  const outward = new Vector3()
  const field = cutField(cuts, placedTest, answer.read, outward)
  const least = Math.min(...reference)
  worst.field = Math.max(worst.field, Math.abs(field - least))
  assert.ok(Math.abs(field - least) <= 0.5, `field ${field} against ${least}`)
  assert.ok(Math.abs(outward.length() - 1) < 1e-9)
  // A held cut's way out is against its summed plane's normal, and the box's along its axis
  const nearest = reference.indexOf(least)
  if (nearest < 2 && Math.abs(field - least) < 1e-3 && reference.every((value, cut) => cut === nearest || value - least > 1e-3)) {
    const p = nearest * planeStride
    assert.ok(outward.dot(new Vector3(cuts[p], cuts[p + 1], cuts[p + 2])) < 0)
  }
}

for (const drawn of ['scan', 'bent', 'arms-out', 'knee-up']) {
  void test(`cuts placed in other poses, drawn ${drawn}, sum their planes by the shares each point read is carried by, as the cut's pose carries it`, (t) => {
    const posing = posingOf(drawn === 'scan' ? scanPose(bound) : drawn === 'bent' ? bentPose() : libraryPose(drawn))
    posing.blend.held = placedHeld
    const worst = { plane: 0, field: 0, offReach: 0 }
    let answers = 0
    // The three cameras' rays to every third sampled cell, posed by its chain's skinning
    for (const [n, { rest, side }] of sampledCells().entries()) {
      if (n % 3 !== 0) continue
      const skinning = sided(rest, side)
      if (!skinning) continue
      const { found, answer } = readThrough(posing, cameras[n % cameras.length], skinPoint(posing.matrices, skinning, rest))
      if (!found) continue
      // Drawn as scanned, a point is still read where it lies
      if (drawn === 'scan') assert.ok(answer.read.distanceTo(rest) < 1e-9)
      checkCuts(answer, worst)
      answers++
    }
    // And the close view's rays, every thirty-second pixel each way, each step's answer
    const camera = new PerspectiveCamera(50, 1280 / 713, 1, 20000)
    const [round, up] = [(20 * Math.PI) / 180, (10 * Math.PI) / 180]
    camera.position.set(900 * Math.cos(up) * Math.sin(round), 550 + 900 * Math.sin(up), 900 * Math.cos(up) * Math.cos(round))
    camera.lookAt(0, 550, 0)
    camera.updateMatrixWorld()
    const answer = createAnswer()
    let close = 0
    for (let py = 0; py < 713; py += 32) {
      for (let px = 0; px < 925; px += 32) {
        const ray = cameraRay([((px + 0.5) / 1280) * 2 - 1, 1 - ((py + 0.5) / 713) * 2], camera.projectionMatrixInverse, camera.matrixWorld)
        const { tEnter, tExit } = slab(ray.origin, ray.direction, posing.frames.bounds.min, posing.frames.bounds.max)
        if (tExit < tEnter) continue
        const stretch = blendedStretch(posing.rigid, posing.frames, posing.blend, ray.origin, ray.direction, Math.max(tEnter, 0), tExit)
        const blended = createBlendedRay()
        for (let distance = stretch.from; distance <= stretch.to; distance += stepMm) {
          const q = ray.origin.clone().addScaledVector(ray.direction, distance)
          if (!readStep(cells, posing.blend, posing.lattice, blended, q, coverageAt, answer)) continue
          checkCuts(answer, worst)
          close++
        }
      }
    }
    t.diagnostic(
      `${answers} cells read through the three cameras and ${close} steps of the close view; planes within ${worst.plane.toExponential(2)} mm, ` +
        `field within ${worst.field.toExponential(2)} mm; read just past the side's reach ${worst.offReach}`,
    )
    assert.ok(answers > 4000 && close > 1000, `${answers} cells and ${close} steps`)
  })
}
