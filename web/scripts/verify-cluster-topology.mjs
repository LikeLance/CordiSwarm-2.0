// Run after building runtime and web. Only the temporary runtime receives test data.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium } from 'playwright'
import { startServer } from '../../runtime/dist/server.js'
import { loadConfig } from '../../runtime/dist/config.js'

const root = resolve(import.meta.dirname, '../..')
const out = join(root, 'output/acceptance/2.0.7')
mkdirSync(out, { recursive: true })
const storeDir = mkdtempSync(join(tmpdir(), 'cordi-topology-'))
const cfg = loadConfig({ repoRoot: root, storeDir, jobWorkspaceRoot: join(storeDir, 'jobs'), agentWorkspaceRoot: join(storeDir, 'sessions') })
const server = await startServer({ port: 0, cfg })
const base = 'http://127.0.0.1:' + server.port
async function call(method, params = {}) {
  const reply = await (await fetch(base + '/rpc', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method, params }),
  })).json()
  assert.ok(reply.ok, reply.error)
  return reply.result
}

const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width: 1600, height: 960 }, colorScheme: 'dark', reducedMotion: 'reduce' })
page.setDefaultTimeout(8000)
const errors = []
page.on('pageerror', e => errors.push(e.message))
const button = name => page.getByRole('button', { name, exact: true })
const shot = name => page.screenshot({ path: join(out, name + '.png') })
const step = async (label, target) => {
  await button(label).click()
  await page.waitForFunction(n => document.querySelector('.topology').innerText.includes('步 ' + n + ' ·'), target)
}
async function checkGraph(count, full = false) {
  await page.waitForFunction(n => document.querySelectorAll('.vue-flow-cluster .vue-flow__edge-path').length === n - 1, count)
  await page.waitForTimeout(300)
  const view = await page.locator('.topology').boundingBox()
  const nodes = await page.locator('.cluster-node').evaluateAll(items => items.map(item => item.getBoundingClientRect().toJSON()))
  console.log(count, 'nodes', view, 'label height', Math.round(nodes[0].height))
  assert.equal(nodes.length, count)
  assert.ok(view.height >= 350)
  if (full) assert.deepEqual(view, { x: 0, y: 0, ...page.viewportSize() })
  const control = await page.locator('.topology-fullscreen').boundingBox()
  assert.ok(control.y + control.height <= page.viewportSize().height)
  for (const node of nodes) {
    assert.ok(node.left >= view.x && node.right <= view.x + view.width && node.top >= view.y && node.bottom <= view.y + view.height)
    if (count === 4) assert.ok(node.height >= 32)
  }
}
try {
  const { session } = await call('agent.session.create', { title: '集群消息同步验证', mode: 'research' })
  await call('cluster.run', { steps: 73 })
  await call('swarm.team.publish', { sessionId: session.id })
  await page.goto(base)
  await page.locator('.cs-session-row').filter({ hasText: session.title }).first().click()
  await page.getByRole('tab', { name: '集群协同' }).click()
  if (await button('收起右侧栏').isVisible()) await button('收起右侧栏').click()
  await page.evaluate(() => document.fonts.ready)
  await button('刷新').click()
  await checkGraph(4)
  await shot('topology')
  const grid = () => page.locator('.topology').evaluate(el => getComputedStyle(el).backgroundSize.split(', '))
  assert.deepEqual(await grid(), ['24px 24px', '24px 24px'])
  const initialHeight = (await page.locator('.cluster-node').first().boundingBox()).height
  await button('缩小').click()
  assert.ok((await page.locator('.cluster-node').first().boundingBox()).height < initialHeight)
  assert.deepEqual(await grid(), ['24px 24px', '24px 24px'])
  await button('适应画布').click()
  assert.ok(await page.locator('.cw-event').count())
  await step('-1 步', 73)
  await shot('replay')
  assert.equal(await page.locator('.cw-event').count(), 0)
  await page.waitForTimeout(2200)
  await step('-10 步', 63)
  assert.equal((await call('cluster.status')).step, 74)
  await step('+10 步', 73)
  await step('+1 步', 74)
  assert.ok(await page.locator('.cw-event').count())
  await step('+10 步', 84)
  await button('全屏').click()
  await page.waitForFunction(() => !!document.fullscreenElement)
  await checkGraph(4, true)
  await shot('fullscreen')
  await step('-10 步', 74)
  await step('回到实时 · 84', 84)
  await button('退出全屏').click()
  await page.waitForFunction(() => !document.fullscreenElement)
  await checkGraph(4)
  await page.evaluate(() => {
    Element.prototype.requestFullscreen = async () => { throw new Error('Fullscreen denied') }
  })
  await button('全屏').click()
  await page.locator('body > .cw-fullscreen').waitFor()
  await checkGraph(4, true)
  await shot('window')
  await page.keyboard.press('Escape')
  await button('全屏').waitFor()
  await page.setViewportSize({ width: 1120, height: 740 })
  await checkGraph(4)
  await shot('compact')
  await button('全屏').click()
  await checkGraph(4, true)
  await button('退出全屏').click()
  await call('cluster.create', { nodeCount: 16 })
  await button('刷新').click()
  await checkGraph(16)
  await button('全屏拓扑').click()
  await checkGraph(16, true)
  await shot('window-16')
  for (const nodeCount of [7, 32]) {
    await call('cluster.create', { nodeCount })
    await checkGraph(nodeCount, true)
  }
  await button('退出全屏').click()
  assert.equal(await button('-1 步').isDisabled(), true)
  assert.equal(await button('-10 步').isDisabled(), true)
  assert.deepEqual(errors, [])
  console.log('PASS', out)
} catch (err) {
  console.error(errors)
  await shot('debug')
  throw err
} finally {
  await browser.close()
  await server.close()
}
