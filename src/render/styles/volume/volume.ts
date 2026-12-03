import { CustomBlending, OneFactor, OneMinusSrcAlphaFactor } from 'three'
import { NodeMaterial } from 'three/webgpu'
import type { Volume } from '../../../volume/format.ts'
import type { Body } from '../../body/body.ts'
import { createBlendedRead, type BlendedRead } from '../../body/blendedRead.ts'
import { createPosedRead, type PosedRead } from '../../body/posedRead.ts'
import { createBodySampler, type BodySampler, type Channel } from '../../body/sampler.ts'
import { cutBox } from '../../cuts.ts'
import type { Look, VolumeMode } from '../../look.ts'
import { stepShare } from '../quality.ts'
import { createRayQuad, quadMaterial } from '../rayQuad.ts'
import { whenFirstDrawn, type StyleContext, type StyleDrawing } from '../style.ts'
import { modeIndex, sourceIndex, volumeMarch, type VolumeMarch } from './march.ts'

// The Volume style: the body's 3D texture marched from the ray quad, in the mode, window and quality the look sets. A
// posed body is marched by a material of its own, made the first time one is drawn, which reads it through the blended
// read, its flesh bending with the bones about it, or through the rigid one, each point moving with one joint, as the
// stage says; the quad wears whichever the body asks for, so a body with no pose is drawn by the material it always was.
// Each posed march has a second material, made the first time a cut placed in a pose other than the scan's is open and
// kept, which tests such a cut by each joint's planes of it; the quad wears it while one is open, so every other frame
// is drawn as fast as it was before cuts were held so

// The quad is drawn after everything else, so that what the march lays over is all there
const quadRenderOrder = 1000
// The window's ends are kept at least this far apart, since a step function would be undefined where they met
const leastWindow = 1e-3

// The march lays what it gathers over what's behind, with its colour already multiplied by what it covers, so it tests
// and writes no depth and is drawn last
function marchMaterial(colorNode: VolumeMarch['colorNode']) {
  const material = new NodeMaterial()
  material.colorNode = colorNode
  material.transparent = true
  material.depthTest = false
  material.depthWrite = false
  material.fog = false
  material.blending = CustomBlending
  material.blendSrc = OneFactor
  return material
}

export function createVolume({ webgpu, cue, events, reads }: StyleContext): StyleDrawing {
  const sampler = createBodySampler({ coverage: false })
  const march = volumeMarch(sampler, cue)
  const material = marchMaterial(march.colorNode)
  // It's hidden until a body gives it a texture
  const quad = createRayQuad(material)
  quad.renderOrder = quadRenderOrder
  quad.visible = false

  // Each posed march, its read and its sampler, which reads the coverage as well, made once a posed body is first drawn
  // so, and the posed body it reads, with what its fourth channel holds; and its material for a cut placed in another
  // pose, made once one is first open
  type Posing = {
    read: PosedRead | BlendedRead
    sampler: BodySampler
    march: VolumeMarch
    material: NodeMaterial
    planesMaterial: NodeMaterial | null
    bound: { body: Body; channel: Channel } | null
  }
  const posings: { rigid: Posing | null; blended: Posing | null } = { rigid: null, blended: null }
  const posingOf = (kind: 'rigid' | 'blended') => {
    const made = posings[kind]
    if (made) return made
    const posedSampler = createBodySampler({ coverage: true })
    let read: PosedRead | BlendedRead
    let posedMarch: VolumeMarch
    if (kind === 'blended') {
      const blendedRead = createBlendedRead()
      read = blendedRead
      posedMarch = volumeMarch(posedSampler, cue, undefined, blendedRead)
    } else {
      const rigidRead = createPosedRead()
      read = rigidRead
      posedMarch = volumeMarch(posedSampler, cue, rigidRead)
    }
    const posedMaterial = quadMaterial(marchMaterial(posedMarch.colorNode))
    posedMaterial.blendDst = material.blendDst
    const posing: Posing = { read, sampler: posedSampler, march: posedMarch, material: posedMaterial, planesMaterial: null, bound: null }
    posings[kind] = posing
    return posing
  }
  const kinds = ['rigid', 'blended'] as const
  // The material a posed march draws its frame by: the one that tests the planes while a cut placed in another pose is
  // open, made the first time it's asked for, and the other at all other times
  const materialOf = (made: Posing) => {
    if (!made.march.planesOpen()) return made.material
    if (!made.planesMaterial) {
      made.planesMaterial = quadMaterial(marchMaterial(made.march.planesColorNode()))
      made.planesMaterial.blendDst = made.material.blendDst
    }
    return made.planesMaterial
  }

  // The volume whose texture the march reads, with what its fourth channel holds, and the mode the materials blend for
  let bound: { volume: Volume; channel: Channel } | null = null
  let blended: VolumeMode | null = null

  // Sets a march from the look: the box the cuts leave of the bounds, which clips every ray and bounds its steps, or
  // which a posed march cuts the scan by; the steps, sized by Quality and, for the automatic step, by the backend
  // drawing; and the rest straight to its uniforms, the window's high end kept above its low
  const setMarch = (each: VolumeMarch, body: Body | null, look: Look) => {
    const { mode, density, windowLow, windowHigh, quality, shading, grey, opacity } = look.volume
    if (body) each.setCuts(cutBox(body.bounds.half, look.cuts))
    each.setStep(stepShare(quality, webgpu))
    each.mode.value = modeIndex[mode]
    each.densitySource.value = sourceIndex[density]
    each.opacity.value = opacity
    each.windowLow.value = windowLow
    each.windowHigh.value = Math.max(windowHigh, windowLow + leastWindow)
    each.shading.value = shading
    each.grey.value = grey
  }

  return {
    object: quad,
    update(body, look) {
      const { mode, density } = look.volume

      // The colour with the density, or with the MRI in the density's place while the Density is the MRI
      const channel: Channel = density === 'mri' && body?.volume.mri !== undefined ? 'mri' : 'density'
      if (bound?.volume !== body?.volume || (bound && bound.channel !== channel)) {
        sampler.bind(body, channel)
        bound = body ? { volume: body.volume, channel } : null
        quad.visible = body !== null
        if (body) {
          const { volume } = body
          march.setSpacing(volume.spacing)
          whenFirstDrawn(quad, () => events.drawn(volume))
        }
      }
      // A posed body is read through its rig by the posed march the stage asks for, which takes the body up again
      // whenever the body or its binding changes, and lets it go when the pose does or the other march is asked for. The
      // unposed march keeps the body's textures meanwhile, so that a pose on and off rebuilds none
      const posing = body?.posed ? body : null
      const reading = reads.blended ? 'blended' : 'rigid'
      for (const kind of kinds) {
        const target = kind === reading ? posing : null
        const made = target ? posingOf(kind) : posings[kind]
        if (!made) continue
        if (made.bound?.body !== target || (target && made.bound.channel !== channel)) {
          made.sampler.bind(target, channel)
          made.read.bind(target)
          made.bound = target ? { body: target, channel } : null
          if (target) made.march.setSpacing(target.volume.spacing)
        }
      }
      const shown = posing ? materialOf(posingOf(reading)) : material
      if (quad.material !== shown) quad.material = shown

      setMarch(march, body, look)
      for (const kind of kinds) {
        const made = posings[kind]
        if (made) setMarch(made.march, made.bound?.body ?? null, look)
      }

      // Over, x-ray and MIP lay a premultiplied colour over what's behind, and the glow is added to it whole. three's
      // additive blending would scale the glow by its alpha first, so the factors are given outright
      if (blended !== mode) {
        blended = mode
        material.blendDst = mode === 'glow' ? OneFactor : OneMinusSrcAlphaFactor
        material.needsUpdate = true
      }
      for (const kind of kinds) {
        const made = posings[kind]
        if (!made) continue
        for (const each of [made.material, made.planesMaterial]) {
          if (each && each.blendDst !== material.blendDst) {
            each.blendDst = material.blendDst
            each.needsUpdate = true
          }
        }
      }
    },
    // The posed march drawn follows the bones once they've turned since it last did, and the cuts as the stage placed
    // them, by the material for them
    beforeFrame() {
      for (const kind of kinds) {
        const made = posings[kind]
        if (!made?.bound) continue
        made.march.pose()
        const shown = materialOf(made)
        if (quad.material !== shown) quad.material = shown
      }
    },
    dispose() {
      quad.geometry.dispose()
      material.dispose()
      sampler.dispose()
      for (const kind of kinds) {
        const made = posings[kind]
        if (!made) continue
        made.material.dispose()
        made.planesMaterial?.dispose()
        made.sampler.dispose()
        made.read.dispose()
      }
    },
  }
}
