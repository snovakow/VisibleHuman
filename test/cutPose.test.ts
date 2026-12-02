import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { gunzipSync } from 'node:zlib'
import { Matrix4, Vector3 } from 'three'
import { readAnglePose, rotationsOfAngles } from '../src/motion/angles.ts'
import { cutPlanes } from '../src/render/cuts.ts'
import { heldDistance, isScanPose, jointPlaneCount, jointPlanes, poseMatrices } from '../src/rig/cutPose.ts'
import { skinningAt, skinPoint } from '../src/rig/inverse.ts'
import { bindSkeleton, scanPose, skinningMatrices, type Placement, type Pose } from '../src/rig/pose.ts'
import { jointNames } from '../src/rig/rig.ts'
import { noChain, readRigFile } from '../src/rig/rigFile.ts'
import { readVolume } from '../src/volume/format.ts'
import { bodyBounds } from '../src/volume/levels.ts'

// A cut's plane as each joint carries it back to the scan (src/rig/cutPose.ts), against the reference: the point
// skinned into the pose by skinPoint (src/rig/inverse.ts) and measured against the plane there, on each body's
// committed rig file

const read = (path: string) => new Uint8Array(gunzipSync(readFileSync(new URL(path, import.meta.url))))

// How near the summed joints' planes must come to the plane at the skinned point, in millimetres
const tolerance = 0.001

for (const body of ['male', 'female']) {
  const volume = readVolume(read(`../public/volume/${body}-4mm.bin`))
  const file = readRigFile(read(`../public/volume/${body}.rig.bin`))
  const bounds = bodyBounds(volume)
  const placement: Placement = { axes: volume.axes, origin: volume.origin, center: bounds.center }
  const bound = bindSkeleton(file.rig, placement)
  const poseOf = (name: string): Pose => {
    const json: unknown = JSON.parse(readFileSync(new URL(`../public/motion/${name}.json`, import.meta.url), 'utf8'))
    return { rotations: rotationsOfAngles(readAnglePose(json, name)), root: bound.offsets.hips.clone() }
  }
  // The cuts as the panel sets them, each open
  const planes = cutPlanes(bounds.half, { axial: 0.27, coronal: 0.55, sagittal: 0.4 })

  // Points of the scan with their joints and shares: the rig's cells' centres, a sample of them, and places between
  // cells, where eight cells' joints blend
  const points: Vector3[] = []
  const [nx, ny, nz] = file.size
  const sceneOf = (i: number, j: number, k: number) => {
    const source = [file.origin[0] + i * file.spacing[0], file.origin[1] + j * file.spacing[1], file.origin[2] + k * file.spacing[2]]
    const scene = new Vector3()
    const { x, y, z } = placement.axes
    ;[x, y, z].forEach((axis, n) => scene.setComponent(n, axis.sign * (source[axis.source] - placement.origin[axis.source]) - placement.center[n]))
    return scene
  }
  for (let n = 0, seen = 0; n < nx * ny * nz; n++) {
    if (file.cells.chain[n] === noChain || seen++ % 1499 !== 0) continue
    const i = n % nx
    const j = Math.floor(n / nx) % ny
    const k = Math.floor(n / (nx * ny))
    points.push(sceneOf(i, j, k), sceneOf(i + 0.37, j + 0.61, k + 0.23))
  }

  for (const name of ['arms-out', 'knee-up', 'sitting', 't-pose']) {
    void test(`on the ${body} in ${name}, each point's joints' planes summed by its shares are the plane at where the pose carries it`, () => {
      const pose = poseOf(name)
      const byName = skinningMatrices(bound, pose)
      const matrices = jointNames.map((each) => byName[each])
      const made = poseMatrices(bound, pose.rotations, jointNames.map(() => new Matrix4()), jointNames.map(() => new Matrix4()))
      made.forEach((matrix, n) => assert.ok(matrix.elements.every((value, e) => Math.abs(value - matrices[n].elements[e]) < 1e-9), `${jointNames[n]}'s matrix`))
      assert.equal(isScanPose(bound, pose.rotations), false)
      const joint = new Float32Array(jointPlaneCount * 3)
      planes.forEach((plane, c) => jointPlanes(plane, made, joint, c * jointPlaneCount))
      let tested = 0
      let worst = 0
      for (const point of points) {
        const skinning = skinningAt(file, placement, point)
        if (!skinning) continue
        const moved = skinPoint(matrices, skinning, point)
        planes.forEach((plane, c) => {
          const expected = plane.normal[0] * moved.x + plane.normal[1] * moved.y + plane.normal[2] * moved.z + plane.constant
          const got = heldDistance(joint, c * jointPlaneCount, skinning.joints, skinning.weights, 0, skinning.joints.length, point.x, point.y, point.z)
          worst = Math.max(worst, Math.abs(got - expected))
        })
        tested++
      }
      assert.ok(tested > 1000, `only ${tested} points`)
      assert.ok(worst < tolerance, `the planes differ by ${worst} mm`)
    })
  }

  void test(`on the ${body}, a cut placed in the scan's pose is the cut's own plane at every joint`, () => {
    const scan = scanPose(bound)
    assert.equal(isScanPose(bound, scan.rotations), true)
    const made = poseMatrices(bound, scan.rotations, jointNames.map(() => new Matrix4()), jointNames.map(() => new Matrix4()))
    const posed = new Float32Array(jointPlaneCount)
    const none = new Float32Array(jointPlaneCount)
    jointPlanes(planes[1], made, posed)
    jointPlanes(planes[1], null, none)
    posed.forEach((value, n) => assert.ok(Math.abs(value - none[n]) < 1e-4, `number ${n} differs`))
    for (let n = 0; n < jointNames.length; n++) assert.deepEqual([...none.subarray(n * 4, n * 4 + 4)], [...planes[1].normal, planes[1].constant].map(Math.fround))
  })
}
