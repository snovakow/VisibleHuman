import { Matrix4, Vector3, Vector4 } from 'three'
import type { SceneAxes, Triple, Volume } from '../volume/format.ts'

// The camera rays the ray quad's styles march, and the mapping from the scene to the body's 3D texture, on the CPU: the
// TSL in rayQuad.ts mirrors the ray and the slab test, and the march reads the mapping as the matrix built here, so
// that what the tests prove here is what the shaders do

// A direction's components are kept at least this far from zero, so that a face parallel to the ray is never a
// division by zero
export const leastDirection = 1e-6

interface Ray {
  origin: Vector3
  direction: Vector3
  // The ray's direction in view space, whose z is negative in front of the camera, so that a distance t along the ray
  // has the view depth −t × viewDir.z
  viewDir: Vector3
}

// The ray from a perspective camera through a point of its view, given in clip space from −1 to 1 across and up,
// from the inverse of its projection matrix and its world matrix
export function cameraRay(ndc: readonly [number, number], projectionInverse: Matrix4, world: Matrix4): Ray {
  const far = new Vector4(ndc[0], ndc[1], 1, 1).applyMatrix4(projectionInverse)
  const viewDir = new Vector3(far.x, far.y, far.z).divideScalar(far.w).normalize()
  const direction = new Vector4(viewDir.x, viewDir.y, viewDir.z, 0).applyMatrix4(world)
  return {
    origin: new Vector3().setFromMatrixPosition(world),
    direction: new Vector3(direction.x, direction.y, direction.z).normalize(),
    viewDir,
  }
}

// The distances along a ray at which it enters and leaves a box, by the slab test: along each axis the nearer and
// the farther of its two faces' crossings, the entry the latest of the nearer and the exit the earliest of the
// farther. The ray misses where the exit comes before the entry; a ray starting inside enters at a negative distance
export function slab(origin: Vector3, direction: Vector3, min: Triple, max: Triple) {
  let tEnter = -Infinity
  let tExit = Infinity
  const o = [origin.x, origin.y, origin.z]
  const d = [direction.x, direction.y, direction.z]
  for (let axis = 0; axis < 3; axis++) {
    const nudged = (d[axis] < 0 ? -1 : 1) * Math.max(Math.abs(d[axis]), leastDirection)
    const toLow = (min[axis] - o[axis]) / nudged
    const toHigh = (max[axis] - o[axis]) / nudged
    tEnter = Math.max(tEnter, Math.min(toLow, toHigh))
    tExit = Math.min(tExit, Math.max(toLow, toHigh))
  }
  return { tEnter, tExit }
}

// What the mapping reads of a volume: its grid and the axes it's drawn along
export type Mapped = Pick<Volume, 'size' | 'spacing' | 'axes'>

// The scene's axes in the order x, y, z, each with the grid axis it follows and its sign, for the two mappings below
function sceneAxes({ x, y, z }: SceneAxes) {
  return [x, y, z]
}

// The affine mapping from a point in the scene, in millimetres and centred on the body's bounds as the splats are, to
// the texture's coordinates, which run from 0 to 1 along i, j and k with the voxels' centres half a voxel in from the
// edges. A scene coordinate along an axis is that axis's grid coordinate times its sign and spacing, less the bounds'
// centre, so the grid coordinate is the sign times the centred coordinate plus the centre over the spacing
export function sceneToTexture(volume: Mapped, center: Triple): Matrix4 {
  const { size, spacing } = volume
  const matrix = new Matrix4().makeScale(0, 0, 0)
  const elements = matrix.elements
  sceneAxes(volume.axes).forEach((axis, scene) => {
    const grid = axis.source
    const perMm = axis.sign / (spacing[grid] * size[grid])
    // Column-major: the element in row `grid`, column `scene`, and the translation in column 3
    elements[scene * 4 + grid] = perMm
    elements[12 + grid] = perMm * center[scene] + 0.5 / size[grid]
  })
  return matrix
}

// The affine mapping from a point in the scene of a level, placed as given, to the cells of another grid in the source
// frame, the rig file's, which is the default level's alone: along each of the grid's axes, the point's place in cells
// from cell 0's centre, and a half, so that its floor is the index of the cell nearest the point. On the default level
// it is the texture's coordinates times the grid's size; on a finer level its cells are the finer voxels' twice over
export function sceneToCell(placement: Pick<Volume, 'axes' | 'origin'> & { center: Triple }, grid: { spacing: Triple; origin: Triple }): Matrix4 {
  const matrix = new Matrix4().makeScale(0, 0, 0)
  const elements = matrix.elements
  sceneAxes(placement.axes).forEach((axis, scene) => {
    const cell = axis.source
    // A scene coordinate is the sign times the source's offset from the level's voxel 0, less the bounds' centre
    const perMm = axis.sign / grid.spacing[cell]
    elements[scene * 4 + cell] = perMm
    elements[12 + cell] = (placement.origin[cell] - grid.origin[cell]) / grid.spacing[cell] + perMm * placement.center[scene] + 0.5
  })
  return matrix
}

// The texture's coordinates of a point in the scene
export function textureCoordinate(volume: Mapped, center: Triple, point: Vector3): Vector3 {
  return point.clone().applyMatrix4(sceneToTexture(volume, center))
}

// The box the whole grid fills in the scene, centred on the body's bounds: from the outer face of the first voxel
// along each grid axis to the outer face of the last
export function textureBox(volume: Mapped, center: Triple): { min: Triple; max: Triple } {
  const { size, spacing } = volume
  const min: number[] = []
  const max: number[] = []
  sceneAxes(volume.axes).forEach((axis, scene) => {
    const grid = axis.source
    const a = axis.sign * -0.5 * spacing[grid] - center[scene]
    const b = axis.sign * (size[grid] - 0.5) * spacing[grid] - center[scene]
    min[scene] = Math.min(a, b)
    max[scene] = Math.max(a, b)
  })
  return { min: [min[0], min[1], min[2]], max: [max[0], max[1], max[2]] }
}

// How much of what's behind it a step through bone covers: by how far the density stands over the Bone threshold at
// the step's end, as a share of its scale, and by the step's length in voxels. The cover is an optical depth's, so
// two steps cover together what one step of their summed depth would, however a ray's steps divide the bone, and bone
// barely over the threshold covers little; that is what keeps thin bone steady as the view turns, where bone counted
// at its surface is there or not by where the steps fall. boneCover is the optical depth of a voxel's depth of bone
// that stands the whole scale over the threshold: bone a fifth of the scale over, as the shaft of a long bone is even
// at a threshold of 110, is solid within half a voxel. The TSL tracer does the same with the density read from the
// texture
export const boneCover = 60

export function boneCovering(over: number, voxels: number): number {
  return 1 - Math.exp(-Math.max(over, 0) * voxels * boneCover)
}

// What's left of the Layers for a hit on the skin to count by, given the layers of skin laid so far, each by how
// solidly it stood: all of it while a whole layer is left, and the share that's left of the last, so that what lies
// behind a layer that barely falls short of standing in full fades in with the shortfall, where a count cut off at the
// whole would show all of it or none. Once less than leastLayer is left the tracer lays no more skin, and ends the ray
// there unless it traces the bone, which no count of layers hides
export const leastLayer = 0.01

export function layersLeft(layers: number, laid: number): number {
  return Math.min(Math.max(layers - laid, 0), 1)
}

// The traced skin's standing and its steps, which the TSL tracer and the blended trace's walk on the CPU
// (traceSkin in blendedRays.ts) share.
// A crossing of the skin counts by how solidly the skin stands there: how far the coverage gets from the body decision
// on each side of the crossing, the nearer side deciding. A ray that grazes the skin crosses in and straight out again
// without the field ever rising far, as does one through a wisp of tissue or across a thin gap, and a surface drawn
// there at full strength shows as a speck that comes and goes with the pixel and the view: dotted outlines, sparkle
// wherever the Rim lights a sliver, and stair-stepped edges. So a crossing counts in full only where the field stands
// this far from zero on both sides, and for less as it stands less, down to nothing where the ray only touches the
// surface, which smooths every silhouette over about half a voxel. The coverage stands half its scale from the surface
// at most
export const skinStanding = 0.25
// How far ahead of a crossing the ray looks for the skin's field to stand, in voxels, at so many reads to a voxel,
// stopping once it stands in full
export const skinLook = 4
export const looksPerVoxel = 4
// Through empty space the ray takes the step Quality sets, and this share of it wherever a surface it traces could lie
// within a step: the skin where the coverage is neither none nor whole, and the bone wherever there's any density at
// all, since bone a voxel thick is stepped over at a whole step as often as it's found
export const bodyStride = 0.5
// A texture's value below which there's nothing there, half a level of its scale, and above which the coverage is whole
export const leastTexel = 0.5 / 255
export const wholeTexel = 1 - leastTexel

// How many times the tracer halves the span between the last sample outside a surface and the first inside it, which
// finds the crossing within the step over 2⁶
export const bisectionSteps = 5

// The distance along a ray at which a field crosses zero, between a distance before the crossing and one after it, by
// halving the span: each halving keeps the half whose ends lie on opposite sides, judged by whether the field is at
// or above zero as it was at the near end. The crossing is the last span's midpoint. The TSL tracer does the same
// with the field read from the texture
export function bisect(field: (t: number) => number, before: number, after: number, steps = bisectionSteps): number {
  let low = before
  let high = after
  const insideAtLow = field(low) >= 0
  for (let n = 0; n < steps; n++) {
    const mid = (low + high) / 2
    if ((field(mid) >= 0) === insideAtLow) low = mid
    else high = mid
  }
  return (low + high) / 2
}
