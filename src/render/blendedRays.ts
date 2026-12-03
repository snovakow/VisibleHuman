import { Matrix4, Vector3 } from 'three'
import { cellTexels, noOwnerChain } from '../rig/owners.ts'
import type { Placement } from '../rig/pose.ts'
import { noChain, wallSlope, type RigFile } from '../rig/rigFile.ts'
import { mostJoints } from '../rig/sampling.ts'
import type { Triple } from '../volume/format.ts'
import { planeStride } from '../rig/cutPose.ts'
import { cutCount, jointCount, type Box, type CutTest, type HeldPlanes, type JointFrames } from './posedRays.ts'
import { bisectionSteps, bodyStride, leastTexel, looksPerVoxel, sceneToCell, skinLook, skinStanding, slab, wholeTexel } from './rays.ts'

// The blended read on the CPU: how the per-pixel styles read a posed body whose flesh bends with the bones about it,
// point by point along each pixel's ray. A point of the scan moves with the joints of the eight rig cells about it,
// their matrices blended by the shares those cells give, exactly as skinningAtSource in src/rig/sampling.ts blends
// them for the surface's skin; so a posed point came from where that blend brings a point of the scan onto it, which is
// found by Newton's method with the slope the same eight cells give, each step held to a cell's length. Along a ray
// the answer moves little from one step to the next, so each step starts from the last one's, and one gather of the
// eight cells settles it. Where the ray first meets a part of the body, or a part other than the one it was in, the
// start comes from the lattice of the inverse, baked for each pose: a coarse grid over the posed bounds whose every
// cell names the cells of the scan the pose carries nearest its centre, of two chains. A joint's own matrix taken back
// is no such start, since blended flesh lies up to 113 mm from where its greatest joint alone would carry it (the male
// sitting, by his thighs; 78 mm at his shoulders in arms out), far more than a few steps a cell long make up. Each
// answer reads the scan as the flesh of one chain, its side: across a wall the cells there give the joints of the
// side's flesh beside it, and where the wall's two sides have parted, the side's flesh ends at the wall, so the far
// side's is found afresh; and flesh of another chain with no wall between is read as that chain's own. Where the blend
// folds the flesh over itself, as about a shoulder with the arm raised, the steps go on through the fold to the flesh
// beyond. Where two answers are flesh at one place, the one where the body's coverage is the greater is read, as the
// rigid read decides. A cut placed in a pose other than the scan's is tested by its joints' planes, summed by the shares
// the eight cells about a point read give its side's joints, as the gather sums their matrices: so a point read is
// inside the cut by as much as the cut's pose carries it inside the cut's plane, for every point of the scan,
// whichever joints it follows. src/render/body/blendedRead.ts holds the same in TSL, so that what the tests prove here
// is what the shaders do

// The most joints a gather sums before it keeps the greatest: the male's cubes of eight cells name at most seven
export const gatherSlots = 8
// How near, in millimetres, a blend must bring its point to the posed one for the point to be read, as the reference
// inverse keeps its answers (warpTolerance in src/rig/inverse.ts)
export const blendTolerance = 0.5
// How near a start goes on to bring its point, budget allowing: so near that where the blend squeezes the flesh, and
// a step in the scan is longer than the step it makes in the posed scene, the point read still lies within half a
// millimetre of where it came from
export const refineTolerance = 0.1
// How many gathers a start may take: one carried on from the last step along the ray, whose step along the ray it
// all but settles; more from where that one stopped, where the flesh bends too fast for one or the blend has folded it
// over itself, since the flesh beyond a fold lies up to a few cells on through the folded stretch; and more from the
// lattice, whose start may lie a lattice cell off. Neither stops early for failing to come nearer: about a raised
// shoulder the slope changes so from one cube of cells to the next, turning inside out and back within a centimetre,
// that the steps swing far past the point, and through a fold away from it, before they close on it. Measured on the
// male in arms out, close by his shoulders at the fallback's whole-voxel step, against a search of every side from
// every joint and every seed about: with three gathers on from a start carried, and ten from the lattice given up after
// three that came no nearer, 4.6 to 4.9 % of the rays that meet him lost flesh for a step; with these, and the fold
// crossed, 1.1 to 1.6 %, for two to four hundredths more fetches a step
export const warmGathers = 1
export const resumedGathers = 8
export const coldGathers = 14
// How far apart, in millimetres, the two sides of a wall must have moved before the wall is a face, as the posed
// surface hides a wall face until its two skinnings part by more than this
export const partedBy = 0.5
// A side's measure of a wall read as a coverage: of flesh that ends at the wall, at the body decision at the wall and
// whole half a voxel into the side's flesh, as the body's own coverage is at its skin and half a voxel in. The measure
// is a distance, and rises far slower: wallSlope to each of its millimetres, which in the flesh beside a wall are two
// of the scene's, so on the 4 mm level a sixteenth as fast as the coverage. A skin taken as the lesser of the coverage
// and the measure as it stands would, wherever a parted wall is near, never come to stand as far over the body
// decision as the trace asks of a skin it draws in full, and the faces a pose bares, with the skin beside them, would
// be drawn part see-through. So the trace sets this beside the coverage in the measure's place; it crosses the body
// decision where the measure crosses the wall, so no face moves
export const wallRise = wallSlope / 2
export const wallCoverage = (measure: number, voxel: number) => Math.min(Math.max(bodyShare + (measure - wallMiddle) / (wallRise * voxel), 0), 1)

// The lattice of the inverse: its cells along x, y and z, spread over the posed bounds but none smaller than the least
// size, so that a stretch of the flesh leaves no lattice cell within the body that no baked cell is carried into; it's
// baked from one in latticeStride of the scan's cells along each axis, so 8 mm apart on the male
export const latticeSize: Triple = [96, 160, 64]
export const latticeStride = 2
export const leastLatticeCell = 12
// How far, in millimetres, the blend must carry a point from where its first joint alone would before it counts as
// moved, well above the rounding of the scan's own pose, whose matrices are the identity to about 1e-12
const movedBy = 1e-6

// No chain and no joint in the packed texels, the owner byte's codes, and the wall field at a wall
const noCode = noOwnerChain
const wallMiddle = 128

// The rig file's cells as the blended read fetches them: the mapping from the scene to the cells, whose floor is the
// nearest cell, and from a cell's centre back; the grid; the longest a step may be, a cell's least spacing; and each
// cell's two texels (cellTexels in src/rig/owners.ts)
export interface BlendCells {
  toCell: Matrix4
  fromCell: Matrix4
  size: Triple
  cellStep: number
  own: Uint8Array
  across: Uint8Array
}

export function blendCells(file: RigFile, placement: Placement, texels = cellTexels(file.cells)): BlendCells {
  const { toCell, fromCell } = cellMappings(file, placement)
  return { toCell, fromCell, size: file.size, cellStep: Math.min(...file.spacing), own: texels.own, across: texels.across }
}

// The mapping from the scene of a level placed as given to the rig file's cells, whose floor is the nearest cell, and
// from a cell's coordinates, whole at its centre, back to the scene
export function cellMappings(file: RigFile, placement: Placement) {
  const toCell = sceneToCell(placement, file)
  return { toCell, fromCell: toCell.clone().invert().multiply(new Matrix4().makeTranslation(0.5, 0.5, 0.5)) }
}

// The pose as the read takes it: each joint's skinning matrix, from the scan to the pose, and its inverse, their
// sixteen numbers in three's column-major order, and the joints whose matrix leaves every point where it is, bit n for
// joint n; and the cuts placed in a pose other than the scan's with each joint's plane of each, where there are any
export interface BlendPose {
  matrices: Float64Array
  inverses: Float64Array
  still: number
  held?: HeldPlanes | null
}

// Whether no joint has moved, so that every point is read where it lies, as Motion none reads it: unless a cut is
// placed in another pose, whose test needs the shares each point is carried by
export const movesNothing = (pose: BlendPose) => pose.still === (1 << jointCount) - 1 && !pose.held?.bent

const inverted = new Matrix4()

export function blendPose(matrices: readonly Matrix4[], into?: BlendPose): BlendPose {
  const pose = into ?? { matrices: new Float64Array(jointCount * 16), inverses: new Float64Array(jointCount * 16), still: 0 }
  pose.still = 0
  for (let joint = 0; joint < jointCount; joint++) {
    const { elements } = matrices[joint]
    let unmoved = true
    for (let n = 0; n < 16; n++) {
      pose.matrices[joint * 16 + n] = elements[n]
      if (Math.abs(elements[n] - (n % 5 === 0 ? 1 : 0)) > 1e-9) unmoved = false
    }
    pose.inverses.set(inverted.copy(matrices[joint]).invert().elements, joint * 16)
    if (unmoved) pose.still |= 1 << joint
  }
  return pose
}

// What a gather of the eight cells about a point of the scan finds, for flesh of one side: the joints kept and their
// shares, which make a whole, as skinningAtSource gives them; the point the blend carries it to, the blend's slope
// there and its inverse, row by row, and the joints' turns summed by their shares, which is the slope less what the
// shares' own slopes add, and what carries a surface's normal out to the posed scene, as the surface's skinning carries
// its own, with the slope's determinant, below zero where the blend has folded the flesh over itself; whether every
// joint kept is still, so that the blend moves nothing; the nearest
// cell's chain and the chain across its wall; the side's measure of the wall there, as sideMeasure gives it from the
// wall field filtered among the cells that record the nearest's pair, from 0 to 255, and its slope in the scene; and,
// where the nearest records a wall the side is party to, whether the wall's two sides have parted there, by where the
// far side's flesh beside the point is carried; whether the flesh there is foreign to the side, another chain's with
// no wall between it and the side recorded there. And the fetches it made
export interface Gathered {
  found: boolean
  count: number
  joints: Int32Array
  weights: Float64Array
  posed: Vector3
  slope: Float64Array
  inverse: Float64Array
  turn: Float64Array
  det: number
  still: boolean
  nearChain: number
  nearOther: number
  foreign: boolean
  measure: number
  measureSlope: Vector3
  walled: boolean
  parted: boolean
  fetches: number
}

export function createGathered(): Gathered {
  return {
    found: false,
    count: 0,
    joints: new Int32Array(mostJoints),
    weights: new Float64Array(mostJoints),
    posed: new Vector3(),
    slope: new Float64Array(9),
    inverse: new Float64Array(9),
    turn: new Float64Array(9),
    det: 0,
    still: false,
    nearChain: noCode,
    nearOther: noCode,
    foreign: false,
    measure: 0,
    measureSlope: new Vector3(),
    walled: false,
    parted: false,
    fetches: 0,
  }
}

// The gather's working arrays: each slot's joint, its summed share and that share's slope along the cells' axes
const slotJoint = new Int32Array(gatherSlots)
const slotShare = new Float64Array(gatherSlots)
const slotSlope = new Float64Array(gatherSlots * 3)
const keptSlot = new Int32Array(mostJoints)
const cell = new Vector3()
const moved = new Float64Array(mostJoints * 3)
const partnerMoved = new Float64Array(6)

// A point moved by a joint's matrix, into three numbers at an offset
function moveBy(matrices: Float64Array, joint: number, x: number, y: number, z: number, into: Float64Array, at: number) {
  const m = joint * 16
  into[at] = matrices[m] * x + matrices[m + 4] * y + matrices[m + 8] * z + matrices[m + 12]
  into[at + 1] = matrices[m + 1] * x + matrices[m + 5] * y + matrices[m + 9] * z + matrices[m + 13]
  into[at + 2] = matrices[m + 2] * x + matrices[m + 6] * y + matrices[m + 10] * z + matrices[m + 14]
}

const pairOf = (chain: number, other: number) => Math.min(chain, other) * 8 + Math.max(chain, other)

// The gather at a point of the scan, for the flesh of a side, into out; false where no cell about it is in the body's
// reach. It sums each cell's two joints by how near the point lies to the cell, as a filtered read would, by joint, in
// the order they're met, keeps the greatest few and makes them a whole, exactly as skinningAtSource does. The nearest
// of the eight is fetched first, since the wall field is filtered among the cells that record its pair, and its texel
// serves its turn among the eight, so that a gather fetches each cell once: eight texels, and a second for each cell
// across a wall from the side and, for the nearest where it is the side's own, the far side's skinning beside it
export function gather(cells: BlendCells, pose: BlendPose, rest: Vector3, side: number, out: Gathered): boolean {
  const [nx, ny, nz] = cells.size
  const { own, across } = cells
  cell.copy(rest).applyMatrix4(cells.toCell)
  const gx = cell.x - 0.5
  const gy = cell.y - 0.5
  const gz = cell.z - 0.5
  const bx = Math.floor(gx)
  const by = Math.floor(gy)
  const bz = Math.floor(gz)
  const fx = gx - bx
  const fy = gy - by
  const fz = gz - bz
  // The nearest of the eight, as rounding the place gives it
  const nearest = (fx >= 0.5 ? 1 : 0) | (fy >= 0.5 ? 2 : 0) | (fz >= 0.5 ? 4 : 0)
  const ni = bx + (nearest & 1)
  const nj = by + ((nearest >> 1) & 1)
  const nk = bz + ((nearest >> 2) & 1)
  const nearestCell = ni < 0 || nj < 0 || nk < 0 || ni >= nx || nj >= ny || nk >= nz ? -1 : ni + nx * (nj + ny * nk)
  out.nearChain = nearestCell < 0 ? noCode : own[nearestCell * 4] >> 5
  out.nearOther = nearestCell < 0 ? noCode : own[nearestCell * 4 + 1] >> 5
  const { nearChain, nearOther } = out
  out.foreign = nearChain !== noCode && nearChain !== side && nearOther !== side
  // The wall is the side's only where the nearest records one with the side as party to it
  const walled = nearChain !== noCode && nearOther !== noCode && (nearChain === side || nearOther === side)
  const pair = walled ? pairOf(nearChain, nearOther) : -1
  let wallSum = 0
  let wallWeights = 0
  let wsx = 0
  let wsy = 0
  let wsz = 0
  let nsx = 0
  let nsy = 0
  let nsz = 0
  let slots = 0
  let total = 0
  for (let corner = 0; corner < 8; corner++) {
    const ox = corner & 1
    const oy = (corner >> 1) & 1
    const oz = (corner >> 2) & 1
    const i = bx + ox
    const j = by + oy
    const k = bz + oz
    if (i < 0 || j < 0 || k < 0 || i >= nx || j >= ny || k >= nz) continue
    const n = i + nx * (j + ny * k)
    out.fetches++
    const first = own[n * 4]
    const second = own[n * 4 + 1]
    const chain = first >> 5
    const other = second >> 5
    if (chain === noCode) continue
    const wx = ox ? fx : 1 - fx
    const wy = oy ? fy : 1 - fy
    const wz = oz ? fz : 1 - fz
    const near = wx * wy * wz
    // The nearness's slope along the cells' axes
    const sx = (ox ? 1 : -1) * wy * wz
    const sy = (oy ? 1 : -1) * wx * wz
    const sz = (oz ? 1 : -1) * wx * wy
    if (other !== noCode && pairOf(chain, other) === pair) {
      const wall = own[n * 4 + 3]
      wallSum += near * wall
      wallWeights += near
      wsx += sx * wall
      wsy += sy * wall
      wsz += sz * wall
      nsx += sx
      nsy += sy
      nsz += sz
    }
    if (near === 0) continue
    // A cell across a wall from the side gives the side's flesh beside the wall
    let jointA = first & 31
    let jointB = second & 31
    let weight = own[n * 4 + 2]
    if (chain !== side && other === side) {
      out.fetches++
      jointA = across[n * 4]
      jointB = across[n * 4 + 1]
      weight = across[n * 4 + 2]
    }
    const share = weight / 255
    for (let entry = 0; entry < 2; entry++) {
      const joint = entry === 0 ? jointA : jointB
      const part = entry === 0 ? share : 1 - share
      if (near * part <= 0) continue
      let slot = 0
      while (slot < slots && slotJoint[slot] !== joint) slot++
      if (slot === slots) {
        if (slots === gatherSlots) continue
        slotJoint[slot] = joint
        slotShare[slot] = 0
        slotSlope[slot * 3] = 0
        slotSlope[slot * 3 + 1] = 0
        slotSlope[slot * 3 + 2] = 0
        slots++
      }
      slotShare[slot] += near * part
      slotSlope[slot * 3] += sx * part
      slotSlope[slot * 3 + 1] += sy * part
      slotSlope[slot * 3 + 2] += sz * part
    }
    total += near
  }
  out.found = total > 0 && slots > 0
  if (!out.found) return false

  // The greatest few, the first met first among equals, as a stable sort by share keeps them
  let count = 0
  if (slots <= mostJoints) {
    for (let slot = 0; slot < slots; slot++) keptSlot[count++] = slot
  } else {
    let taken = 0
    for (let pick = 0; pick < mostJoints; pick++) {
      let best = -1
      for (let slot = 0; slot < slots; slot++) {
        if ((taken >> slot) & 1) continue
        if (best < 0 || slotShare[slot] > slotShare[best]) best = slot
      }
      taken |= 1 << best
    }
    for (let slot = 0; slot < slots; slot++) if ((taken >> slot) & 1) keptSlot[count++] = slot
  }
  let whole = 0
  for (let n = 0; n < count; n++) whole += slotShare[keptSlot[n]]
  out.count = count
  let still = true
  const { matrices } = pose
  let px = 0
  let py = 0
  let pz = 0
  for (let n = 0; n < count; n++) {
    const joint = slotJoint[keptSlot[n]]
    out.joints[n] = joint
    out.weights[n] = slotShare[keptSlot[n]] / whole
    if (!((pose.still >> joint) & 1)) still = false
    moveBy(matrices, joint, rest.x, rest.y, rest.z, moved, n * 3)
    px += out.weights[n] * moved[n * 3]
    py += out.weights[n] * moved[n * 3 + 1]
    pz += out.weights[n] * moved[n * 3 + 2]
  }
  out.still = still
  out.posed.set(px, py, pz)

  // The slope: each joint's turn by its share, and each joint's image of the point less the blend's, times the slope
  // of its share, which the cells' axes give and the mapping to them turns into the scene's
  const t = cells.toCell.elements
  const { slope, turn } = out
  slope.fill(0)
  turn.fill(0)
  for (let n = 0; n < count; n++) {
    const slot = keptSlot[n]
    const m = slotJoint[slot] * 16
    const w = out.weights[n]
    for (let row = 0; row < 3; row++) for (let column = 0; column < 3; column++) turn[row * 3 + column] += w * matrices[m + column * 4 + row]
    const sx = slotSlope[slot * 3]
    const sy = slotSlope[slot * 3 + 1]
    const sz = slotSlope[slot * 3 + 2]
    const ax = (t[0] * sx + t[1] * sy + t[2] * sz) / whole
    const ay = (t[4] * sx + t[5] * sy + t[6] * sz) / whole
    const az = (t[8] * sx + t[9] * sy + t[10] * sz) / whole
    const dx = moved[n * 3] - px
    const dy = moved[n * 3 + 1] - py
    const dz = moved[n * 3 + 2] - pz
    slope[0] += dx * ax
    slope[1] += dx * ay
    slope[2] += dx * az
    slope[3] += dy * ax
    slope[4] += dy * ay
    slope[5] += dy * az
    slope[6] += dz * ax
    slope[7] += dz * ay
    slope[8] += dz * az
  }
  for (let n = 0; n < 9; n++) slope[n] += turn[n]
  out.det = invert3(slope, out.inverse)

  // The side's measure of the wall, from the wall field among the cells that record the nearest's pair, and whether
  // the wall has parted: the far side's flesh beside the point, as the nearest cell skins it, its own where it is the
  // far side's, else the far side's beside it, which the nearest keeps for this, carried apart from the point
  out.walled = walled
  out.parted = false
  out.measureSlope.set(0, 0, 0)
  if (nearChain === noCode) out.measure = 0
  else if (nearOther === noCode) out.measure = nearChain === side ? 255 : 0
  else if (!walled) out.measure = 0
  else {
    const wall = wallWeights > 0 ? wallSum / wallWeights : own[nearestCell * 4 + 3]
    const gxw = wallWeights > 0 ? (wsx - wall * nsx) / wallWeights : 0
    const gyw = wallWeights > 0 ? (wsy - wall * nsy) / wallWeights : 0
    const gzw = wallWeights > 0 ? (wsz - wall * nsz) / wallWeights : 0
    // The field rises into the side of the pair whose chain comes first
    const sign = (nearChain === side ? side < nearOther : side < nearChain) ? 1 : -1
    out.measure = sign > 0 ? wall : 255 - wall
    out.measureSlope.set(sign * (t[0] * gxw + t[1] * gyw + t[2] * gzw), sign * (t[4] * gxw + t[5] * gyw + t[6] * gzw), sign * (t[8] * gxw + t[9] * gyw + t[10] * gzw))
    let jointA: number
    let jointB: number
    let weight: number
    if (nearChain !== side) {
      jointA = own[nearestCell * 4] & 31
      jointB = own[nearestCell * 4 + 1] & 31
      weight = own[nearestCell * 4 + 2]
    } else {
      out.fetches++
      jointA = across[nearestCell * 4]
      jointB = across[nearestCell * 4 + 1]
      weight = across[nearestCell * 4 + 2]
    }
    moveBy(matrices, jointA, rest.x, rest.y, rest.z, partnerMoved, 0)
    moveBy(matrices, jointB, rest.x, rest.y, rest.z, partnerMoved, 3)
    const share = weight / 255
    const qx = partnerMoved[0] * share + partnerMoved[3] * (1 - share)
    const qy = partnerMoved[1] * share + partnerMoved[4] * (1 - share)
    const qz = partnerMoved[2] * share + partnerMoved[5] * (1 - share)
    out.parted = Math.hypot(qx - px, qy - py, qz - pz) > partedBy
  }
  return true
}

// A 3 × 3 matrix's inverse, row by row, by its cofactors, nothing where it has none; and its determinant
function invert3(m: Float64Array, into: Float64Array) {
  const c00 = m[4] * m[8] - m[5] * m[7]
  const c01 = m[5] * m[6] - m[3] * m[8]
  const c02 = m[3] * m[7] - m[4] * m[6]
  const det = m[0] * c00 + m[1] * c01 + m[2] * c02
  if (Math.abs(det) < 1e-12) {
    into.fill(0)
    return det
  }
  const s = 1 / det
  into[0] = c00 * s
  into[1] = (m[2] * m[7] - m[1] * m[8]) * s
  into[2] = (m[1] * m[5] - m[2] * m[4]) * s
  into[3] = c01 * s
  into[4] = (m[0] * m[8] - m[2] * m[6]) * s
  into[5] = (m[2] * m[3] - m[0] * m[5]) * s
  into[6] = c02 * s
  into[7] = (m[1] * m[6] - m[0] * m[7]) * s
  into[8] = (m[0] * m[4] - m[1] * m[3]) * s
  return det
}

// An answer: the point of the scan last gathered, where its blend carries it, the inverse of its slope there and the
// joints' turns summed by their shares, and the point read, the one gathered or, where the blend moves nothing, the
// posed point; the side; the greatest joint; whether the nearest cell
// records a wall the side is party to and whether its two sides have parted there; whether the point is the side's to
// read, which it is unless the side's flesh has ended at a parted wall; the side's measure and its slope, for the
// reads about a hit; and whether every joint the point follows is still, so that the blend moves nothing there
export interface Answer {
  valid: boolean
  gathered: Vector3
  posed: Vector3
  inverse: Float64Array
  turn: Float64Array
  read: Vector3
  side: number
  joint: number
  walled: boolean
  parted: boolean
  owned: boolean
  measure: number
  measureSlope: Vector3
  still: boolean
}

export function createAnswer(): Answer {
  return {
    valid: false,
    gathered: new Vector3(),
    posed: new Vector3(),
    inverse: new Float64Array(9),
    turn: new Float64Array(9),
    read: new Vector3(),
    side: 0,
    joint: 0,
    walled: false,
    parted: false,
    owned: false,
    measure: 0,
    measureSlope: new Vector3(),
    still: false,
  }
}

export function copyAnswer(from: Answer, to: Answer) {
  to.valid = from.valid
  to.gathered.copy(from.gathered)
  to.posed.copy(from.posed)
  to.inverse.set(from.inverse)
  to.turn.set(from.turn)
  to.read.copy(from.read)
  to.side = from.side
  to.joint = from.joint
  to.walled = from.walled
  to.parted = from.parted
  to.owned = from.owned
  to.measure = from.measure
  to.measureSlope.copy(from.measureSlope)
  to.still = from.still
}

const gathered = createGathered()
const step = new Vector3()
const residual = new Vector3()
const at = new Vector3()

// The inverse slope's step from a point toward the posed one, held to a length
function stepToward(inverse: Float64Array, toward: Vector3, longest: number, into: Vector3) {
  into.set(
    inverse[0] * toward.x + inverse[1] * toward.y + inverse[2] * toward.z,
    inverse[3] * toward.x + inverse[4] * toward.y + inverse[5] * toward.z,
    inverse[6] * toward.x + inverse[7] * toward.y + inverse[8] * toward.z,
  )
  const length = into.length()
  if (length > longest) into.multiplyScalar(longest / length)
  return into
}

// A surface's way out, in the scan, carried out to the posed scene by an answer's turns: each joint's turn of it summed
// by the joints' shares and made a unit again, which is how the surface's skinning carries a vertex's normal, so the
// traced skin is lit as the skinned one is. The blend's whole slope would carry it otherwise: that takes in how the
// shares change from place to place, which changes in steps from one rig cell to the next, and a skin lit by it shows
// the cells as straight-edged patches wherever a joint that has turned enters or leaves a cell's two. Left as it is
// where the turns make nothing of it
export function carryNormal(turn: Float64Array, normal: Vector3, into: Vector3) {
  into.set(
    turn[0] * normal.x + turn[1] * normal.y + turn[2] * normal.z,
    turn[3] * normal.x + turn[4] * normal.y + turn[5] * normal.z,
    turn[6] * normal.x + turn[7] * normal.y + turn[8] * normal.z,
  )
  const length = into.length()
  return length > 1e-6 ? into.divideScalar(length) : into.copy(normal)
}

// Newton's steps from a start toward the point of the scan a side's blend carries onto a posed point, at most so many
// gathers; the answer where one comes within the tolerance, of the side the flesh it ends in is of. Two things turn
// the steps from Newton's own. Flesh foreign to the side is gathered again as the chain's it is: read as the side's,
// the cells about it that do record a wall to the side would give the side's joints for flesh that isn't the side's, a
// blend of two parts of the body that no flesh follows, and where an arm is raised from the chest such a blend lays a
// sheet of flesh across the gap between them. And where the blend has folded the flesh over itself the slope is turned
// inside out, and Newton's step leads back to the fold it came from: turned about, it goes on through the folded
// stretch to the flesh beyond, which is where a ray that has followed the flesh up to a fold must look for it next.
// The fetches made are added to the count given, and where it stops short the point it would go on from is left in
// resume with its side, and none where its last gather found no flesh
export function solve(
  cells: BlendCells,
  pose: BlendPose,
  posed: Vector3,
  start: Vector3,
  startSide: number,
  gathers: number,
  out: Answer,
  counts: { fetches: number },
  resume?: { valid: boolean; point: Vector3; side: number },
): boolean {
  at.copy(start)
  out.valid = false
  if (resume) resume.valid = false
  let side = startSide
  for (let n = 0; n < gathers; n++) {
    gathered.fetches = 0
    const found = gather(cells, pose, at, side, gathered)
    counts.fetches += gathered.fetches
    if (!found) return false
    if (gathered.foreign) {
      side = gathered.nearChain
      continue
    }
    residual.copy(posed).sub(gathered.posed)
    const miss = residual.length()
    // Within the finer tolerance, or within the coarser where the budget is spent and no start follows
    if (miss < refineTolerance || (miss < blendTolerance && n === gathers - 1 && !resume)) {
      settleAnswer(posed, side, out)
      return true
    }
    stepToward(gathered.inverse, residual, cells.cellStep, step)
    if (gathered.det < 0) step.negate()
    at.add(step)
  }
  if (resume) {
    resume.valid = true
    resume.point.copy(at)
    resume.side = side
  }
  return false
}

// The answer at the point last gathered
function settleAnswer(posed: Vector3, side: number, out: Answer) {
  out.valid = true
  out.gathered.copy(at)
  out.posed.copy(gathered.posed)
  out.inverse.set(gathered.inverse)
  out.turn.set(gathered.turn)
  // Read where the last gather was, which it found the blend carries to within the tolerance, since a step further,
  // where the slope changes from cell to cell, can carry it further off; and where the blend moves nothing, at the
  // posed point itself, so that the scan's pose reads just where Motion none does
  if (gathered.still) out.read.copy(posed)
  else out.read.copy(at)
  out.side = side
  let greatest = 0
  for (let n = 1; n < gathered.count; n++) if (gathered.weights[n] > gathered.weights[greatest]) greatest = n
  out.joint = gathered.joints[greatest]
  out.measure = gathered.measure
  out.measureSlope.copy(gathered.measureSlope)
  out.walled = gathered.walled
  out.parted = gathered.parted
  out.owned = !gathered.parted || gathered.measure >= wallMiddle
  out.still = gathered.still
}

// The lattice of the inverse for a pose: over the posed bounds, its cells' size along x, y and z, and in each cell two
// seeds, each the index of a cell of the scan the pose carries within a cell and a half of it, plus one, or 0 for none:
// the one carried nearest the lattice cell's centre, and the nearest of a chain other than that one's
export interface Lattice {
  min: [number, number, number]
  spacing: [number, number, number]
  first: Int32Array
  second: Int32Array
  // How far each kept seed lies from its lattice cell's centre, squared, and the first's chain, while baking
  firstDistance: Float32Array
  secondDistance: Float32Array
  firstChain: Uint8Array
  secondChain: Uint8Array
}

export const latticeCount = latticeSize[0] * latticeSize[1] * latticeSize[2]

export function createLattice(): Lattice {
  return {
    min: [0, 0, 0],
    spacing: [1, 1, 1],
    first: new Int32Array(latticeCount),
    second: new Int32Array(latticeCount),
    firstDistance: new Float32Array(latticeCount),
    secondDistance: new Float32Array(latticeCount),
    firstChain: new Uint8Array(latticeCount),
    secondChain: new Uint8Array(latticeCount),
  }
}

// The scan's cells the lattice is baked from, with their centres in the scene, their chain and their own two joints and
// share, found once for a binding: those of the body within its bounds, about the origin, as the function given tells
// the body from the air, since a start is sought only where a step may be in the body, and a seed in the air beside it
// would send the read looking where nothing is
export interface LatticeSources {
  cells: Int32Array
  centres: Float32Array
  // Where the pose last baked carried each, which the bake's second pass reads back
  posed: Float32Array
  chains: Uint8Array
  jointA: Uint8Array
  jointB: Uint8Array
  shares: Float32Array
}

export function latticeSources(file: RigFile, cells: Pick<BlendCells, 'fromCell'>, half: Triple, isBody: (centre: Vector3) => boolean): LatticeSources {
  const [nx, ny, nz] = file.size
  const kept: number[] = []
  const centres: number[] = []
  const centre = new Vector3()
  for (let k = 0; k < nz; k += latticeStride) {
    for (let j = 0; j < ny; j += latticeStride) {
      for (let i = 0; i < nx; i += latticeStride) {
        const n = i + nx * (j + ny * k)
        if (file.cells.chain[n] === noChain) continue
        centre.set(i, j, k).applyMatrix4(cells.fromCell)
        if (Math.abs(centre.x) > half[0] || Math.abs(centre.y) > half[1] || Math.abs(centre.z) > half[2] || !isBody(centre)) continue
        kept.push(n)
        centres.push(centre.x, centre.y, centre.z)
      }
    }
  }
  const sources: LatticeSources = {
    cells: Int32Array.from(kept),
    centres: Float32Array.from(centres),
    posed: new Float32Array(centres.length),
    chains: new Uint8Array(kept.length),
    jointA: new Uint8Array(kept.length),
    jointB: new Uint8Array(kept.length),
    shares: new Float32Array(kept.length),
  }
  kept.forEach((n, m) => {
    sources.chains[m] = file.cells.chain[n]
    sources.jointA[m] = file.cells.jointA[n]
    sources.jointB[m] = file.cells.jointB[n]
    sources.shares[m] = file.cells.weight[n] / 255
  })
  return sources
}

// The posed bounds for a blended read, grown from the rigid ones (settleFrames in posedRays.ts) to hold every source
// cell as the blend carries it, and each joint's box in its own frame: the rigid one, grown to hold every source cell
// whose first joint it is as the blend carries it and the joint takes it back, so that a ray taken into the joint's
// frame and tested against it meets every point the joint's flesh lies at, as jointMask meets the rigid ones. Each grows
// by what may lie between the sources too. Nothing grows where nothing moves, so at the scan's pose both are the rigid
// ones
export interface BlendFrames {
  bounds: Box
  boxes: Box[]
}

export function createBlendFrames(): BlendFrames {
  const box = (): Box => ({ min: [0, 0, 0], max: [0, 0, 0] })
  return { bounds: box(), boxes: Array.from({ length: jointCount }, box) }
}

const carried = new Float64Array(9)

// Bakes the lattice for a pose and settles the blended frames from the rigid ones. It makes nothing, since it runs
// every frame a motion moves
export function bakeLattice(lattice: Lattice, frames: BlendFrames, rigid: JointFrames, sources: LatticeSources, pose: BlendPose, cellStep: number) {
  const { matrices, inverses } = pose
  const { bounds, boxes } = frames
  for (let axis = 0; axis < 3; axis++) {
    bounds.min[axis] = rigid.bounds.min[axis]
    bounds.max[axis] = rigid.bounds.max[axis]
  }
  for (let joint = 0; joint < jointCount; joint++) {
    for (let axis = 0; axis < 3; axis++) {
      boxes[joint].min[axis] = rigid.boxes[joint].min[axis]
      boxes[joint].max[axis] = rigid.boxes[joint].max[axis]
    }
  }
  // Between the sources, a point may lie half a source's diagonal from the nearest, which the blend may carry about
  // twice as far again where it stretches the flesh most; and a point's greatest joint may own the cell beside its own
  const between = latticeStride * cellStep * Math.sqrt(3) + cellStep * Math.sqrt(3)
  const count = sources.cells.length
  const { centres, chains, jointA, jointB, shares } = sources
  for (let m = 0; m < count; m++) {
    const x = centres[m * 3]
    const y = centres[m * 3 + 1]
    const z = centres[m * 3 + 2]
    moveBy(matrices, jointA[m], x, y, z, carried, 0)
    moveBy(matrices, jointB[m], x, y, z, carried, 3)
    const w = shares[m]
    const px = carried[0] * w + carried[3] * (1 - w)
    const py = carried[1] * w + carried[4] * (1 - w)
    const pz = carried[2] * w + carried[5] * (1 - w)
    sources.posed[m * 3] = px
    sources.posed[m * 3 + 1] = py
    sources.posed[m * 3 + 2] = pz
    if (Math.abs(px - x) <= movedBy && Math.abs(py - y) <= movedBy && Math.abs(pz - z) <= movedBy) continue
    bounds.min[0] = Math.min(bounds.min[0], px - between)
    bounds.min[1] = Math.min(bounds.min[1], py - between)
    bounds.min[2] = Math.min(bounds.min[2], pz - between)
    bounds.max[0] = Math.max(bounds.max[0], px + between)
    bounds.max[1] = Math.max(bounds.max[1], py + between)
    bounds.max[2] = Math.max(bounds.max[2], pz + between)
    // Where the first joint takes the posed point back, in its frame
    moveBy(inverses, jointA[m], px, py, pz, carried, 6)
    const box = boxes[jointA[m]]
    for (let axis = 0; axis < 3; axis++) {
      box.min[axis] = Math.min(box.min[axis], carried[6 + axis] - between)
      box.max[axis] = Math.max(box.max[axis], carried[6 + axis] + between)
    }
  }
  // Then the lattice over the bounds
  for (let axis = 0; axis < 3; axis++) {
    lattice.min[axis] = bounds.min[axis]
    lattice.spacing[axis] = Math.max((bounds.max[axis] - bounds.min[axis]) / latticeSize[axis], leastLatticeCell)
  }
  lattice.first.fill(0)
  lattice.second.fill(0)
  lattice.firstDistance.fill(Infinity)
  lattice.secondDistance.fill(Infinity)
  const [lx, ly, lz] = latticeSize
  const [sx, sy, sz] = lattice.spacing
  const [mx, my, mz] = lattice.min
  const { posed } = sources
  for (let m = 0; m < count; m++) {
    const ux = (posed[m * 3] - mx) / sx
    const uy = (posed[m * 3 + 1] - my) / sy
    const uz = (posed[m * 3 + 2] - mz) / sz
    const chain = chains[m]
    const seed = sources.cells[m] + 1
    // Offered to the lattice cell it lies in and the 26 about it, so that every lattice cell the body reaches into, at
    // its edge too and where the pose stretches it most, as at an armpit with the arm raised, has a seed within about a
    // cell of it
    const bi = Math.floor(ux) - 1
    const bj = Math.floor(uy) - 1
    const bk = Math.floor(uz) - 1
    for (let near = 0; near < 27; near++) {
      const i = bi + (near % 3)
      const j = bj + (Math.floor(near / 3) % 3)
      const k = bk + Math.floor(near / 9)
      if (i < 0 || j < 0 || k < 0 || i >= lx || j >= ly || k >= lz) continue
      const t = i + lx * (j + ly * k)
      const d = (ux - i - 0.5) ** 2 + (uy - j - 0.5) ** 2 + (uz - k - 0.5) ** 2
      if (d < lattice.firstDistance[t]) {
        // The first seed taken over by one of another chain stays on as the second, the nearest of a chain other
        // than the new first's that has been met
        if (lattice.first[t] !== 0 && lattice.firstChain[t] !== chain) {
          lattice.second[t] = lattice.first[t]
          lattice.secondDistance[t] = lattice.firstDistance[t]
          lattice.secondChain[t] = lattice.firstChain[t]
        } else if (lattice.second[t] !== 0 && lattice.secondChain[t] === chain) {
          lattice.second[t] = 0
          lattice.secondDistance[t] = Infinity
        }
        lattice.first[t] = seed
        lattice.firstDistance[t] = d
        lattice.firstChain[t] = chain
      } else if (chain !== lattice.firstChain[t] && d < lattice.secondDistance[t]) {
        lattice.second[t] = seed
        lattice.secondDistance[t] = d
        lattice.secondChain[t] = chain
      }
    }
  }
}

// The lattice cell a posed point lies in, or −1 outside the lattice
export function latticeCell(lattice: Lattice, point: Vector3): number {
  const [lx, ly, lz] = latticeSize
  const i = Math.floor((point.x - lattice.min[0]) / lattice.spacing[0])
  const j = Math.floor((point.y - lattice.min[1]) / lattice.spacing[1])
  const k = Math.floor((point.z - lattice.min[2]) / lattice.spacing[2])
  if (i < 0 || j < 0 || k < 0 || i >= lx || j >= ly || k >= lz) return -1
  return i + lx * (j + ly * k)
}

// A ray's blended reads, one step after another: the answer the last step kept, which the next starts from, and the
// last step's point; the fetches made so far; and of the starts carried on from the last step, how many, their fetches
// in all and the most one made
export interface BlendedRay {
  track: Answer
  lastPoint: Vector3
  fetches: number
  warmStarts: number
  warmFetches: number
  warmMost: number
}

export function createBlendedRay(): BlendedRay {
  return { track: createAnswer(), lastPoint: new Vector3(), fetches: 0, warmStarts: 0, warmFetches: 0, warmMost: 0 }
}

const tried = createAnswer()
const kept = createAnswer()
const startPoint = new Vector3()
const counted = { fetches: 0 }
const resumed = { valid: false, point: new Vector3(), side: 0 }

// What a step of a ray reads at a posed point: the answer whose side it is and whose coverage, read by the function
// given at its point, is the greatest, or none, into out. The step first carries on from the last step's answer, and
// that's read where it's its side's and in the body; where that start stops short, it goes on from there, as the side
// it stopped as, some gathers more; and otherwise each of the lattice's two seeds, of a side other than that answer's,
// is solved for, and the answer that's its side's with the most coverage is read
export function readStep(
  cells: BlendCells,
  pose: BlendPose,
  lattice: Lattice,
  ray: BlendedRay,
  posed: Vector3,
  coverageAt: (rest: Vector3) => number,
  out: Answer,
): boolean {
  const { track } = ray
  // Where no joint has moved, as at the scan's pose, every point is where the scan holds it, and is read there
  if (movesNothing(pose)) {
    track.valid = false
    out.valid = true
    out.read.copy(posed)
    out.gathered.copy(posed)
    out.posed.copy(posed)
    out.inverse.set([1, 0, 0, 0, 1, 0, 0, 0, 1])
    out.turn.set([1, 0, 0, 0, 1, 0, 0, 0, 1])
    out.side = 0
    out.joint = 0
    out.walled = false
    out.parted = false
    out.owned = true
    out.measure = 255
    out.measureSlope.set(0, 0, 0)
    out.still = true
    return true
  }
  let best = -1
  kept.valid = false
  // The side of the answer carried on, which a seed of the same side would find again
  let carriedSide = -1
  let carriedOn = false
  const consider = (side: number, fromSeed: boolean) => {
    if (!carriedOn) {
      carriedOn = true
      copyAnswer(tried, track)
    }
    if (!fromSeed) carriedSide = side
    if (!tried.owned) return
    const coverage = coverageAt(tried.read)
    if (coverage > best) {
      best = coverage
      copyAnswer(tried, kept)
      copyAnswer(tried, track)
    }
  }
  if (track.valid) {
    // From the point the last step read, by the slope there, as far as this step's point lies from the last one's:
    // the shader keeps no more of the last answer than that
    counted.fetches = 0
    residual.copy(posed).sub(ray.lastPoint)
    startPoint.copy(track.read).add(stepToward(track.inverse, residual, cells.cellStep, step))
    const found = solve(cells, pose, posed, startPoint, track.side, warmGathers, tried, counted, resumed)
    ray.fetches += counted.fetches
    ray.warmStarts++
    ray.warmFetches += counted.fetches
    if (counted.fetches > ray.warmMost) ray.warmMost = counted.fetches
    if (found) consider(tried.side, false)
    else if (resumed.valid) {
      counted.fetches = 0
      startPoint.copy(resumed.point)
      const goneOn = solve(cells, pose, posed, startPoint, resumed.side, resumedGathers, tried, counted)
      ray.fetches += counted.fetches
      if (goneOn) consider(tried.side, false)
    }
  }
  // Each seed is tried only while no answer yet read is the body
  const index = latticeCell(lattice, posed)
  if (index >= 0) {
    for (let layer = 0; layer < 2; layer++) {
      if (best >= bodyShare) break
      ray.fetches++
      const seed = (layer === 0 ? lattice.first : lattice.second)[index] - 1
      if (seed < 0) continue
      ray.fetches++
      const side = cells.own[seed * 4] >> 5
      if (side === carriedSide) continue
      const [nx, ny] = cells.size
      startPoint.set(seed % nx, Math.floor(seed / nx) % ny, Math.floor(seed / (nx * ny))).applyMatrix4(cells.fromCell)
      counted.fetches = 0
      const found = solve(cells, pose, posed, startPoint, side, coldGathers, tried, counted)
      ray.fetches += counted.fetches
      if (found) consider(tried.side, true)
    }
  }
  if (!carriedOn) track.valid = false
  ray.lastPoint.copy(posed)
  if (!kept.valid) {
    out.valid = false
    return false
  }
  copyAnswer(kept, out)
  return true
}

// The coverage from which a point is the body's, as the skin's isolevel, at which a step's answer needs no other
const bodyShare = 128 / 255

// Each cut's planes summed about a point of the scan, as the shaders sum them apart from the gather, after a step's
// read: the eight rig cells about it give its side's joints their shares, the side's skinning across a wall as the
// gather takes it, and each joint's plane of each cut counts by its share, cut after cut, four numbers each, into out.
// Every joint met counts, and not only the four greatest a gather keeps where more are met, which about one cube in
// two thousand is. Summed in the gather, through its loops, they made a frame of the volume and of the raytrace twice
// as slow on the GPU this was measured on, cut or not. False, and out nothing, where no cell about the point has flesh
export function heldCutsNear(cells: BlendCells, held: HeldPlanes, rest: Vector3, side: number, out: Float64Array): boolean {
  out.fill(0)
  const [nx, ny, nz] = cells.size
  const { own, across } = cells
  cell.copy(rest).applyMatrix4(cells.toCell)
  const gx = cell.x - 0.5
  const gy = cell.y - 0.5
  const gz = cell.z - 0.5
  const bx = Math.floor(gx)
  const by = Math.floor(gy)
  const bz = Math.floor(gz)
  let total = 0
  for (let corner = 0; corner < 8; corner++) {
    const ox = corner & 1
    const oy = (corner >> 1) & 1
    const oz = (corner >> 2) & 1
    const i = bx + ox
    const j = by + oy
    const k = bz + oz
    if (i < 0 || j < 0 || k < 0 || i >= nx || j >= ny || k >= nz) continue
    const n = i + nx * (j + ny * k)
    const first = own[n * 4]
    const second = own[n * 4 + 1]
    const chain = first >> 5
    if (chain === noCode) continue
    const near = (ox ? gx - bx : 1 - (gx - bx)) * (oy ? gy - by : 1 - (gy - by)) * (oz ? gz - bz : 1 - (gz - bz))
    let jointA = first & 31
    let jointB = second & 31
    let weight = own[n * 4 + 2]
    if (chain !== side && second >> 5 === side) {
      jointA = across[n * 4]
      jointB = across[n * 4 + 1]
      weight = across[n * 4 + 2]
    }
    const share = weight / 255
    total += near
    for (let entry = 0; entry < 2; entry++) {
      const portion = near * (entry === 0 ? share : 1 - share)
      if (portion <= 0) continue
      const joint = entry === 0 ? jointA : jointB
      for (let c = 0; c < cutCount; c++) {
        const from = (c * jointCount + joint) * planeStride
        for (let q = 0; q < planeStride; q++) out[c * planeStride + q] += portion * held.planes[from + q]
      }
    }
  }
  if (total <= 0) return false
  for (let q = 0; q < out.length; q++) out[q] /= total
  return true
}

// A distance, in millimetres, farther than any point of a body lies from anything, for a cut that isn't open
const farFromCuts = 1e6
// Each cut's axis in the box, in cutPlanes' order: Axial runs across y, Coronal across z and Sagittal across x
const cutAxes = [1, 2, 0] as const
const cutInside = [0, 0, 0]

// How far a point of the scan near an answer lies inside the cuts that are open, in millimetres, the least over them,
// a very great distance while none is, and the way out of the body through the nearest, in the scan, into outward. A
// cut placed in the scan's pose is measured from its face of the box the test leaves, and leads out along its axis:
// to the right through Sagittal's, up through Axial's and forward through Coronal's. One placed in another pose is
// measured by its planes as heldCutsNear sums them about the point read, and leads out against that plane's normal.
// Ties go to Sagittal, then Axial
export function cutField(cuts: ArrayLike<number>, test: CutTest, rest: Vector3, outward: Vector3): number {
  cutInside[0] = test.open[0] ? rest.x - test.min[0] : farFromCuts
  cutInside[1] = test.open[1] ? test.max[1] - rest.y : farFromCuts
  cutInside[2] = test.open[2] ? test.max[2] - rest.z : farFromCuts
  for (let cut = 0; cut < cutCount; cut++) {
    if (!((test.bent >> cut) & 1)) continue
    const p = cut * planeStride
    cutInside[cutAxes[cut]] = cuts[p] * rest.x + cuts[p + 1] * rest.y + cuts[p + 2] * rest.z + cuts[p + 3]
  }
  const [x, y, z] = cutInside
  const axis = x <= y && x <= z ? 0 : y <= z ? 1 : 2
  const cut = cutAxes.indexOf(axis)
  if ((test.bent >> cut) & 1) {
    const p = cut * planeStride
    outward.set(-cuts[p], -cuts[p + 1], -cuts[p + 2])
    const length = outward.length()
    if (length > 1e-6) outward.divideScalar(length)
  } else outward.set(axis === 0 ? -1 : 0, axis === 1 ? 1 : 0, axis === 2 ? 1 : 0)
  return Math.min(x, y, z)
}

const jointOrigin = new Vector3()
const jointDirection = new Vector3()

// The stretch of a ray a blended read may find flesh on: from where it first crosses any joint's blended box, taken
// into the joint's frame, to where it last leaves one, as jointMask in posedRays.ts finds it for the rigid boxes; from
// above to below where it crosses none. The cuts act on the scan, where these boxes aren't, so they take no part. Where
// no joint has moved, and no cut is placed in another pose, it's the whole ray, since every point is read where it
// lies, as Motion none reads it, and some of the body's coverage lies beyond every joint's box, where the rig's reach
// ends
export function blendedStretch(rigid: JointFrames, frames: BlendFrames, pose: BlendPose, origin: Vector3, direction: Vector3, tEnter: number, tExit: number) {
  if (movesNothing(pose)) return { from: tEnter, to: tExit }
  let from = Infinity
  let to = -Infinity
  for (let joint = 0; joint < jointCount; joint++) {
    if (!((rigid.present >> joint) & 1)) continue
    const inverse = rigid.inverses[joint]
    jointOrigin.copy(origin).applyMatrix4(inverse)
    jointDirection.copy(direction).transformDirection(inverse)
    const crossing = slab(jointOrigin, jointDirection, frames.boxes[joint].min, frames.boxes[joint].max)
    const enter = Math.max(crossing.tEnter, tEnter)
    const exit = Math.min(crossing.tExit, tExit)
    if (exit < enter) continue
    from = Math.min(from, enter)
    to = Math.max(to, exit)
  }
  return { from, to }
}

// A step's read as the trace keeps it for the reads about a crossing: where in the scan it read, the blend's slope's
// inverse there, the step's own point, its side's wall, and whether the blend moves nothing there
interface SkinFrame {
  found: boolean
  read: Vector3
  inverse: Float64Array
  posed: Vector3
  parted: boolean
  measure: number
  measureSlope: Vector3
  still: boolean
}

const createSkinFrame = (): SkinFrame => ({
  found: false,
  read: new Vector3(),
  inverse: new Float64Array(9),
  posed: new Vector3(),
  parted: false,
  measure: 0,
  measureSlope: new Vector3(),
  still: false,
})

// A surface the trace lays: how far along the ray, whether the ray enters the skin there, and how solidly the skin
// stands, from 0 to 1, which is the share of a layer it's laid as
export interface SkinHit {
  distance: number
  entering: boolean
  standing: number
}

const stepFrame = createSkinFrame()
const frameBefore = createSkinFrame()
const stepAnswer = createAnswer()
const stepPoint = new Vector3()
const fromFrame = new Vector3()
const nearRest = new Vector3()

// The skin's field at a point of the scan as a frame's side holds it, at or above zero inside: the coverage over the
// body decision, or, where the side's wall has parted, the lesser of the coverage and the wall read as one, by the
// frame's measure carried to the point
function skinField(frame: SkinFrame, rest: Vector3, voxel: number, coverageAt: (rest: Vector3) => number) {
  const coverage = coverageAt(rest)
  if (!frame.parted) return coverage - bodyShare
  const slope = frame.measureSlope
  const measure = frame.measure + slope.x * (rest.x - frame.read.x) + slope.y * (rest.y - frame.read.y) + slope.z * (rest.z - frame.read.z)
  return Math.min(coverage, wallCoverage(measure, voxel)) - bodyShare
}

const eased = (value: number) => {
  const share = Math.min(Math.max(value / skinStanding, 0), 1)
  return share * share * (3 - 2 * share)
}

// The raytrace's walk of the skin along a posed ray, as its shader makes it through the blended read
// (src/render/styles/raytrace/trace.ts), for the skin alone and before the Layers are shared out. It steps from where
// the ray enters the posed bounds to where it leaves them, at the step given and at bodyStride of it wherever the
// skin could lie within one, and reads each step's point on the stretch the read may find flesh on. A step's read is
// kept as its frame, and the ray about it is taken into the scan in a straight line by the frame's slope: so a
// crossing is halved in the frame of whichever end of the step is inside the skin, and counts by how far the skin's
// field has stood on the side the ray comes from and comes to stand within the look ahead.
//
// A step at which the read finds nothing reads as outside the skin. Where the ray was inside, that makes a way out,
// and it's held, not laid: about a fold the read loses the flesh for a step here and there inside the body, and a
// way out laid there, with the way in a step on, is two layers of skin inside the flesh, each in full, since the
// field of the frame before, carried ahead by a slope that's wild at a fold, nearly always leaves the body within
// the look, and the step of nothing reads as air stood in full. The held way out is laid once a step finds air, and
// at the ray's end; where the next step to find anything finds flesh, both count by how far that step's own field
// stands outside behind the way in, as far back as the way out: in full across a gap in the flesh, and not at all
// where the flesh goes on unbroken. Measured on the male in arms out, close by his shoulders, against a search of
// every side from every joint and every seed about, with the skin as glass lays it: 1.9 to 2.2 % of the layers laid
// lay where the search has no surface, and 1.2 to 1.5 % with the way out held
export function traceSkin(
  cells: BlendCells,
  pose: BlendPose,
  lattice: Lattice,
  ray: BlendedRay,
  origin: Vector3,
  direction: Vector3,
  bounds: { enter: number; exit: number },
  stretch: { from: number; to: number },
  stepLength: number,
  voxel: number,
  coverageAt: (rest: Vector3) => number,
  hits: SkinHit[],
) {
  hits.length = 0
  // The skin's field at a distance along the ray, as a frame takes the ray into the scan
  const fieldAlong = (frame: SkinFrame, distance: number) => {
    fromFrame.copy(origin).addScaledVector(direction, distance)
    if (frame.still) return skinField(frame, fromFrame, voxel, coverageAt)
    fromFrame.sub(frame.posed)
    const m = frame.inverse
    nearRest.set(
      frame.read.x + m[0] * fromFrame.x + m[1] * fromFrame.y + m[2] * fromFrame.z,
      frame.read.y + m[3] * fromFrame.x + m[4] * fromFrame.y + m[5] * fromFrame.z,
      frame.read.z + m[6] * fromFrame.x + m[7] * fromFrame.y + m[8] * fromFrame.z,
    )
    return skinField(frame, nearRest, voxel, coverageAt)
  }
  // Where a frame's field crosses zero within a step, by halving, judged against the side the step began on, as the
  // shader's halving is: where the field doesn't cross there, it closes on the end the field disagrees at
  const crossingOf = (frame: SkinFrame, before: number, after: number, insideBefore: boolean) => {
    let low = before
    let high = after
    for (let n = 0; n < bisectionSteps; n++) {
      const mid = (low + high) / 2
      if (fieldAlong(frame, mid) >= 0 === insideBefore) low = mid
      else high = mid
    }
    return (low + high) / 2
  }
  // How far a frame's field comes to stand on one side of a crossing within the look, ahead of it or behind and then
  // no further back than a floor
  const standsBy = (frame: SkinFrame, crossing: number, side: number, way: number, floor: number) => {
    let far = 0
    for (let look = 1; look <= skinLook * looksPerVoxel && far < skinStanding; look++) {
      const distance = crossing + (way * voxel * look) / looksPerVoxel
      if (distance < floor) break
      far = Math.max(far, fieldAlong(frame, distance) * side)
    }
    return far
  }
  const end = Math.min(bounds.exit, stretch.to)
  let distance = bounds.enter
  let first = true
  let value = -bodyShare
  let inside = false
  let stood = skinStanding
  let held: SkinHit | null = null
  frameBefore.found = false
  while (distance <= end && (first || distance < end)) {
    const nearSkin = value + bodyShare > leastTexel && value + bodyShare < wholeTexel
    const stride = first ? 0 : nearSkin ? stepLength * bodyStride : stepLength
    const next = Math.min(distance + stride, bounds.exit)
    stepPoint.copy(origin).addScaledVector(direction, next)
    const found = next >= stretch.from && readStep(cells, pose, lattice, ray, stepPoint, coverageAt, stepAnswer)
    stepFrame.found = found
    if (found) {
      stepFrame.read.copy(stepAnswer.read)
      stepFrame.inverse.set(stepAnswer.inverse)
      stepFrame.posed.copy(stepPoint)
      stepFrame.parted = stepAnswer.parted
      stepFrame.measure = stepAnswer.measure
      stepFrame.measureSlope.copy(stepAnswer.measureSlope)
      stepFrame.still = stepAnswer.still
    }
    value = found ? skinField(stepFrame, stepFrame.read, voxel, coverageAt) : -bodyShare
    const nextInside = value >= 0
    // Air found: the way out held was one
    if (held && found && !nextInside) {
      hits.push(held)
      held = null
    }
    const crossed = !first && nextInside !== inside
    if (first) {
      // A ray that starts inside the body meets it at once, on the near plane
      if (nextInside) hits.push({ distance: next, entering: true, standing: 1 })
    } else if (crossed) {
      const frame = inside ? frameBefore : stepFrame
      const crossing = crossingOf(frame, distance, next, inside)
      if (held) {
        // Flesh found again: the way out held and this way in count by the air this step's field holds between them
        const behind = standsBy(frame, crossing, -1, -1, held.distance)
        held.standing *= eased(behind)
        hits.push(held)
        held = null
        stood = behind
      }
      const ahead = standsBy(frame, crossing, inside ? -1 : 1, 1, -Infinity)
      const hit = { distance: crossing, entering: !inside, standing: eased(Math.min(stood, ahead)) }
      if (inside && !found) held = hit
      else hits.push(hit)
    }
    stood = crossed ? Math.abs(value) : Math.max(stood, Math.abs(value))
    distance = next
    inside = nextInside
    const swap = frameBefore.read
    frameBefore.found = stepFrame.found
    frameBefore.read = stepFrame.read
    stepFrame.read = swap
    frameBefore.inverse.set(stepFrame.inverse)
    frameBefore.posed.copy(stepPoint)
    frameBefore.parted = stepFrame.parted
    frameBefore.measure = stepFrame.measure
    frameBefore.measureSlope.copy(stepFrame.measureSlope)
    frameBefore.still = stepFrame.still
    first = false
  }
  if (held) hits.push(held)
}

// The lattice as the shader fetches it: a texture of latticeSize[0] × latticeSize[1] × twice latticeSize[2] texels,
// the first seeds in the lower half along z and the second in the upper, each seed as its cell's i, j and k, k's low
// eight bits in the third byte and its high bits plus one in the fourth, which is 0 where there's no seed
export const latticeTexels = latticeCount * 2 * 4

export function packLattice(lattice: Lattice, size: Triple, into: Uint8Array) {
  const [nx, ny] = size
  for (let layer = 0; layer < 2; layer++) {
    const seeds = layer === 0 ? lattice.first : lattice.second
    const offset = layer * latticeCount * 4
    for (let t = 0; t < latticeCount; t++) {
      const texel = offset + t * 4
      const seed = seeds[t] - 1
      if (seed < 0) {
        into[texel] = 0
        into[texel + 1] = 0
        into[texel + 2] = 0
        into[texel + 3] = 0
        continue
      }
      const i = seed % nx
      const j = Math.floor(seed / nx) % ny
      const k = Math.floor(seed / (nx * ny))
      into[texel] = i
      into[texel + 1] = j
      into[texel + 2] = k & 255
      into[texel + 3] = (k >> 8) + 1
    }
  }
}

// Whether the lattice's texels can name every cell of a rig file's grid
export const latticeHolds = (size: Triple) => size[0] <= 256 && size[1] <= 256 && size[2] < 254 * 256
