import { Matrix4, Quaternion, Vector3 } from 'three'
import type { Triple } from '../volume/format.ts'
import type { Bound } from './pose.ts'
import { jointNames, skeletonShape, type JointName } from './rig.ts'

// A cut's plane in a pose, as each joint carries it back to the scan. A cut is flat in the scene in the pose it was
// placed in and the same section of the anatomy in every other, so a point of the scan is tested where that pose
// carries it: with its joints j and shares w, it stands at Σ w_j M_j r, M_j being joint j's skinning matrix in that
// pose, and lies inside a plane p where p · (Σ w_j M_j r) = Σ w_j (M_jᵀ p) · r is at least 0. Each joint's own image of
// the plane, M_jᵀ p, is a plane in the scan; a point's distance is its joints' planes at it, summed by its shares. So a
// cut is one plane for each joint, set once when the cut is placed, and nothing of its pose's matrices is needed where
// the cut is tested. A joint's matrix is rigid, so each joint's plane is a unit plane: the sum reads in millimetres
// where one joint holds the point, and a little short of them between two turned apart. In the scan's pose every
// joint's plane is the cut's own. Pure, so the stage, the mesh worker, the splats and the tests share it

// A plane as the cuts give one: a point p is kept where dot(normal, p) + constant is at least 0
export interface Plane {
  normal: Triple
  constant: number
}

// A plane's numbers for each joint: its normal's three and its constant, one joint after another in jointNames' order
export const planeStride = 4
export const jointPlaneCount = jointNames.length * planeStride

// The rotations a pose turns each joint by, as the skeleton holds them
export type Rotations = Record<JointName, Quaternion>

// Each joint's skinning matrix in a pose given by its rotations, the root where the scan holds it as the clips play in
// place, written into the matrices given in jointNames' order, so that a pose read every frame makes nothing. As
// skinningMatrices in pose.ts gives them
const unit = new Vector3(1, 1, 1)
const local = new Matrix4()
const parents = jointNames.map((name) => {
  const { parent } = skeletonShape[name]
  return parent ? jointNames.indexOf(parent) : -1
})
export function poseMatrices(bound: Bound, rotations: Readonly<Record<JointName, Quaternion>>, into: Matrix4[], world: Matrix4[]): Matrix4[] {
  for (let n = 0; n < jointNames.length; n++) {
    const name = jointNames[n]
    const parent = parents[n]
    local.compose(bound.offsets[name], rotations[name], unit)
    if (parent >= 0) world[n].multiplyMatrices(world[parent], local)
    else world[n].copy(local)
    into[n].multiplyMatrices(world[n], bound.bindInverse[name])
  }
  return into
}

// How near each rotation must be to the scan's, as the largest difference of a quaternion's four numbers, for a pose to
// be the scan's: well over what a clip's single-precision keys round a turn to, about 6e-8, and well under a turn
// anyone would see, so a cut placed as the body was scanned is tested as one placed with no motion at all, exactly
const scanTolerance = 1e-6
export function isScanPose(bound: Bound, rotations: Readonly<Record<JointName, Quaternion>>): boolean {
  return jointNames.every((name) => {
    const a = rotations[name]
    const b = bound.scan[name]
    // A quaternion and its negative are the same turn
    const sign = a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w < 0 ? -1 : 1
    return (
      Math.abs(a.x - sign * b.x) < scanTolerance &&
      Math.abs(a.y - sign * b.y) < scanTolerance &&
      Math.abs(a.z - sign * b.z) < scanTolerance &&
      Math.abs(a.w - sign * b.w) < scanTolerance
    )
  })
}

// Each joint's image of a plane in a pose, M_jᵀ p, written at the offset given: a matrix's columns, as three keeps its
// elements, each dotted with the plane. With no matrices, the scan's pose, every joint's plane is the plane itself
export function jointPlanes(plane: Plane, matrices: readonly Matrix4[] | null, into: Float32Array, offset = 0) {
  const [a, b, c] = plane.normal
  const d = plane.constant
  for (let n = 0; n < jointNames.length; n++) {
    const at = offset + n * planeStride
    if (!matrices) {
      into[at] = a
      into[at + 1] = b
      into[at + 2] = c
      into[at + 3] = d
      continue
    }
    const e = matrices[n].elements
    into[at] = e[0] * a + e[1] * b + e[2] * c + e[3] * d
    into[at + 1] = e[4] * a + e[5] * b + e[6] * c + e[7] * d
    into[at + 2] = e[8] * a + e[9] * b + e[10] * c + e[11] * d
    into[at + 3] = e[12] * a + e[13] * b + e[14] * c + e[15] * d
  }
}

// How far inside a cut a point of the scan lies, in the cut's pose: its joints' planes at it, summed by its shares.
// The joints and shares are read from `at` on, `count` of them, as the styles keep them four a point
export function heldDistance(
  planes: ArrayLike<number>,
  offset: number,
  joints: ArrayLike<number>,
  weights: ArrayLike<number>,
  at: number,
  count: number,
  x: number,
  y: number,
  z: number,
): number {
  let sum = 0
  for (let m = 0; m < count; m++) {
    const w = weights[at + m]
    if (w === 0) continue
    const p = offset + joints[at + m] * planeStride
    sum += w * (planes[p] * x + planes[p + 1] * y + planes[p + 2] * z + planes[p + 3])
  }
  return sum
}
