import { Data3DTexture, Matrix4, NearestFilter, NoColorSpace, RGBAFormat, UnsignedByteType, Vector3 } from 'three'
import { abs, all, bool, Break, clamp, Continue, cross, dot, float, floor, If, int, ivec3, ivec4, length, Loop, max, min, mix, select, step, texture3D, uniform, uniformArray, vec2, vec3, vec4 } from 'three/tsl'
import type { Node, UniformNode } from 'three/webgpu'
import { noOwnerChain } from '../../rig/owners.ts'
import { jointNames } from '../../rig/rig.ts'
import type { RigFile } from '../../rig/rigFile.ts'
import { mostJoints } from '../../rig/sampling.ts'
import type { Triple } from '../../volume/format.ts'
import {
  bakeLattice,
  blendPose,
  blendTolerance,
  cellMappings,
  coldGathers,
  createBlendFrames,
  resumedGathers,
  createLattice,
  latticeHolds,
  latticeSize,
  latticeSources,
  latticeTexels,
  packLattice,
  partedBy,
  refineTolerance,
  warmGathers,
  type LatticeSources,
} from '../blendedRays.ts'
import type { CutBox } from '../cuts.ts'
import type { Box } from '../posedRays.ts'
import type { Body } from './body.ts'
import { sceneToTexture } from '../rays.ts'
import { createPosedRead, type PosedRead } from './posedRead.ts'
import { emptyTexture } from './textures.ts'

// The blended read: how the per-pixel styles read a posed body whose flesh bends with the bones about it, behind the
// sampler. A point of the posed scene came from where the blend of the eight rig cells about a point of the scan, by
// the shares they give, carries that point onto it; along each pixel's ray the read finds that point by Newton's
// method with the slope the same eight cells give, starting each step from the last step's answer, or, where the ray
// meets a part of the body afresh, from the lattice of the inverse baked for the pose; a solve follows the flesh into
// whichever chain's it is, and goes on through a stretch the blend has folded over itself. src/render/blendedRays.ts is
// its twin on the CPU, where the tests prove it and which says why each piece is as it is; this holds the same in TSL.
// The rigid read beside it, src/render/body/posedRead.ts, still reads every shadow, and its joints' boxes, grown by how
// far the blend carries each joint's flesh, bound the stretch of a ray the blended read looks along. The cuts are the
// rigid read's: those placed in the scan's pose cut the box it leaves, and each placed in another is tested by its
// joints' planes, summed by the shares the eight cells about a point read give its joints, as the gather sums their
// matrices

// What a step of a ray finds: whether any side's flesh is there, the point of the scan read, the inverse of the
// blend's slope there, row by row, which takes a point or the ray from the posed scene into the scan; the joints' turns
// there summed by their shares, column by column, which carry a surface's normal out to the posed scene; the posed
// point; its side, whether the wall the side is party to there has parted, and the side's measure of the wall and its
// slope, from 0 to 255 and per millimetre; and the fields the reader's function read at the point
export interface BlendClaim {
  found: Node<'bool'>
  read: Node<'vec3'>
  rows: readonly [Node<'vec3'>, Node<'vec3'>, Node<'vec3'>]
  turn: readonly [Node<'vec3'>, Node<'vec3'>, Node<'vec3'>]
  posed: Node<'vec3'>
  side: Node<'int'>
  parted: Node<'bool'>
  measure: Node<'float'>
  slope: Node<'vec3'>
  fields: Node<'vec2'>
  // Whether every joint the point follows is still, so that the blend moves nothing there and the point read is the
  // posed point itself, its slope none
  still: Node<'bool'>
}

// What a gather of the eight rig cells about a point of the scan finds, for a side's flesh: whether any of them is in
// the body's reach; where the blend carries the point; the inverse of the blend's slope there, row by row, and the
// joints' turns summed by their shares, column by column; whether the slope is turned inside out, as where the blend has
// folded the flesh over itself; whether every joint is still; whether the flesh is foreign to the side, another chain's
// with no wall to the side recorded there, and that chain; and whether the side's wall has parted there, with the side's
// measure of it and its slope
interface Gathering {
  found: Node<'bool'>
  posed: Node<'vec3'>
  rows: BlendClaim['rows']
  turn: BlendClaim['turn']
  flipped: Node<'bool'>
  foreign: Node<'bool'>
  nearChain: Node<'int'>
  still: Node<'bool'>
  parted: Node<'bool'>
  measure: Node<'float'>
  slope: Node<'vec3'>
}

export interface BlendedRay {
  // The stretch of the ray the read may find flesh on
  from: Node<'float'>
  to: Node<'float'>
  // What the last step read. The claim is the ray's own, made with it, so that what follows a step in the shader reads
  // it whole: a step is made inside the loop that steps, whose body three runs only as it builds the shader, after
  // everything outside it has been written
  claim: BlendClaim
  // Reads the posed point a step of the ray reaches, into the claim; called once in the shader, in the loop that steps,
  // since it carries the last step's answer on to the next
  step(point: Node<'vec3'>): void
}

export interface BlendedRead {
  // The rigid read the shadows go through, bound and posed with this one
  rigid: PosedRead
  // The posed bounds, which no point of the posed body lies outside, as their corners, centre and half extents
  boundsMin: UniformNode<'vec3'>
  boundsMax: UniformNode<'vec3'>
  center: Node<'vec3'>
  half: Node<'vec3'>
  readonly bounds: Box
  // A ray's reads, its fields read at each answer by the function given. Called inside the shader function that
  // marches, since it declares the ray's variables there
  ray(origin: Node<'vec3'>, direction: Node<'vec3'>, tEnter: Node<'float'>, tExit: Node<'float'>, fieldsAt: (rest: Node<'vec3'>) => Node<'vec2'>): BlendedRay
  // A point of the posed scene near a claim taken into the scan by the claim's slope, and a way out of a surface in the
  // scan carried out to the posed scene by the claim's turns, the joints' summed by their shares, as the surface's
  // skinning carries a vertex's normal. The slope itself, which takes in how the shares change from one rig cell to the
  // next, would light the skin in straight-edged patches wherever a joint that has turned enters or leaves a cell's two
  restNear(claim: Pick<BlendClaim, 'read' | 'rows' | 'posed'>, point: Node<'vec3'>): Node<'vec3'>
  posedNormal(turn: BlendClaim['turn'], normal: Node<'vec3'>): Node<'vec3'>
  // A direction of the posed scene taken into the scan, as the rows carry the ray
  restDirection(rows: BlendClaim['rows'], direction: Node<'vec3'>): Node<'vec3'>
  // How far a point of the scan lies inside the cuts placed in the scan's pose that are open, in millimetres, the least
  // over them, a very great distance while none is, and the way out of the body through the nearest one's face of the
  // box they leave: up through Axial's, forward through Coronal's and to the right through Sagittal's
  boxField(rest: Node<'vec3'>): { distance: Node<'float'>; outward: Node<'vec3'> }
  // How far a frame's point read lies inside the cuts placed in a pose other than the scan's, in millimetres, the least
  // over them, and which that is, in cutPlanes' order: by each cut's planes summed by the shares the eight rig cells
  // about the point give its side's joints, as heldCutsNear in blendedRays.ts sums them, which is where the cut's pose
  // carries the point. A very great distance, and -1, while no cut is placed in another pose or where the frame found
  // nothing. Made apart from the gather, after the read, since the planes' sums the gather carried through its loops
  // made a frame of the volume and of the raytrace twice as slow on the GPU this was measured on, cut or not
  bentNear(frame: Pick<BlendClaim, 'found' | 'read' | 'side'>): { distance: Node<'float'>; cut: Node<'int'> }
  // The way out of the body through a cut placed in another pose about a frame's point read: against its planes'
  // normal as they're summed there
  bentOutward(frame: Pick<BlendClaim, 'found' | 'read' | 'side'>, cut: Node<'int'>): Node<'vec3'>
  // The side's measure of the wall at a point of the scan near a claim, from the claim's measure and slope
  measureNear(claim: Pick<BlendClaim, 'read' | 'measure' | 'slope'>, rest: Node<'vec3'>): Node<'float'>
  // The way out of a side's flesh through its parted wall at a point of the scan: against the slope of the wall's
  // measure, smoothed over a rig cell's cube, as a skin's normal is over a voxel's
  wallOutward(rest: Node<'vec3'>, side: Node<'int'>): Node<'vec3'>
  bind(body: Body | null): void
  setCuts(box: CutBox): void
  // Brings the joints' frames, the lattice and the bounds up to date with the bones, where they have turned since;
  // true where they changed
  pose(): boolean
  dispose(): void
}

// No chain in the packed texels, the owner byte's code
const noCode = noOwnerChain
// The wall field at a wall, and how much coverage makes the body, as the skin's isolevel
const wallMiddle = 128
const bodyShare = 128 / 255
// A distance, in millimetres, farther than any point of a body lies from anything, for a cut that isn't open
export const farFromCuts = 1e6

// Each rig file's lattice sources, found once for the file and the level they're placed in, whose coverage tells the
// body from the air
const sourcesOf = new WeakMap<RigFile, { volume: Body['volume']; half: Triple; center: Triple; sources: LatticeSources }>()
// How much coverage makes the body, as a byte, as the skin's isolevel
const bodyByte = 128

export function createBlendedRead(): BlendedRead {
  const rigid = createPosedRead()
  const emptyOwn = emptyTexture(RGBAFormat)
  const emptyAcross = emptyTexture(RGBAFormat)
  const own = texture3D(emptyOwn)
  const across = texture3D(emptyAcross)
  const latticeData = new Uint8Array(latticeTexels)
  const latticeTexture = new Data3DTexture(latticeData, latticeSize[0], latticeSize[1], latticeSize[2] * 2)
  latticeTexture.format = RGBAFormat
  latticeTexture.type = UnsignedByteType
  latticeTexture.minFilter = NearestFilter
  latticeTexture.magFilter = NearestFilter
  latticeTexture.generateMipmaps = false
  latticeTexture.colorSpace = NoColorSpace
  latticeTexture.needsUpdate = true
  const lattice = texture3D(latticeTexture)
  // Each joint's skinning matrix, the rigid read's own, from the scan to the pose
  const matrices = uniformArray<'mat4'>([...rigid.skinning], 'mat4')
  const still = uniform(0, 'int')
  // Whether every joint is still, so that the pose moves nothing at all
  const everyStill = uniform(false)
  const toCell = uniform(new Matrix4())
  const fromCell = uniform(new Matrix4())
  const lastCell = uniform(new Vector3())
  // A rig cell's length along the scene's x, y and z, and the longest a step may be, the least of them
  const cellSize = uniform(new Vector3(1, 1, 1))
  const cellStep = uniform(1)
  const latticeMin = uniform(new Vector3())
  const latticeSpacing = uniform(new Vector3(1, 1, 1))
  const boundsMin = uniform(new Vector3())
  const boundsMax = uniform(new Vector3())
  // The cuts as the rigid read tests them, which the stage's planes and the box set for both
  const { cutMin, cutMax, openCuts, bentCuts, cutPlanes } = rigid
  const isBent = (cut: number) => bentCuts.shiftRight(cut).bitAnd(1).equal(1)

  const lastLattice = new Vector3(latticeSize[0] - 1, latticeSize[1] - 1, latticeSize[2] - 1)
  const lattice2 = createLattice()
  const frames = createBlendFrames()
  let blendPoseNow = blendPose(rigid.skinning)

  let bound: { body: Body; file: RigFile; sources: LatticeSources; cellStep: number } | null = null
  let settledTurns = -1

  // The lattice goes from the GPU with the binding, and is sent again when a pose next bakes it: the read outlives
  // the pose, kept by its style for the next one, and would otherwise hold the lattice there with nothing posed
  const unbind = () => {
    if (!bound) return
    bound.body.posed?.textures.release('own')
    bound.body.posed?.textures.release('across')
    latticeTexture.dispose()
    bound = null
  }

  // A texel's four bytes
  const bytesOf = (texel: Node<'vec4'>) => ivec4(texel.mul(255).add(0.5))
  const inGrid = (cell: Node<'ivec3'>) => {
    const at = vec3(cell)
    return all(at.greaterThanEqual(vec3(0))).and(all(at.lessThanEqual(lastCell)))
  }
  const pairOf = (chain: Node<'int'>, other: Node<'int'>) => select(chain.lessThan(other), chain.mul(8).add(other), other.mul(8).add(chain))
  // A vector held to a length
  const held = (v: Node<'vec3'>, longest: Node<'float'>) => v.mul(min(float(1), longest.div(max(length(v), 1e-9))))
  const carriedBy = (rows: BlendClaim['rows'], v: Node<'vec3'>) => vec3(dot(rows[0], v), dot(rows[1], v), dot(rows[2], v))
  // A joint's plane of a cut
  const planeOf = (joint: Node<'int'>, cut: number) => cutPlanes.element(joint.add(cut * jointNames.length))
  // The shares the eight rig cells about a point of the scan give a side's joints, as heldCutsNear in blendedRays.ts
  // takes them, each handed on with its joint as it's met; and their sum, the cells' nearness that has flesh
  const sharesAbout = (rest: Node<'vec3'>, side: Node<'int'>, each: (joint: Node<'int'>, portion: Node<'float'>) => void) => {
    const total = float(0).toVar()
    const g = toCell.mul(vec4(rest, 1)).xyz.sub(0.5).toVar()
    const base = floor(g).toVar()
    const f = g.sub(base).toVar()
    const baseCell = ivec3(base).toVar()
    Loop(8, ({ i: corner }) => {
      const offset = ivec3(corner.bitAnd(1), corner.shiftRight(1).bitAnd(1), corner.shiftRight(2).bitAnd(1)).toVar()
      const cell = baseCell.add(offset).toVar()
      If(inGrid(cell), () => {
        const bytes = bytesOf(own.load(cell)).toVar()
        const chain = bytes.x.shiftRight(5).toVar()
        If(chain.notEqual(noCode), () => {
          const w = mix(vec3(1).sub(f), f, vec3(offset)).toVar()
          const near = w.x.mul(w.y).mul(w.z).toVar()
          // The cell's skinning, the side's: its own, or across a wall from the side, the side's flesh beside it
          const skin = ivec3(bytes.x.bitAnd(31), bytes.y.bitAnd(31), bytes.z).toVar()
          If(chain.notEqual(side).and(bytes.y.shiftRight(5).equal(side)), () => {
            skin.assign(bytesOf(across.load(cell)).xyz)
          })
          const part = float(skin.z).div(255).toVar()
          total.addAssign(near)
          Loop(2, ({ i: entry }) => {
            const joint = select(entry.equal(0), skin.x, skin.y).toVar()
            const portion = near.mul(select(entry.equal(0), part, part.oneMinus())).toVar()
            If(portion.greaterThan(0), () => {
              each(joint, portion)
            })
          })
        })
      })
    })
    return total
  }

  return {
    rigid,
    boundsMin,
    boundsMax,
    center: boundsMin.add(boundsMax).mul(0.5),
    half: boundsMax.sub(boundsMin).mul(0.5),
    bounds: frames.bounds,
    ray(origin, direction, tEnter, tExit, fieldsAt) {
      const mask = rigid.ray(origin, direction, tEnter, tExit, true, true)

      // The answer the last step kept, which the next starts from, is the claim's: the step's read where it found its
      // side's flesh, and otherwise the answer it carried on, as where its side's flesh ended at a parted wall or in the
      // air beside the skin; whether there is one; and the last step's point, which with the claim's slope says where
      // the next start lies. Each value the read holds at once is one fewer for the GPU to keep about the ray
      const trackValid = bool(false).toVar()
      const lastPoint = vec3(0).toVar()
      // What the step reads
      const claimFound = bool(false).toVar()
      const claimRead = vec3(0).toVar()
      const claimRow0 = vec3(0).toVar()
      const claimRow1 = vec3(0).toVar()
      const claimRow2 = vec3(0).toVar()
      const claimTurn0 = vec3(0).toVar()
      const claimTurn1 = vec3(0).toVar()
      const claimTurn2 = vec3(0).toVar()
      const claimSide = int(0).toVar()
      const claimParted = bool(false).toVar()
      const claimMeasure = float(0).toVar()
      const claimSlope = vec3(0).toVar()
      const claimFields = vec2(0).toVar()
      const claimStill = bool(false).toVar()
      // Whether a solve came within the tolerance, its answer then being its last gather's findings, read at the point
      // it gathered, which it leaves where it was
      const solved = bool(false).toVar()
      // The count of the bits set in a mask of joints, which GLSL ES 3.0 has no function for
      const bitsIn = (joints: Node<'int'>) => {
        const a = joints.sub(joints.shiftRight(1).bitAnd(0x55555555)).toVar()
        const b = a.bitAnd(0x33333333).add(a.shiftRight(2).bitAnd(0x33333333)).toVar()
        return b.add(b.shiftRight(4)).bitAnd(0x0f0f0f0f).mul(0x01010101).shiftRight(24).bitAnd(63)
      }

      // The gather at a point of the scan for a side's flesh, as gather in blendedRays.ts makes it. The nearest cell's
      // texel is fetched first, since the wall is filtered among the cells that record its pair, and serves its turn
      // among the eight; each value the gather holds at once is one fewer for the GPU to keep about the ray, and its
      // findings are the gather's own, made afresh at each, so that none is kept from one step of the ray to the next
      // but what the claim takes: a value held across the loops cost this read a tenth of a frame apiece on the GPU it
      // was first measured on. Each cell's two joints are summed into two joints held in hand, by their shares and their shares' slopes along the
      // cells' axes, and a joint held is carried into the blend's sums when a third turns up and at the end: its matrix
      // by its share, and its image of the point by its share's slope. The sums are each joint's share's, so a joint
      // carried in twice counts as it would once. Where the eight cells name more than the four joints a place keeps,
      // which about one cube in two thousand does, each joint's share is summed afresh and the cells are gathered again
      // for the four greatest alone, the lower joint first among equals
      const packed = (texel: Node<'vec4'>) => {
        const b = bytesOf(texel)
        return b.x.bitOr(b.y.shiftLeft(8)).bitOr(b.z.shiftLeft(16)).bitOr(b.w.shiftLeft(24))
      }
      const byteOf = (word: Node<'int'>, n: number) => word.shiftRight(8 * n).bitAnd(255)
      // A cell beyond the grid reads as one beyond the body's reach
      const noCell = 0xffff
      const gatherAt = (rest: Node<'vec3'>, side: Node<'int'>): Gathering => {
        const gFound = bool(false).toVar()
        const gPosed = vec3(0).toVar()
        const gRow0 = vec3(0).toVar()
        const gRow1 = vec3(0).toVar()
        const gRow2 = vec3(0).toVar()
        const gTurn0 = vec3(0).toVar()
        const gTurn1 = vec3(0).toVar()
        const gTurn2 = vec3(0).toVar()
        const gFlipped = bool(false).toVar()
        const gStill = bool(false).toVar()
        const gParted = bool(false).toVar()
        const gMeasure = float(0).toVar()
        const gSlope = vec3(0).toVar()
        const g = toCell.mul(vec4(rest, 1)).xyz.sub(0.5).toVar()
        const base = floor(g).toVar()
        const f = g.sub(base).toVar()
        const baseCell = ivec3(base).toVar()
        // A cell's texel as one word, or one beyond the body's reach for a cell beyond the grid
        const wordAt = (cell: Node<'ivec3'>) => select(inGrid(cell), packed(own.load(ivec3(clamp(vec3(cell), vec3(0), lastCell)))), int(noCell))
        const nearestOffset = ivec3(step(vec3(0.5), f)).toVar()
        const nearest = nearestOffset.x.add(nearestOffset.y.mul(2)).add(nearestOffset.z.mul(4)).toVar()
        const nearestCell = baseCell.add(nearestOffset).toVar()
        const nearWord = wordAt(nearestCell).toVar()
        // A corner's word: the nearest's, fetched already, or the cell's own
        const wordOf = (corner: Node<'int'>) => {
          const word = int(0).toVar()
          If(corner.equal(nearest), () => {
            word.assign(nearWord)
          }).Else(() => {
            word.assign(wordAt(baseCell.add(ivec3(corner.bitAnd(1), corner.shiftRight(1).bitAnd(1), corner.shiftRight(2).bitAnd(1)))))
          })
          return word
        }
        const nearChain = byteOf(nearWord, 0).shiftRight(5).toVar()
        const nearOther = byteOf(nearWord, 1).shiftRight(5).toVar()
        const walled = nearChain.notEqual(noCode).and(nearOther.notEqual(noCode)).and(nearChain.equal(side).or(nearOther.equal(side))).toVar()
        const pair = select(walled, pairOf(nearChain, nearOther), int(-1)).toVar()
        const wallSum = float(0).toVar()
        const wallWeights = float(0).toVar()
        const wallSlope = vec3(0).toVar()
        const nearSlope = vec3(0).toVar()
        const at = vec4(rest, 1)
        // The blend's sums: the shares; each joint's image of the point and its turn, column by column, by its share;
        // each joint's image of the point by its share's slope along the cells' i, j and k; and the shares' slopes
        const total = float(0).toVar()
        const image = vec3(0).toVar()
        const turn0 = vec3(0).toVar()
        const turn1 = vec3(0).toVar()
        const turn2 = vec3(0).toVar()
        const lean0 = vec3(0).toVar()
        const lean1 = vec3(0).toVar()
        const lean2 = vec3(0).toVar()
        const shareSlope = vec3(0).toVar()
        // The joints met, and those kept: all of them, unless more than the most a place keeps were met
        const seen = int(0).toVar()
        const keep = int(-1).toVar()
        // The two joints held in hand, the more recently met first
        const heldJoint = int(-1).toVar()
        const heldShare = float(0).toVar()
        const heldSlope = vec3(0).toVar()
        const olderJoint = int(-1).toVar()
        const olderShare = float(0).toVar()
        const olderSlope = vec3(0).toVar()
        const carryIn = (joint: Node<'int'>, share: Node<'float'>, slope: Node<'vec3'>) => {
          If(joint.greaterThanEqual(0), () => {
            const matrix = matrices.element(joint).toVar()
            const its = matrix.mul(at).xyz.toVar()
            total.addAssign(share)
            image.addAssign(its.mul(share))
            turn0.addAssign(matrix.mul(vec4(1, 0, 0, 0)).xyz.mul(share))
            turn1.addAssign(matrix.mul(vec4(0, 1, 0, 0)).xyz.mul(share))
            turn2.addAssign(matrix.mul(vec4(0, 0, 1, 0)).xyz.mul(share))
            lean0.addAssign(its.mul(slope.x))
            lean1.addAssign(its.mul(slope.y))
            lean2.addAssign(its.mul(slope.z))
            shareSlope.addAssign(slope)
          })
        }
        // A cell's skinning, the side's: its own, or across a wall from the side, the side's flesh beside the wall
        const skinOf = (cell: Node<'ivec3'>, word: Node<'int'>, chain: Node<'int'>, other: Node<'int'>) => {
          const skin = ivec3(byteOf(word, 0).bitAnd(31), byteOf(word, 1).bitAnd(31), byteOf(word, 2)).toVar()
          If(chain.notEqual(side).and(other.equal(side)), () => {
            skin.assign(bytesOf(across.load(cell)).xyz)
          })
          return skin
        }
        // Each loop that another runs inside holds its count in a variable of its own: three calls every loop's count
        // `i`, so an outer loop's count read inside an inner one would be the inner one's
        Loop(2, ({ i: passCount }) => {
          const pass = int(passCount).toVar()
          If(pass.equal(1).and(bitsIn(seen).lessThanEqual(mostJoints)), () => {
            Break()
          })
          If(pass.equal(1), () => {
            // Each joint met's share summed afresh, the four greatest kept
            const best0 = float(-1).toVar()
            const best1 = float(-1).toVar()
            const best2 = float(-1).toVar()
            const best3 = float(-1).toVar()
            const joint0 = int(0).toVar()
            const joint1 = int(0).toVar()
            const joint2 = int(0).toVar()
            const joint3 = int(0).toVar()
            Loop(jointNames.length, ({ i: jointCount }) => {
              const joint = int(jointCount).toVar()
              If(seen.shiftRight(joint).bitAnd(1).equal(1), () => {
                const share = float(0).toVar()
                Loop(8, ({ i: corner }) => {
                  const offset = ivec3(corner.bitAnd(1), corner.shiftRight(1).bitAnd(1), corner.shiftRight(2).bitAnd(1)).toVar()
                  const word = wordOf(corner).toVar()
                  const chain = byteOf(word, 0).shiftRight(5).toVar()
                  If(chain.notEqual(noCode), () => {
                    const w = mix(vec3(1).sub(f), f, vec3(offset)).toVar()
                    const near = w.x.mul(w.y).mul(w.z).toVar()
                    const skin = skinOf(baseCell.add(offset), word, chain, byteOf(word, 1).shiftRight(5))
                    const part = float(skin.z).div(255).toVar()
                    share.addAssign(select(skin.x.equal(joint), near.mul(part), float(0)).add(select(skin.y.equal(joint), near.mul(part.oneMinus()), float(0))))
                  })
                })
                // Into its place among the four greatest
                If(share.greaterThan(best0), () => {
                  best3.assign(best2)
                  joint3.assign(joint2)
                  best2.assign(best1)
                  joint2.assign(joint1)
                  best1.assign(best0)
                  joint1.assign(joint0)
                  best0.assign(share)
                  joint0.assign(joint)
                })
                  .ElseIf(share.greaterThan(best1), () => {
                    best3.assign(best2)
                    joint3.assign(joint2)
                    best2.assign(best1)
                    joint2.assign(joint1)
                    best1.assign(share)
                    joint1.assign(joint)
                  })
                  .ElseIf(share.greaterThan(best2), () => {
                    best3.assign(best2)
                    joint3.assign(joint2)
                    best2.assign(share)
                    joint2.assign(joint)
                  })
                  .ElseIf(share.greaterThan(best3), () => {
                    best3.assign(share)
                    joint3.assign(joint)
                  })
              })
            })
            keep.assign(int(1).shiftLeft(joint0).bitOr(int(1).shiftLeft(joint1)).bitOr(int(1).shiftLeft(joint2)).bitOr(int(1).shiftLeft(joint3)))
            total.assign(0)
            image.assign(vec3(0))
            turn0.assign(vec3(0))
            turn1.assign(vec3(0))
            turn2.assign(vec3(0))
            lean0.assign(vec3(0))
            lean1.assign(vec3(0))
            lean2.assign(vec3(0))
            shareSlope.assign(vec3(0))
          })
          Loop(8, ({ i: corner }) => {
            const offset = ivec3(corner.bitAnd(1), corner.shiftRight(1).bitAnd(1), corner.shiftRight(2).bitAnd(1)).toVar()
            const word = wordOf(corner).toVar()
            const chain = byteOf(word, 0).shiftRight(5).toVar()
            const other = byteOf(word, 1).shiftRight(5).toVar()
            If(chain.notEqual(noCode), () => {
              const o = vec3(offset).toVar()
              const w = mix(vec3(1).sub(f), f, o).toVar()
              const near = w.x.mul(w.y).mul(w.z).toVar()
              const sign = o.mul(2).sub(1)
              const nearness = vec3(sign.x.mul(w.y).mul(w.z), sign.y.mul(w.x).mul(w.z), sign.z.mul(w.x).mul(w.y)).toVar()
              If(pass.equal(0).and(other.notEqual(noCode)).and(pairOf(chain, other).equal(pair)), () => {
                const wall = float(byteOf(word, 3))
                wallSum.addAssign(near.mul(wall))
                wallWeights.addAssign(near)
                wallSlope.addAssign(nearness.mul(wall))
                nearSlope.addAssign(nearness)
              })
              If(near.greaterThan(0), () => {
                const skin = skinOf(baseCell.add(offset), word, chain, other)
                const part = float(skin.z).div(255).toVar()
                Loop(2, ({ i: entry }) => {
                  const joint = select(entry.equal(0), skin.x, skin.y).toVar()
                  const portion = select(entry.equal(0), part, part.oneMinus()).toVar()
                  If(near.mul(portion).greaterThan(0).and(keep.shiftRight(joint).bitAnd(1).equal(1)), () => {
                    seen.assign(seen.bitOr(int(1).shiftLeft(joint)))
                    If(joint.equal(heldJoint), () => {
                      heldShare.addAssign(near.mul(portion))
                      heldSlope.addAssign(nearness.mul(portion))
                    })
                      .ElseIf(joint.equal(olderJoint), () => {
                        olderShare.addAssign(near.mul(portion))
                        olderSlope.addAssign(nearness.mul(portion))
                      })
                      .Else(() => {
                        carryIn(olderJoint, olderShare, olderSlope)
                        olderJoint.assign(heldJoint)
                        olderShare.assign(heldShare)
                        olderSlope.assign(heldSlope)
                        heldJoint.assign(joint)
                        heldShare.assign(near.mul(portion))
                        heldSlope.assign(nearness.mul(portion))
                      })
                  })
                })
              })
            })
          })
          // The two still held carried in
          Loop(2, ({ i: last }) => {
            carryIn(select(last.equal(0), heldJoint, olderJoint), select(last.equal(0), heldShare, olderShare), select(last.equal(0), heldSlope, olderSlope))
          })
          heldJoint.assign(-1)
          olderJoint.assign(-1)
        })
        gFound.assign(total.greaterThan(0))
        If(gFound, () => {
          const blended = image.div(total).toVar()
          gPosed.assign(blended)
          gStill.assign(seen.bitAnd(keep).bitAnd(still.bitNot()).equal(0))
          // The slope's columns: each joint's turn by its share, and each joint's image of the point less the blend's,
          // times the slope of its share, the slopes turned from the cells' axes into the scene's
          const across0 = toCell.mul(vec4(1, 0, 0, 0)).xyz
          const across1 = toCell.mul(vec4(0, 1, 0, 0)).xyz
          const across2 = toCell.mul(vec4(0, 0, 1, 0)).xyz
          const sceneShareSlope = vec4(shareSlope, 0).mul(toCell).xyz.toVar()
          const leanAlong = (column: Node<'vec3'>) => lean0.mul(column.x).add(lean1.mul(column.y)).add(lean2.mul(column.z))
          const c0 = turn0.add(leanAlong(across0)).sub(blended.mul(sceneShareSlope.x)).div(total).toVar()
          const c1 = turn1.add(leanAlong(across1)).sub(blended.mul(sceneShareSlope.y)).div(total).toVar()
          const c2 = turn2.add(leanAlong(across2)).sub(blended.mul(sceneShareSlope.z)).div(total).toVar()
          // Its inverse, row by row, by its cofactors; nothing where it has none
          const r0 = cross(c1, c2).toVar()
          const det = dot(c0, r0).toVar()
          const inverse = select(abs(det).lessThan(1e-12), float(0), float(1).div(det)).toVar()
          gRow0.assign(r0.mul(inverse))
          gRow1.assign(cross(c2, c0).mul(inverse))
          gRow2.assign(cross(c0, c1).mul(inverse))
          gFlipped.assign(det.lessThan(0))
          // The joints' turns by their shares alone, which carry a normal
          gTurn0.assign(turn0.div(total))
          gTurn1.assign(turn1.div(total))
          gTurn2.assign(turn2.div(total))

          // The side's measure of the wall, and whether its two sides have parted
          gParted.assign(false)
          gSlope.assign(vec3(0))
          If(nearChain.equal(noCode), () => {
            gMeasure.assign(0)
          })
            .ElseIf(nearOther.equal(noCode), () => {
              gMeasure.assign(select(nearChain.equal(side), float(255), float(0)))
            })
            .ElseIf(walled.not(), () => {
              gMeasure.assign(0)
            })
            .Else(() => {
              const filtered = wallWeights.greaterThan(0).toVar()
              const wall = select(filtered, wallSum.div(max(wallWeights, 1e-9)), float(byteOf(nearWord, 3))).toVar()
              const slope = select(filtered, wallSlope.sub(nearSlope.mul(wall)).div(max(wallWeights, 1e-9)), vec3(0))
              // The field rises into the side of the pair whose chain comes first
              const rising = select(nearChain.equal(side), side.lessThan(nearOther), side.lessThan(nearChain)).toVar()
              const sign = select(rising, float(1), float(-1))
              gMeasure.assign(select(rising, wall, float(255).sub(wall)))
              gSlope.assign(vec4(slope, 0).mul(toCell).xyz.mul(sign))
              const skin = ivec3(byteOf(nearWord, 0).bitAnd(31), byteOf(nearWord, 1).bitAnd(31), byteOf(nearWord, 2)).toVar()
              If(nearChain.equal(side), () => {
                skin.assign(bytesOf(across.load(nearestCell)).xyz)
              })
              const share = float(skin.z).div(255)
              const beside = matrices.element(skin.x).mul(at).xyz.mul(share).add(matrices.element(skin.y).mul(at).xyz.mul(share.oneMinus()))
              gParted.assign(length(beside.sub(blended)).greaterThan(partedBy))
            })
        })
        return {
          found: gFound,
          posed: gPosed,
          rows: [gRow0, gRow1, gRow2],
          turn: [gTurn0, gTurn1, gTurn2],
          flipped: gFlipped,
          foreign: nearChain.notEqual(noCode).and(nearChain.notEqual(side)).and(nearOther.notEqual(side)),
          nearChain,
          still: gStill,
          parted: gParted,
          measure: gMeasure,
          slope: gSlope,
        }
      }

      // Newton's steps toward the point of the scan a side's blend carries onto a posed point
      const at = vec3(0).toVar()
      // Where a start stopped short, with its last gather in the flesh, the point it would go on from
      const resumable = bool(false).toVar()
      // What's made of the gather that settles a solve is made there, in the solve's own loop, where its findings are.
      // The side is the solve's to change: flesh foreign to it is gathered again as the chain's it is, and the answer
      // is that chain's
      const solve = (
        point: Node<'vec3'>,
        start: Node<'vec3'>,
        side: Node<'int'> & { assign(value: Node<'int'>): unknown },
        gathers: Node<'int'>,
        resumes: Node<'bool'>,
        settled: (gathering: Gathering) => void,
      ) => {
        solved.assign(false)
        resumable.assign(false)
        at.assign(start)
        Loop({ start: int(0), end: gathers, type: 'int', condition: '<' }, ({ i: n }) => {
          const gathering = gatherAt(at, side)
          If(gathering.found.not(), () => {
            Break()
          })
          const last = n.equal(gathers.sub(1)).toVar()
          If(gathering.foreign, () => {
            side.assign(gathering.nearChain)
            resumable.assign(last)
            Continue()
          })
          const residual = point.sub(gathering.posed).toVar()
          const miss = length(residual).toVar()
          // Within the finer tolerance, or within the coarser where the budget is spent and no start follows
          If(miss.lessThan(refineTolerance).or(miss.lessThan(blendTolerance).and(last).and(resumes.not())), () => {
            solved.assign(true)
            settled(gathering)
            Break()
          })
          // Newton's step, turned about where the slope is turned inside out, to go on through a fold to the flesh
          // beyond it
          const [row0, row1, row2] = gathering.rows
          const newton = held(vec3(dot(row0, residual), dot(row1, residual), dot(row2, residual)), cellStep)
          at.addAssign(select(gathering.flipped, newton.negate(), newton))
          resumable.assign(last)
        })
      }

      // A solve's answer, read at a point, kept as the claim, for the next step to start from and, where found, to read
      const keepTrack = (gathering: Gathering, side: Node<'int'>, read: Node<'vec3'>) => {
        trackValid.assign(true)
        claimRead.assign(read)
        claimRow0.assign(gathering.rows[0])
        claimRow1.assign(gathering.rows[1])
        claimRow2.assign(gathering.rows[2])
        claimTurn0.assign(gathering.turn[0])
        claimTurn1.assign(gathering.turn[1])
        claimTurn2.assign(gathering.turn[2])
        claimSide.assign(side)
        claimParted.assign(gathering.parted)
        claimMeasure.assign(gathering.measure)
        claimSlope.assign(gathering.slope)
        claimStill.assign(gathering.still)
      }

      return {
        // Where no joint has moved, the whole ray, since every point is read where it lies, as Motion none reads it,
        // and some of the body's coverage lies beyond every joint's box, where the rig's reach ends
        from: select(everyStill, tEnter, mask.from),
        to: select(everyStill, tExit, mask.to),
        // The posed point is the last step's, which the step leaves in hand for the next
        claim: {
          found: claimFound,
          read: claimRead,
          rows: [claimRow0, claimRow1, claimRow2],
          turn: [claimTurn0, claimTurn1, claimTurn2],
          posed: lastPoint,
          side: claimSide,
          parted: claimParted,
          measure: claimMeasure,
          slope: claimSlope,
          fields: claimFields,
          still: claimStill,
        },
        step(point) {
          // Where no joint has moved, as at the scan's pose, every point is where the scan holds it, and is read there,
          // as Motion none reads it, beyond the rig's reach too, unless a cut is placed in another pose, whose test
          // needs the shares
          If(everyStill, () => {
            claimFound.assign(true)
            claimRead.assign(point)
            claimRow0.assign(vec3(1, 0, 0))
            claimRow1.assign(vec3(0, 1, 0))
            claimRow2.assign(vec3(0, 0, 1))
            claimTurn0.assign(vec3(1, 0, 0))
            claimTurn1.assign(vec3(0, 1, 0))
            claimTurn2.assign(vec3(0, 0, 1))
            claimSide.assign(0)
            claimParted.assign(false)
            claimMeasure.assign(255)
            claimSlope.assign(vec3(0))
            claimFields.assign(fieldsAt(point))
            claimStill.assign(true)
            trackValid.assign(false)
          }).Else(() => {
            claimFound.assign(false)
            const best = float(-1).toVar()
            const carriedOn = bool(false).toVar()
            const carriedSide = int(-1).toVar()
            const cell = ivec3(floor(point.sub(latticeMin).div(latticeSpacing))).toVar()
            const inLattice = all(vec3(cell).greaterThanEqual(vec3(0))).and(all(vec3(cell).lessThanEqual(lastLattice)))
            // Four starts: the last step's answer carried on; where that stopped short, going on from where it stopped;
            // then each of the lattice's two seeds, of a side other than the answer carried on, where that answer isn't
            // flesh of its side
            const goOn = bool(false).toVar()
            const goOnFrom = vec3(0).toVar()
            const goOnSide = int(0).toVar()
            // The count is held in a variable, since the solve's own loop runs inside this one and reads it
            Loop(4, ({ i: attemptCount }) => {
              const attempt = int(attemptCount).toVar()
              const tried = bool(false).toVar()
              const start = vec3(0).toVar()
              const side = int(0).toVar()
              const gathers = int(0).toVar()
              If(attempt.equal(0), () => {
                If(trackValid, () => {
                  tried.assign(true)
                  const toward = point.sub(lastPoint)
                  start.assign(claimRead.add(held(vec3(dot(claimRow0, toward), dot(claimRow1, toward), dot(claimRow2, toward)), cellStep)))
                  side.assign(claimSide)
                  gathers.assign(warmGathers)
                })
              })
                .ElseIf(attempt.equal(1), () => {
                  If(goOn, () => {
                    tried.assign(true)
                    start.assign(goOnFrom)
                    side.assign(goOnSide)
                    gathers.assign(resumedGathers)
                  })
                })
                .ElseIf(best.lessThan(bodyShare).and(inLattice), () => {
                const seed = bytesOf(lattice.load(ivec3(cell.x, cell.y, cell.z.add(attempt.sub(2).mul(latticeSize[2]))))).toVar()
                If(seed.w.greaterThan(0), () => {
                  const seedCell = ivec3(seed.x, seed.y, seed.z.add(seed.w.sub(1).mul(256))).toVar()
                  side.assign(bytesOf(own.load(seedCell)).x.shiftRight(5))
                  If(side.notEqual(carriedSide), () => {
                    tried.assign(true)
                    start.assign(fromCell.mul(vec4(vec3(seedCell), 1)).xyz)
                    gathers.assign(coldGathers)
                  })
                })
              })
              If(tried, () => {
                solve(point, start, side, gathers, attempt.equal(0), (gathering) => {
                  // Where the blend moves nothing, it's read at the posed point itself, so the scan's pose reads just where
                  // Motion none does
                  const read = select(gathering.still, point, at).toVar()
                  If(carriedOn.not(), () => {
                    carriedOn.assign(true)
                    keepTrack(gathering, side, read)
                  })
                  If(attempt.lessThan(2), () => {
                    carriedSide.assign(side)
                  })
                  // It's its side's to read unless the side's flesh has ended at a parted wall
                  If(gathering.parted.not().or(gathering.measure.greaterThanEqual(wallMiddle)), () => {
                    const fields = fieldsAt(read).toVar()
                    If(fields.x.greaterThan(best), () => {
                      best.assign(fields.x)
                      claimFound.assign(true)
                      claimFields.assign(fields)
                      keepTrack(gathering, side, read)
                    })
                  })
                })
                If(attempt.equal(0).and(solved.not()).and(resumable), () => {
                  goOn.assign(true)
                  goOnFrom.assign(at)
                  goOnSide.assign(side)
                })
              })
            })
            If(carriedOn.not(), () => {
              trackValid.assign(false)
            })
          })
          lastPoint.assign(point)
        },
      }
    },
    restNear: (claim, point) => claim.read.add(carriedBy(claim.rows, point.sub(claim.posed))),
    // Guarded, since a normal of no length, where a slope's reads agree, would give a NaN some GPUs carry into the pixel
    posedNormal(turn, normal) {
      const carried = turn[0].mul(normal.x).add(turn[1].mul(normal.y)).add(turn[2].mul(normal.z)).toVar()
      return carried.div(max(length(carried), 1e-6))
    },
    restDirection: (rows, direction) => carriedBy(rows, direction),
    boxField(rest) {
      // Sagittal keeps x at or above its plane, the box's least x; Axial and Coronal keep y and z at or below theirs
      const inside = mix(vec3(farFromCuts), vec3(rest.x.sub(cutMin.x), cutMax.y.sub(rest.y), cutMax.z.sub(rest.z)), openCuts).toVar()
      const distance = min(min(inside.x, inside.y), inside.z)
      const outward = vec3(0, 0, 1).toVar()
      If(inside.x.lessThanEqual(inside.y).and(inside.x.lessThanEqual(inside.z)), () => {
        outward.assign(vec3(-1, 0, 0))
      }).ElseIf(inside.y.lessThanEqual(inside.z), () => {
        outward.assign(vec3(0, 1, 0))
      })
      return { distance, outward }
    },
    bentNear(frame) {
      const distance = float(farFromCuts).toVar()
      const cut = int(-1).toVar()
      If(bentCuts.notEqual(0).and(frame.found), () => {
        const at = vec4(frame.read, 1).toVar()
        // Each cut's distance by each joint's plane, summed by the joints' shares
        const sums = vec3(0).toVar()
        const total = sharesAbout(frame.read, frame.side, (joint, portion) => {
          sums.addAssign(vec3(dot(planeOf(joint, 0), at), dot(planeOf(joint, 1), at), dot(planeOf(joint, 2), at)).mul(portion))
        })
        If(total.greaterThan(0), () => {
          const inside = sums.div(total).toVar()
          // Sagittal first, then Axial, as the box's ties go
          for (const each of [2, 0, 1]) {
            const value = inside[(['x', 'y', 'z'] as const)[each]]
            If(isBent(each).and(value.lessThan(distance)), () => {
              distance.assign(value)
              cut.assign(each)
            })
          }
        })
      })
      return { distance, cut }
    },
    bentOutward(frame, cut) {
      const outward = vec3(0, 0, 1).toVar()
      If(cut.greaterThanEqual(0).and(frame.found), () => {
        const normal = vec3(0).toVar()
        sharesAbout(frame.read, frame.side, (joint, portion) => {
          normal.addAssign(cutPlanes.element(joint.add(cut.mul(jointNames.length))).xyz.mul(portion))
        })
        outward.assign(normal.negate().div(max(length(normal), 1e-6)))
      })
      return outward
    },
    measureNear: (claim, rest) => claim.measure.add(dot(claim.slope, rest.sub(claim.read))),
    wallOutward(rest, side) {
      // The measure's slope at the eight corners of a rig cell's cube about the point, from the wall field among the
      // cells that record each place's nearest's pair, averaged, which is the slope of the field smoothed over the cube
      const sum = vec3(0).toVar()
      Loop(8, ({ i: corner }) => {
        const offset = vec3(float(corner.bitAnd(1)), float(corner.shiftRight(1).bitAnd(1)), float(corner.shiftRight(2).bitAnd(1))).sub(0.5)
        const p = rest.add(offset.mul(cellSize)).toVar()
        const g = toCell.mul(vec4(p, 1)).xyz.sub(0.5).toVar()
        const base = floor(g).toVar()
        const f = g.sub(base).toVar()
        const baseCell = ivec3(base).toVar()
        const nearestCell = baseCell.add(ivec3(step(vec3(0.5), f))).toVar()
        If(inGrid(nearestCell), () => {
          const nearBytes = bytesOf(own.load(nearestCell)).toVar()
          const nearChain = nearBytes.x.shiftRight(5).toVar()
          const nearOther = nearBytes.y.shiftRight(5).toVar()
          If(nearChain.notEqual(noCode).and(nearOther.notEqual(noCode)).and(nearChain.equal(side).or(nearOther.equal(side))), () => {
            const pair = pairOf(nearChain, nearOther).toVar()
            const wallSum = float(0).toVar()
            const wallWeights = float(0).toVar()
            const wallSlope = vec3(0).toVar()
            const nearSlope = vec3(0).toVar()
            Loop(8, ({ i: other }) => {
              const o = ivec3(other.bitAnd(1), other.shiftRight(1).bitAnd(1), other.shiftRight(2).bitAnd(1)).toVar()
              const cell = baseCell.add(o).toVar()
              If(inGrid(cell), () => {
                const bytes = bytesOf(own.load(cell)).toVar()
                If(bytes.y.shiftRight(5).notEqual(noCode).and(pairOf(bytes.x.shiftRight(5), bytes.y.shiftRight(5)).equal(pair)), () => {
                  const of = vec3(o)
                  const w = mix(vec3(1).sub(f), f, of).toVar()
                  const sign = of.mul(2).sub(1)
                  const nearness = vec3(sign.x.mul(w.y).mul(w.z), sign.y.mul(w.x).mul(w.z), sign.z.mul(w.x).mul(w.y))
                  const wall = float(bytes.w)
                  wallSum.addAssign(w.x.mul(w.y).mul(w.z).mul(wall))
                  wallWeights.addAssign(w.x.mul(w.y).mul(w.z))
                  wallSlope.addAssign(nearness.mul(wall))
                  nearSlope.addAssign(nearness)
                })
              })
            })
            const wall = wallSum.div(max(wallWeights, 1e-9))
            const rising = select(nearChain.equal(side), side.lessThan(nearOther), side.lessThan(nearChain))
            const slope = vec4(wallSlope.sub(nearSlope.mul(wall)).div(max(wallWeights, 1e-9)), 0).mul(toCell).xyz
            sum.addAssign(select(rising, slope, slope.negate()))
          })
        })
      })
      // The measure rises into the side's flesh, so the way out is against its slope
      return sum.negate().div(max(length(sum), 1e-6))
    },
    bind(body) {
      const posed = body?.posed ?? null
      rigid.bind(body)
      if (posed === (bound?.body.posed ?? null) && body?.bounds === bound?.body.bounds) return
      const ownTexture = posed?.textures.acquire('own')
      const acrossTexture = posed?.textures.acquire('across')
      unbind()
      own.value = ownTexture ?? emptyOwn
      across.value = acrossTexture ?? emptyAcross
      settledTurns = -1
      if (!body || !posed) return
      const { file, placement } = posed
      if (!latticeHolds(file.size)) throw new Error(`The blended read's lattice can't name every cell of a ${file.size.join(' × ')} rig`)
      const mappings = cellMappings(file, placement)
      let cached = sourcesOf.get(file)
      if (!cached || cached.volume !== body.volume || cached.half.some((v, n) => v !== body.bounds.half[n]) || cached.center.some((v, n) => v !== placement.center[n])) {
        // The body's cells, by the coverage of the level's voxel a cell's centre lies in
        const { volume } = body
        const toTexture = sceneToTexture(volume, body.bounds.center)
        const uvw = new Vector3()
        const [vx, vy, vz] = volume.size
        const isBody = (centre: Vector3) => {
          uvw.copy(centre).applyMatrix4(toTexture)
          const i = Math.min(Math.max(Math.floor(uvw.x * vx), 0), vx - 1)
          const j = Math.min(Math.max(Math.floor(uvw.y * vy), 0), vy - 1)
          const k = Math.min(Math.max(Math.floor(uvw.z * vz), 0), vz - 1)
          return volume.coverage[i + vx * (j + vy * k)] >= bodyByte
        }
        cached = { volume, half: body.bounds.half, center: placement.center, sources: latticeSources(file, mappings, body.bounds.half, isBody) }
        sourcesOf.set(file, cached)
      }
      const least = Math.min(...file.spacing)
      bound = { body, file, sources: cached.sources, cellStep: least }
      toCell.value.copy(mappings.toCell)
      fromCell.value.copy(mappings.fromCell)
      lastCell.value.set(file.size[0] - 1, file.size[1] - 1, file.size[2] - 1)
      const e = mappings.fromCell.elements
      cellSize.value.set(Math.hypot(e[0], e[4], e[8]), Math.hypot(e[1], e[5], e[9]), Math.hypot(e[2], e[6], e[10]))
      cellStep.value = least
    },
    setCuts(box) {
      rigid.setCuts(box)
    },
    pose() {
      if (!bound) return false
      const changed = rigid.pose() || settledTurns < 0
      if (changed) {
        blendPoseNow = blendPose(rigid.skinning, blendPoseNow)
        bakeLattice(lattice2, frames, rigid.frames, bound.sources, blendPoseNow, bound.cellStep)
        packLattice(lattice2, bound.file.size, latticeData)
        latticeTexture.needsUpdate = true
        rigid.setBlendedBoxes(frames.boxes)
        still.value = blendPoseNow.still
        latticeMin.value.fromArray(lattice2.min)
        latticeSpacing.value.fromArray(lattice2.spacing)
        boundsMin.value.fromArray(frames.bounds.min)
        boundsMax.value.fromArray(frames.bounds.max)
        settledTurns = bound.body.posed?.turns ?? 0
      }
      // The cuts' planes may change while the bones don't, as the rigid read takes them
      everyStill.value = blendPoseNow.still === (1 << jointNames.length) - 1 && bentCuts.value === 0
      return changed
    },
    dispose() {
      unbind()
      rigid.dispose()
      emptyOwn.dispose()
      emptyAcross.dispose()
      latticeTexture.dispose()
    },
  }
}
