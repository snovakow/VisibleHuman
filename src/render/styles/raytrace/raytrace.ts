import { CustomBlending, NoBlending, OneFactor, OneMinusSrcAlphaFactor } from 'three'
import { NodeMaterial } from 'three/webgpu'
import type { Volume } from '../../../volume/format.ts'
import type { Body } from '../../body/body.ts'
import { createBlendedRead, type BlendedRead } from '../../body/blendedRead.ts'
import { createPosedRead, type PosedRead } from '../../body/posedRead.ts'
import { createBodySampler, type BodySampler, type Channel } from '../../body/sampler.ts'
import { cutBox } from '../../cuts.ts'
import type { Look } from '../../look.ts'
import { stepShare } from '../quality.ts'
import { createRayQuad, quadMaterial } from '../rayQuad.ts'
import { whenFirstDrawn, type StyleContext, type StyleDrawing } from '../style.ts'
import { raytrace, traceIndex, type Raytrace } from './trace.ts'

// The Raytrace style: the skin and the bone traced through the body's 3D textures from the ray quad, with the
// surfaces, layers, shadows and light the look sets. A posed body is traced by a material of its own, made the first
// time one is drawn, which reads it through the blended read, its flesh bending with the bones about it, or through the
// rigid one, each point moving with one joint, as the stage says; the quad wears whichever the body asks for, so a body
// with no pose is drawn by the material it always was. Each posed trace has a second material, made the first time a
// cut placed in a pose other than the scan's is open and kept, which tests such a cut by each joint's planes of it; the
// quad wears it while one is open, so every other frame is drawn as fast as it was before cuts were held so

// Below full Opacity the quad is drawn with the transparent things, after everything opaque, so that what the skin
// lets through is all there
const quadRenderOrder = 1000

// The trace writes the depth of the first surface it meets and tests against what's drawn before it, so the surfaces
// and anything else in the scene hide one another where each is nearer
function traceMaterial(tracer: Pick<Raytrace, 'colorNode' | 'depthNode'>) {
  const material = new NodeMaterial()
  material.colorNode = tracer.colorNode
  material.depthNode = tracer.depthNode
  material.depthTest = true
  material.depthWrite = true
  material.fog = false
  material.blendSrc = OneFactor
  material.blendDst = OneMinusSrcAlphaFactor
  return material
}

export function createRaytrace({ webgpu, cue, events, reads }: StyleContext): StyleDrawing {
  // The trace reads the two fields at every step, together, and the colour only where a ray meets a surface
  const sampler = createBodySampler({ coverage: false, fields: true })
  const tracer = raytrace(sampler, cue)
  const material = traceMaterial(tracer)
  // It's hidden until a body gives it its textures
  const quad = createRayQuad(material)
  quad.renderOrder = quadRenderOrder
  quad.visible = false

  // Each posed trace, its read and its sampler, made once a posed body is first drawn so, the posed body it reads, with
  // what the colour's fourth channel holds, and whether its materials are set to blend; and its material for a cut
  // placed in another pose, made once one is first open
  type Posing = {
    read: PosedRead | BlendedRead
    sampler: BodySampler
    tracer: Raytrace
    material: NodeMaterial
    planesMaterial: NodeMaterial | null
    bound: { body: Body; channel: Channel } | null
    blending: boolean | null
  }
  const posings: { rigid: Posing | null; blended: Posing | null } = { rigid: null, blended: null }
  const posingOf = (kind: 'rigid' | 'blended') => {
    const made = posings[kind]
    if (made) return made
    const posedSampler = createBodySampler({ coverage: false, fields: true })
    let read: PosedRead | BlendedRead
    let posedTracer: Raytrace
    if (kind === 'blended') {
      const blendedRead = createBlendedRead()
      read = blendedRead
      posedTracer = raytrace(posedSampler, cue, undefined, blendedRead)
    } else {
      const rigidRead = createPosedRead()
      read = rigidRead
      posedTracer = raytrace(posedSampler, cue, rigidRead)
    }
    const posing: Posing = {
      read,
      sampler: posedSampler,
      tracer: posedTracer,
      material: quadMaterial(traceMaterial(posedTracer)),
      planesMaterial: null,
      bound: null,
      blending: null,
    }
    posings[kind] = posing
    return posing
  }
  const kinds = ['rigid', 'blended'] as const

  // The volume whose textures the trace reads, with what the colour's fourth channel holds, and whether the material
  // is set to blend
  let bound: { volume: Volume; channel: Channel } | null = null
  let blending: boolean | null = null

  // Sets a trace from the look: the box the cuts leave of the bounds, which clips every ray and bounds its steps, or
  // which a posed trace cuts the scan by; the steps, sized by Quality and, for the automatic step, by the backend
  // drawing; and the rest straight to its uniforms. The brain's surface is the same field's as the bone's, at the MRI's
  // threshold
  const setTracer = (each: Raytrace, body: Body | null, look: Look) => {
    const { trace, layers, shadows, lightAzimuth, lightElevation, boneThreshold, mriThreshold, rim, opacity, quality } = look.raytrace
    if (body) each.setCuts(cutBox(body.bounds.half, look.cuts))
    each.setStep(stepShare(quality, webgpu))
    each.opacity.value = opacity
    each.trace.value = traceIndex[trace]
    each.layers.value = layers
    each.shadows.value = shadows
    each.setLight(lightAzimuth, lightElevation)
    each.boneThreshold.value = (trace === 'brain' ? mriThreshold : boneThreshold) / 255
    each.rim.value = rim
  }

  // At full Opacity the skin is solid and the quad is drawn as an opaque thing, writing its depth and blending nothing.
  // Below it the quad is drawn with the transparent things and lays its premultiplied colour, the layers already
  // composited, over what's behind, still writing the depth of the first surface
  const blend = (each: NodeMaterial, translucent: boolean) => {
    each.transparent = translucent
    each.blending = translucent ? CustomBlending : NoBlending
    each.needsUpdate = true
  }
  // The material a posed trace draws its frame by: the one that tests the planes while a cut placed in another pose is
  // open, made the first time it's asked for, and the other at all other times
  const materialOf = (made: Posing) => {
    if (!made.tracer.planesOpen()) return made.material
    if (!made.planesMaterial) {
      made.planesMaterial = quadMaterial(traceMaterial({ colorNode: made.tracer.colorNode, depthNode: made.tracer.planesDepthNode() }))
      if (made.blending !== null) blend(made.planesMaterial, made.blending)
    }
    return made.planesMaterial
  }

  return {
    object: quad,
    update(body, look) {
      const { trace, opacity } = look.raytrace

      // The colour with the density, or with the MRI in the density's place while the brain is traced
      const tracesBrain = trace === 'brain' && body?.volume.mri !== undefined
      const channel: Channel = tracesBrain ? 'mri' : 'density'
      if (bound?.volume !== body?.volume || (bound && bound.channel !== channel)) {
        sampler.bind(body, channel)
        bound = body ? { volume: body.volume, channel } : null
        quad.visible = body !== null
        if (body) {
          const { volume } = body
          tracer.setGrid(volume, body.bounds.center)
          whenFirstDrawn(quad, () => events.drawn(volume))
        }
      }
      // A posed body is read through its rig by the posed trace the stage asks for, which takes the body up again
      // whenever the body or its binding changes, and lets it go when the pose does or the other trace is asked for. The
      // unposed trace keeps the body's textures meanwhile, so that a pose on and off rebuilds none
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
          if (target) made.tracer.setGrid(target.volume, target.bounds.center)
        }
      }
      const shown = posing ? materialOf(posingOf(reading)) : material
      if (quad.material !== shown) quad.material = shown

      setTracer(tracer, body, look)
      const translucent = opacity < 1
      if (blending !== translucent) {
        blending = translucent
        blend(material, translucent)
      }
      for (const kind of kinds) {
        const made = posings[kind]
        if (!made) continue
        setTracer(made.tracer, made.bound?.body ?? null, look)
        if (made.blending !== translucent) {
          made.blending = translucent
          blend(made.material, translucent)
          if (made.planesMaterial) blend(made.planesMaterial, translucent)
        }
      }
    },
    // The posed trace drawn follows the bones once they've turned since it last did, and the cuts as the stage placed
    // them, by the material for them
    beforeFrame() {
      for (const kind of kinds) {
        const made = posings[kind]
        if (!made?.bound) continue
        made.tracer.pose()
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
