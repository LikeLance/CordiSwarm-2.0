<script setup lang="ts">
/**
 * 蜂群粒子背景：角色三色粒子缓慢漂移 + 近距连线，呼应「蜂群协同」。
 * 性能兜底：prefers-reduced-motion 渲染静态帧、页面隐藏时暂停、
 * 粒子数按视口面积自适应、主题切换时重新上色。
 */
import { onBeforeUnmount, onMounted, ref } from 'vue'

interface Particle {
  x: number
  y: number
  vx: number
  vy: number
  r: number
  color: string
}

const canvasEl = ref<HTMLCanvasElement | null>(null)
let ctx: CanvasRenderingContext2D | null = null
let raf = 0
let width = 0
let height = 0
let particles: Particle[] = []
let palette: string[] = []
let lineColor = '#8a8472'
let observer: MutationObserver | null = null
const mouse = { x: -9999, y: -9999 }

const LINK_DIST = 140
const MOUSE_DIST = 150
const MAX_SPEED = 0.5

function readPalette(): void {
  const css = getComputedStyle(document.documentElement)
  const pick = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback
  palette = [
    pick('--role-explorer', '#4c7fe8'),
    pick('--role-worker', '#eea23f'),
    pick('--role-validator', '#3fa37b'),
    pick('--color-accent', '#de7c2e'),
  ]
  lineColor = pick('--color-ink-3', '#8a8472')
  for (const p of particles) {
    p.color = palette[Math.floor(Math.random() * palette.length)] ?? '#de7c2e'
  }
}

function hexToRgba(hex: string, alpha: number): string {
  const h = hex.replace('#', '')
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h
  const n = Number.parseInt(full, 16)
  if (Number.isNaN(n)) return `rgba(140, 132, 114, ${alpha})`
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`
}

function spawn(): Particle {
  const speed = 0.12 + Math.random() * 0.26
  const angle = Math.random() * Math.PI * 2
  return {
    x: Math.random() * width,
    y: Math.random() * height,
    vx: Math.cos(angle) * speed,
    vy: Math.sin(angle) * speed,
    r: 1.6 + Math.random() * 2.0,
    color: palette[Math.floor(Math.random() * palette.length)] ?? '#de7c2e',
  }
}

function resize(): void {
  const canvas = canvasEl.value
  if (!canvas) return
  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  width = window.innerWidth
  height = window.innerHeight
  canvas.width = Math.floor(width * dpr)
  canvas.height = Math.floor(height * dpr)
  canvas.style.width = `${width}px`
  canvas.style.height = `${height}px`
  ctx?.setTransform(dpr, 0, 0, dpr, 0, 0)
  const target = Math.max(36, Math.min(72, Math.floor((width * height) / 24000)))
  while (particles.length < target) particles.push(spawn())
  particles.length = target
}

function frame(): void {
  if (!ctx) return
  ctx.clearRect(0, 0, width, height)

  for (let i = 0; i < particles.length; i++) {
    const a = particles[i]!
    for (let j = i + 1; j < particles.length; j++) {
      const b = particles[j]!
      const dx = a.x - b.x
      const dy = a.y - b.y
      const d2 = dx * dx + dy * dy
      if (d2 > LINK_DIST * LINK_DIST) continue
      const alpha = (1 - Math.sqrt(d2) / LINK_DIST) * 0.2
      ctx.strokeStyle = hexToRgba(lineColor, alpha)
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(a.x, a.y)
      ctx.lineTo(b.x, b.y)
      ctx.stroke()
    }
  }

  for (const p of particles) {
    const mdx = p.x - mouse.x
    const mdy = p.y - mouse.y
    const md = Math.hypot(mdx, mdy)
    if (md < MOUSE_DIST && md > 0.01) {
      const pull = (1 - md / MOUSE_DIST) * 0.012
      p.vx += (mdx / md) * pull * -1
      p.vy += (mdy / md) * pull * -1
    }
    const sp = Math.hypot(p.vx, p.vy)
    if (sp > MAX_SPEED) {
      p.vx = (p.vx / sp) * MAX_SPEED
      p.vy = (p.vy / sp) * MAX_SPEED
    }
    p.x += p.vx
    p.y += p.vy
    if (p.x < -20) p.x = width + 20
    if (p.x > width + 20) p.x = -20
    if (p.y < -20) p.y = height + 20
    if (p.y > height + 20) p.y = -20

    ctx.fillStyle = hexToRgba(p.color, 0.6)
    ctx.beginPath()
    ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2)
    ctx.fill()
  }
  raf = requestAnimationFrame(frame)
}

function start(): void {
  cancelAnimationFrame(raf)
  raf = requestAnimationFrame(frame)
}

function stop(): void {
  cancelAnimationFrame(raf)
  raf = 0
}

function onMove(event: PointerEvent): void {
  mouse.x = event.clientX
  mouse.y = event.clientY
}

function onLeave(): void {
  mouse.x = -9999
  mouse.y = -9999
}

function onVisibility(): void {
  if (document.hidden) stop()
  else start()
}

onMounted(() => {
  const canvas = canvasEl.value
  if (!canvas) return
  ctx = canvas.getContext('2d')
  readPalette()
  resize()
  window.addEventListener('resize', resize)
  document.addEventListener('visibilitychange', onVisibility)
  window.addEventListener('pointermove', onMove, { passive: true })
  window.addEventListener('pointerleave', onLeave)
  observer = new MutationObserver(() => readPalette())
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-cs-theme', 'data-theme'],
  })
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  if (reduced) {
    frame()
    stop()
  } else {
    start()
  }
})

onBeforeUnmount(() => {
  stop()
  window.removeEventListener('resize', resize)
  document.removeEventListener('visibilitychange', onVisibility)
  window.removeEventListener('pointermove', onMove)
  window.removeEventListener('pointerleave', onLeave)
  observer?.disconnect()
})
</script>

<template>
  <canvas ref="canvasEl" class="swarm-particles" aria-hidden="true" />
</template>

<style scoped>
.swarm-particles {
  position: fixed;
  inset: 0;
  z-index: 1;
  pointer-events: none;
}
</style>
