import { edgeTable, triTable } from 'three/addons/objects/MarchingCubes.js'
import { planeStride } from '../rig/cutPose.ts'
import type { Placement } from '../rig/pose.ts'
import { noChain } from '../rig/rigFile.ts'
import { chainsOnGrid, sideMeasure, type RigGridCells, type SourceGrid } from '../rig/sampling.ts'
import type { Triple } from '../volume/format.ts'

// The cap on a posed body's cut: the section through the body where the scan holds it, which the pose then carries as
// it carries the skin. A cut's plane runs through limbs that the pose turns apart, so the section is a grid in the
// plane as it lies in the scan, one for each chain the plane meets, each vertex skinned as its own chain's flesh. Every
// vertex carries its chain's side of the walls' measure as the skin's mesher reads it, so that the pixel stage can end
// each chain's section where its flesh meets another's across a wall, as the coverage ends it at the skin; where a limb
// is one flesh with the trunk, about a shoulder or a hip, its section meets the trunk's along the cells' border, each
// side's measure the other's complement there, and the vertices about the border skinned as their own cell's flesh in
// both, so that the pose carries the two alike and they leave no gap. The grid's vertices are the rig file's cells'
// centres in the plane, where the file's chains are its own. Pure, so the tests prove it

// A chain's section in a cut's plane
export interface CapGrid {
  // The chain, by its index in chainNames
  chain: number
  // Each vertex's place in the scene, at rest, and the plane's normal there
  positions: Float32Array<ArrayBuffer>
  normals: Float32Array<ArrayBuffer>
  // Two triangles for each cell of the grid where the chain's measure reaches the middle at a corner
  indices: Uint32Array<ArrayBuffer>
  // Each vertex's measure on the chain's side, from 0 to 255 as the wall field's byte: above the middle in the chain's
  // flesh, crossing it at a wall or where the chain's flesh gives way to another's
  measures: Float32Array<ArrayBuffer>
  // The chain each vertex is skinned as: the grid's own, or, at a vertex wholly another chain's flesh, where the
  // grid's measure is 0 and that chain's is whole, that chain's, as its own grid skins it
  sides: Uint8Array<ArrayBuffer>
}

export interface CapInput {
  file: RigGridCells
  placement: Placement
  // The scene's axis the plane runs across, 0 for x, 1 for y, 2 for z, and where it lies along it, in the scene's
  // millimetres
  axis: 0 | 1 | 2
  level: number
}

// The measure's middle, which a chain's section shows from: halfway between the bytes a wall's two sides read, so that
// the two sides' sections meet exactly
export const capMiddle = 127.5

const sceneAxisNames = ['x', 'y', 'z'] as const

export function capGrids({ file, placement, axis, level }: CapInput): CapGrid[] {
  const { source: normalAxis, sign } = placement.axes[sceneAxisNames[axis]]
  // The plane in the source frame: the cells' centres along the two other axes, at the plane's level along its own
  const size: [number, number, number] = [file.size[0], file.size[1], file.size[2]]
  const origin: [number, number, number] = [file.origin[0], file.origin[1], file.origin[2]]
  size[normalAxis] = 1
  origin[normalAxis] = placement.origin[normalAxis] + sign * (level + placement.center[axis])
  const plane: SourceGrid = { size, spacing: file.spacing, origin }
  const { chain, other, wall } = chainsOnGrid(file, plane)
  const count = size[0] * size[1] * size[2]

  // The two axes the plane spans, in the source frame, and the step between neighbours along each
  const [u, v] = [0, 1, 2].filter((n) => n !== normalAxis)
  const strides = [1, size[0], size[0] * size[1]]
  const [nu, nv] = [size[u], size[v]]
  const [su, sv] = [strides[u], strides[v]]

  // Where a vertex lies in the scene: along each scene axis, a step for each cell along its source axis from the
  // plane's first vertex, which is where the source frame's origin puts it
  const sceneSteps = sceneAxisNames.map((name) => {
    const { source, sign: towards } = placement.axes[name]
    return { source, step: towards * file.spacing[source], first: towards * (origin[source] - placement.origin[source]) }
  })
  const firstAt = sceneAxisNames.map((_, at) => sceneSteps[at].first - placement.center[at])

  // The chains the plane meets: those a vertex lies in, or lies across a wall from
  const met = new Set<number>()
  for (let n = 0; n < count; n++) {
    if (chain[n] !== noChain) met.add(chain[n])
    if (other[n] !== noChain) met.add(other[n])
  }

  const normal: Triple = [axis === 0 ? 1 : 0, axis === 1 ? 1 : 0, axis === 2 ? 1 : 0]
  const grids: CapGrid[] = []
  const measure = new Float32Array(count)
  const index = new Int32Array(count)
  // Whether the grid's cell at a and b along the plane's two axes is drawn for the side: where a corner's measure is
  // past the middle, so some of it is the side's, and no corner lies beyond the body's reach. A corner with no chain
  // lies in the air, which the rig spreads two cells into, so the whole cell is air, where the coverage ends the
  // section; and it has no flesh to be skinned as, so the pose would stretch the cell from it to the body
  const drawn = (p: number) => {
    const q = p + su
    const r = q + sv
    const t = p + sv
    if (Math.max(measure[p], measure[q], measure[r], measure[t]) <= capMiddle) return false
    return chain[p] !== noChain && chain[q] !== noChain && chain[r] !== noChain && chain[t] !== noChain
  }
  for (const side of [...met].sort((a, b) => a - b)) {
    for (let n = 0; n < count; n++) measure[n] = sideMeasure(chain[n], other[n], wall[n], side)
    // Counted first, then written, numbering the vertices in the plane's order
    index.fill(-1)
    let cells = 0
    for (let b = 0; b < nv - 1; b++) {
      for (let a = 0; a < nu - 1; a++) {
        const p = a * su + b * sv
        if (!drawn(p)) continue
        cells++
        index[p] = index[p + su] = index[p + su + sv] = index[p + sv] = 0
      }
    }
    if (cells === 0) continue
    let vertices = 0
    for (let n = 0; n < count; n++) if (index[n] === 0) index[n] = ++vertices
    const positions = new Float32Array(vertices * 3)
    const normals = new Float32Array(vertices * 3)
    const measures = new Float32Array(vertices)
    const sides = new Uint8Array(vertices)
    const cell = [0, 0, 0]
    for (let n = 0; n < count; n++) {
      const at = index[n] - 1
      if (at < 0) continue
      cell[0] = n % size[0]
      cell[1] = Math.floor(n / size[0]) % size[1]
      cell[2] = Math.floor(n / (size[0] * size[1]))
      for (let scene = 0; scene < 3; scene++) {
        const { source, step } = sceneSteps[scene]
        positions[at * 3 + scene] = firstAt[scene] + (source === normalAxis ? 0 : cell[source] * step)
        normals[at * 3 + scene] = normal[scene]
      }
      measures[at] = measure[n]
      sides[at] = measure[n] === 0 ? wholeChain(chain[n], other[n], wall[n], side) : side
    }
    const indices = new Uint32Array(cells * 6)
    let corner = 0
    for (let b = 0; b < nv - 1; b++) {
      for (let a = 0; a < nu - 1; a++) {
        const p = a * su + b * sv
        if (!drawn(p)) continue
        const vp = index[p] - 1
        const vr = index[p + su + sv] - 1
        indices[corner++] = vp
        indices[corner++] = index[p + su] - 1
        indices[corner++] = vr
        indices[corner++] = vp
        indices[corner++] = vr
        indices[corner++] = index[p + sv] - 1
      }
    }
    grids.push({ chain: side, positions, normals, indices, measures, sides })
  }
  return grids
}

// The chain whose flesh a place wholly is, by the walls' measure, among its own chain and the one across its wall, or
// the side given where neither is: where a section's grid meets another's away from any wall, about a shoulder or a
// hip, or where a wall's field runs out beside another chain's flesh, both grids then skin their shared vertices alike
function wholeChain(chain: number, other: number, wall: number, side: number) {
  if (chain !== noChain && sideMeasure(chain, other, wall, chain) === 255) return chain
  if (other !== noChain && sideMeasure(chain, other, wall, other) === 255) return other
  return side
}

// A cut's sections as one mesh, each vertex with the chain it's skinned as
export function capMesh(input: CapInput) {
  const grids = capGrids(input)
  const vertices = grids.reduce((sum, grid) => sum + grid.measures.length, 0)
  const triangles = grids.reduce((sum, grid) => sum + grid.indices.length, 0)
  const positions = new Float32Array(vertices * 3)
  const normals = new Float32Array(vertices * 3)
  const measures = new Float32Array(vertices)
  const sides = new Uint8Array(vertices)
  const indices = new Uint32Array(triangles)
  let vertex = 0
  let corner = 0
  for (const grid of grids) {
    positions.set(grid.positions, vertex * 3)
    normals.set(grid.normals, vertex * 3)
    measures.set(grid.measures, vertex)
    sides.set(grid.sides, vertex)
    for (const at of grid.indices) indices[corner++] = vertex + at
    vertex += grid.measures.length
  }
  return { positions, normals, indices, measures, sides, chains: grids.length }
}

// The cap on a cut tested in a pose other than the scan's: the surface where the cut's distance is nothing, as that
// pose carries each point of the scan (cutPose.ts), flat in the scene in that pose and bent in the scan wherever the
// pose turns the flesh. The distance is worked out at each of the rig's cells from its own two joints and share, or, for
// a chain across a wall from the cell, from the joints of that chain's flesh beside the wall, which the cell keeps,
// and meshed by marching cubes where it crosses nothing, once for each chain, over the cubes whose corners all lie
// within the rig's reach. As on the flat grid, each vertex carries its chain's side of the walls' measure, so the pixel
// stage ends each chain's section at a wall, and is skinned as its chain's flesh, or, where it lies wholly in another
// chain's flesh with no wall between, as that chain's, so the sections meet about a shoulder or a hip
export interface HeldCapInput {
  file: RigGridCells
  placement: Placement
  // The cut's plane for each joint, planeStride numbers a joint in jointNames' order
  planes: ArrayLike<number>
}

// What the held cap is worked out in, kept from one cap to the next, since each is a body's whole rig grid
let scratch: { own: Float32Array; across: Float32Array; flags: Uint8Array; rowFlags: Uint8Array; rowFirst: Int32Array; rowLast: Int32Array } | null = null
function scratchFor(count: number, rows: number) {
  if (scratch?.own.length !== count || scratch.rowFlags.length !== rows) {
    scratch = {
      own: new Float32Array(count),
      across: new Float32Array(count),
      flags: new Uint8Array(count),
      rowFlags: new Uint8Array(rows),
      rowFirst: new Int32Array(rows),
      rowLast: new Int32Array(rows),
    }
  }
  return scratch
}

// The corners of a cube by their steps along i, j and k, and its edges by their lower corner and their axis, in the
// order marching cubes' tables number them
const cubeCorners = [
  [0, 0, 0],
  [1, 0, 0],
  [1, 1, 0],
  [0, 1, 0],
  [0, 0, 1],
  [1, 0, 1],
  [1, 1, 1],
  [0, 1, 1],
] as const
const cubeEdges = [
  [0, 0],
  [1, 1],
  [3, 0],
  [0, 1],
  [4, 0],
  [5, 1],
  [7, 0],
  [4, 1],
  [0, 2],
  [1, 2],
  [2, 2],
  [3, 2],
] as const

export function heldCapMesh({ file, placement, planes }: HeldCapInput) {
  const { size, spacing, origin, cells } = file
  const [nx, ny, nz] = size
  const nxy = nx * ny
  const count = nxy * nz
  const strides = [1, nx, nxy]
  const { chain, otherChain: other, wall } = cells

  // Where a cell's centre lies in the scene: along each scene axis, a step for each cell along its source axis
  const sceneSteps = sceneAxisNames.map((name, at) => {
    const { source, sign } = placement.axes[name]
    return { source, step: sign * spacing[source], first: sign * (origin[source] - placement.origin[source]) - placement.center[at] }
  })
  const sceneOf = (n: number, scene: number) => {
    const { source, step, first } = sceneSteps[scene]
    const along = source === 0 ? n % nx : source === 1 ? Math.floor(n / nx) % ny : Math.floor(n / nxy)
    return first + along * step
  }
  // Each scene coordinate's step for a step along i, j and k
  const stepOf = (source: number) => sceneSteps.map((each) => (each.source === source ? each.step : 0))
  const [di, dj, dk] = [stepOf(0), stepOf(1), stepOf(2)]
  const first = sceneSteps.map((each) => each.first)

  // Each cell's distance by its own two joints and the first one's share of 255, and by its other side's where it
  // records a wall; and, as bits, whether either is below nothing, either at or above it, or the cell is beyond the rig
  const planeAt = (joint: number, x: number, y: number, z: number) => {
    const p = joint * planeStride
    return planes[p] * x + planes[p + 1] * y + planes[p + 2] * z + planes[p + 3]
  }
  // Each row of cells along i also keeps the bits of its cells within the rig's reach, and where they start and end
  const { own, across, flags, rowFlags, rowFirst, rowLast } = scratchFor(count, ny * nz)
  const below = 1
  const above = 2
  const beyond = 4
  rowFlags.fill(0)
  for (let k = 0, n = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      let x = first[0] + j * dj[0] + k * dk[0]
      let y = first[1] + j * dj[1] + k * dk[1]
      let z = first[2] + j * dj[2] + k * dk[2]
      const row = j + ny * k
      rowFirst[row] = nx
      rowLast[row] = -1
      for (let i = 0; i < nx; i++, n++, x += di[0], y += di[1], z += di[2]) {
        if (chain[n] === noChain) {
          flags[n] = beyond
          continue
        }
        if (rowFirst[row] === nx) rowFirst[row] = i
        rowLast[row] = i
        const share = cells.weight[n] / 255
        const mine = share * planeAt(cells.jointA[n], x, y, z) + (1 - share) * planeAt(cells.jointB[n], x, y, z)
        own[n] = mine
        let flag = mine < 0 ? below : above
        if (other[n] !== noChain) {
          const otherShare = cells.otherWeight[n] / 255
          const theirs = otherShare * planeAt(cells.otherJointA[n], x, y, z) + (1 - otherShare) * planeAt(cells.otherJointB[n], x, y, z)
          across[n] = theirs
          flag |= theirs < 0 ? below : above
        }
        flags[n] = flag
        rowFlags[row] |= flag
      }
    }
  }

  // The cubes the distance may cross nothing in, for some chain, with every corner within the rig's reach
  const offsets = cubeCorners.map(([i, j, k]) => i + j * nx + k * nxy)
  const [o1, o2, o3, o4, o5, o6, o7] = offsets.slice(1)
  // and, for each, the chains its corners lie in or across a wall from, a bit each
  const crossed: number[] = []
  const chainsOf: number[] = []
  let met = 0
  for (let k = 0; k < nz - 1; k++) {
    for (let j = 0; j < ny - 1; j++) {
      // Only where the four rows a cube's corners lie on all reach into the rig, and between them cross nothing
      const r0 = j + ny * k
      const r1 = r0 + 1
      const r2 = r0 + ny
      const r3 = r2 + 1
      if (((rowFlags[r0] | rowFlags[r1] | rowFlags[r2] | rowFlags[r3]) & (below | above)) !== (below | above)) continue
      const start = Math.max(rowFirst[r0], rowFirst[r1], rowFirst[r2], rowFirst[r3])
      const end = Math.min(rowLast[r0], rowLast[r1], rowLast[r2], rowLast[r3])
      for (let i = start, base = start + j * nx + k * nxy; i < end; i++, base++) {
        const all = flags[base] | flags[base + o1] | flags[base + o2] | flags[base + o3] | flags[base + o4] | flags[base + o5] | flags[base + o6] | flags[base + o7]
        if ((all & beyond) !== 0 || (all & (below | above)) !== (below | above)) continue
        let here = 0
        for (const offset of offsets) {
          here |= 1 << chain[base + offset]
          if (other[base + offset] !== noChain) here |= 1 << other[base + offset]
        }
        crossed.push(base)
        chainsOf.push(here)
        met |= here
      }
    }
  }

  // A cell's measure on a side, the chain it's skinned as for that side, and its distance so skinned
  const measureOf = (n: number, side: number) => sideMeasure(chain[n], other[n], wall[n], side)
  const skinnedAs = (n: number, side: number) => (measureOf(n, side) === 0 ? wholeChain(chain[n], other[n], wall[n], side) : side)
  const distanceOf = (n: number, side: number) => {
    const as = skinnedAs(n, side)
    return chain[n] !== as && other[n] === as ? across[n] : own[n]
  }
  // The way the distance grows at a cell, its joints' planes' normals by their shares, for the vertex's normal
  const normalAt = (n: number, side: number, into: number[]) => {
    const as = skinnedAs(n, side)
    const isAcross = chain[n] !== as && other[n] === as
    const share = (isAcross ? cells.otherWeight[n] : cells.weight[n]) / 255
    const a = (isAcross ? cells.otherJointA[n] : cells.jointA[n]) * planeStride
    const b = (isAcross ? cells.otherJointB[n] : cells.jointB[n]) * planeStride
    for (let axis = 0; axis < 3; axis++) into[axis] = share * planes[a + axis] + (1 - share) * planes[b + axis]
    const length = Math.hypot(into[0], into[1], into[2]) || 1
    for (let axis = 0; axis < 3; axis++) into[axis] /= length
  }

  const positions: number[] = []
  const normals: number[] = []
  const measures: number[] = []
  const sides: number[] = []
  const indices: number[] = []
  const made = new Map<number, number>()
  const normal = [0, 0, 0]
  let chains = 0
  const values = new Float64Array(8)
  const edgeVertex = new Int32Array(12)
  for (let side = 0; met >> side !== 0; side++) {
    if (!(met & (1 << side))) continue
    const triangles = indices.length
    for (let at = 0; at < crossed.length; at++) {
      if (!(chainsOf[at] & (1 << side))) continue
      const base = crossed[at]
      let reaches = false
      let cube = 0
      for (let corner = 0; corner < 8; corner++) {
        const n = base + offsets[corner]
        if (measureOf(n, side) > capMiddle) reaches = true
        values[corner] = distanceOf(n, side)
        if (values[corner] < 0) cube |= 1 << corner
      }
      if (!reaches) continue
      const edges = edgeTable[cube]
      if (edges === 0) continue
      for (let edge = 0; edge < 12; edge++) {
        if (!(edges & (1 << edge))) continue
        const [corner, axis] = cubeEdges[edge]
        const a = base + offsets[corner]
        const key = (a * 3 + axis) * 8 + side
        const found = made.get(key)
        if (found !== undefined) {
          edgeVertex[edge] = found
          continue
        }
        const b = a + strides[axis]
        const fa = distanceOf(a, side)
        const fb = distanceOf(b, side)
        const t = fa === fb ? 0.5 : fa / (fa - fb)
        const near = t < 0.5 ? a : b
        for (let scene = 0; scene < 3; scene++) positions.push(sceneOf(a, scene) + t * (sceneOf(b, scene) - sceneOf(a, scene)))
        normalAt(near, side, normal)
        normals.push(normal[0], normal[1], normal[2])
        measures.push(measureOf(a, side) + t * (measureOf(b, side) - measureOf(a, side)))
        sides.push(skinnedAs(near, side))
        const vertex = sides.length - 1
        made.set(key, vertex)
        edgeVertex[edge] = vertex
      }
      for (let entry = cube * 16; triTable[entry] !== -1; entry += 3) {
        indices.push(edgeVertex[triTable[entry]], edgeVertex[triTable[entry + 1]], edgeVertex[triTable[entry + 2]])
      }
    }
    if (indices.length > triangles) chains++
  }
  return {
    positions: Float32Array.from(positions),
    normals: Float32Array.from(normals),
    indices: Uint32Array.from(indices),
    measures: Float32Array.from(measures),
    sides: Uint8Array.from(sides),
    chains,
  }
}
