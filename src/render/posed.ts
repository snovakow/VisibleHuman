import { jointPlaneCount } from '../rig/cutPose.ts'
import { bindSkeleton, type Bound, type Placement } from '../rig/pose.ts'
import type { RigFile } from '../rig/rigFile.ts'
import { createRigSkeleton, type RigSkeleton } from '../rig/skeleton.ts'
import type { Volume } from '../volume/format.ts'
import type { Bounds } from '../volume/levels.ts'
import { createRigTextures, type RigTextures } from './body/rigTextures.ts'

// A body's rig bound for drawing it posed: the rig file, the skeleton bound to where this level of the body is placed
// in the scene, three's bones for it, a key the surface worker knows the rig by, and the rig file's textures for the
// styles that read it point by point. A style that draws a body posed skins it to these bones, whose rotations the
// motion sets frame by frame without the body changing

// The three cuts as a posed body is tested by them, Axial, Coronal and Sagittal: each cut's plane as each joint carries
// it back to the scan from the pose the cut is tested in (cutPose.ts), which the stage sets for the binding and a style
// reads as it readies a frame. A point of the scan with its joints and shares lies inside a cut where its joints'
// planes, summed by its shares, are at least 0 at it. With Hold, the pose drawn when the cut was placed, so the cut is
// flat in the scene in that pose and the same section of the anatomy in every other; without it, the pose drawn, so the
// cut stands in the scene as the body moves through it; and the scan's for a cut placed with no motion or as the body
// was scanned, or at 0, where every joint's plane is the cut's own
export interface PosedCuts {
  // jointPlaneCount numbers for each cut, one after another
  planes: Float32Array
  // Whether each cut is tested in a pose other than the scan's, so a style may test an unbent one by its plane alone
  bent: [boolean, boolean, boolean]
  // Raised whenever a cut's planes change, each cut's own and one for any, so a style keeping something made from them
  // can tell it's out of date
  versions: [number, number, number]
  version: number
  // Whether the cuts are held to the anatomy, or stand in the scene as the bones turn
  held: boolean
}

export interface Posed {
  file: RigFile
  placement: Placement
  bound: Bound
  skeleton: RigSkeleton
  key: string
  // How many times the bones have turned, so a style that keeps something posed can tell it's out of date
  turns: number
  // Built only when a style asks for one, and disposed of by whoever lets the binding go
  textures: RigTextures
  cuts: PosedCuts
}

let bindings = 0

export function bindPosed(volume: Volume, bounds: Bounds, file: RigFile): Posed {
  const placement: Placement = { axes: volume.axes, origin: volume.origin, center: bounds.center }
  const bound = bindSkeleton(file.rig, placement)
  return {
    file,
    placement,
    bound,
    skeleton: createRigSkeleton(bound),
    key: `${volume.body}/${++bindings}`,
    turns: 0,
    textures: createRigTextures(file),
    cuts: { planes: new Float32Array(jointPlaneCount * 3), bent: [false, false, false], versions: [0, 0, 0], version: 0, held: true },
  }
}

// Brings the bones' world matrices and the skeleton's up to date with the rotations the motion has set, the root
// where the scan holds it, since the clips play in place, and counts the turn for the styles that keep something
// posed. It allocates nothing, as it runs every frame a motion plays
export function settlePosed(posed: Posed) {
  const { root, skeleton } = posed.skeleton
  root.position.copy(posed.bound.offsets.hips)
  root.updateMatrixWorld(true)
  skeleton.update()
  posed.turns++
}
