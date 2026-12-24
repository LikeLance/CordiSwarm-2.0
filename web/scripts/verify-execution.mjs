import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium } from 'playwright'

const dir = mkdtempSync(join(tmpdir(), 'cordi-execution-browser-'))
const output = resolve(import.meta.dirname, '../../output/execution')
mkdirSync(output, { recursive: true })
process.env.SWARM_STORE_DIR = join(dir, 'store')
process.env.CORDISWARM_CONFIG_DIR = join(dir, 'config')
delete process.env.OPENAI_API_KEY
delete process.env.DEEPSEEK_API_KEY
const { startServer, resetResearchServices } = await import('../../runtime/dist/server.js')
const { loadConfig } = await import('../../runtime/dist/config.js')
const cfg = loadConfig({ agentWorkspaceRoot: join(dir, 'workspaces'), sessionStreaming: false })
const provider = createServer(async (req, res) => {
  let body = ''
  for await (const chunk of req) body += chunk
  const data = body ? JSON.parse(body) : {}
  const count = data.messages?.filter(item => item.role === 'tool').length ?? 0
  const continuous = data.messages?.some(item => item.content?.includes('CONTINUOUS'))
  const message = data.tools?.length && (continuous || count < 8) ? {
    role: 'assistant', content: '', tool_calls: [{ id: 'list-' + count, type: 'function',
      function: { name: 'list', arguments: JSON.stringify({ path: '.' }) } }],
  } : { role: 'assistant', content: `完成 ${count} 轮目录读取` }
  await new Promise(resolve => setTimeout(resolve, 80))
  res.setHeader('content-type', 'application/json')
  res.end(JSON.stringify({ choices: [{ message }] }))
})
provider.listen(0, '127.0.0.1')
await once(provider, 'listening')
let server, browser
let origin
const token = 'execution-browser'
async function rpc(method, params = {}) {
  const reply = await (await fetch(origin + '/rpc', { method: 'POST', headers: {
    'content-type': 'application/json', 'x-cordiswarm-desktop': token,
  }, body: JSON.stringify({ method, params }) })).json()
  assert.ok(reply.ok, reply.error)
  return reply.result
}
async function launch() {
  server = await startServer({ port: 0, cfg, desktopToken: token, desktopVersion: '2.0.4' })
  origin = 'http://127.0.0.1:' + server.port
}
async function until(fn) {
  for (let i = 0; i < 200; i++) {
    if (await fn()) return
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error('Timed out waiting for runtime state')
}
try {
  await launch()
  await rpc('llm.provider.upsert', { id: 'execution-test', name: '隔离协议测试', kind: 'local', protocol: 'openai-chat',
    baseUrl: 'http://127.0.0.1:' + provider.address().port + '/v1', defaultModel: 'test-model', models: ['test-model'] })
  await rpc('llm.select', { provider: 'execution-test', model: 'test-model' })
  await rpc('store.write', { key: 'web-ui', merge: true, value: { themePreference: 'dark', updates: {
    automatic: false, skipped: '', remindVersion: '', remindAt: 0 } } })
  browser = await chromium.launch()
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
  page.setDefaultTimeout(10000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.addInitScript(() => { window.chrome ??= {}; window.chrome.webview = {} })
  await page.route('http://127.0.0.1:*/**', route => route.continue({
    headers: { ...route.request().headers(), 'x-cordiswarm-desktop': token },
  }))
  const open = () => page.goto(origin + '/?desktop=app')
  const settings = () => page.locator('button.cs-settings').click()
  await open()
  await settings()
  const section = page.getByRole('region', { name: 'Agent 执行' })
  await section.waitFor()
  assert.equal(await section.locator('select').inputValue(), 'unlimited')
  await section.locator('select').selectOption('limited')
  await section.getByLabel('工具轮次上限').fill('6')
  await section.getByRole('button', { name: '保存执行设置' }).click()
  await section.getByText('已保存，下一个工具轮次生效').waitFor()
  assert.equal((await rpc('store.read', { key: 'agent-execution' })).value.toolRoundLimit, 6)
  await open()
  await settings()
  assert.equal(await section.getByLabel('工具轮次上限').inputValue(), '6')
  await page.screenshot({ path: join(output, 'execution-settings-dark.png') })
  await section.locator('select').selectOption('unlimited')
  await section.getByRole('button', { name: '保存执行设置' }).click()
  await section.getByText('已保存，下一个工具轮次生效').waitFor()
  await page.getByLabel('关闭设置', { exact: true }).click()

  async function conversation(text) {
    const { session } = await rpc('agent.session.create', { title: '执行验收', presetId: 'minimal' })
    await rpc('store.write', { key: 'web-ui', merge: true, value: { sessionId: session.id } })
    await open()
    await page.getByLabel('发消息或创建任务').fill(text)
    await page.getByRole('button', { name: '发送消息', exact: true }).click()
    return session.id
  }
  const long = await conversation('请 LONG 分八轮读取目录后汇总')
  await until(async () => (await rpc('agent.session.get', { sessionId: long })).messages.some(item => item.content === '完成 8 轮目录读取'))
  const view = await rpc('agent.session.get', { sessionId: long })
  assert.equal(view.messages.filter(item => item.kind === 'tool').length, 8)

  const continuous = await conversation('请 CONTINUOUS 逐轮读取目录，直到我停止')
  await until(async () => (await rpc('agent.session.get', { sessionId: continuous })).messages.filter(item => item.kind === 'tool').length >= 7)
  const started = Date.now()
  await page.getByRole('button', { name: '停止生成', exact: true }).click()
  await until(async () => (await rpc('agent.session.get', { sessionId: continuous })).messages.some(item => item.content.includes('已停止本轮生成')))
  const latency = Date.now() - started
  assert.ok(latency < 1500)
  const stopped = (await rpc('agent.session.get', { sessionId: continuous })).messages.filter(item => item.kind === 'tool').length
  await page.waitForTimeout(500)
  assert.equal((await rpc('agent.session.get', { sessionId: continuous })).messages.filter(item => item.kind === 'tool').length, stopped)

  await settings()
  await section.locator('select').selectOption('limited')
  await section.getByLabel('工具轮次上限').fill('3')
  await section.getByRole('button', { name: '保存执行设置' }).click()
  await section.getByText('已保存，下一个工具轮次生效').waitFor()
  await page.getByLabel('关闭设置', { exact: true }).click()
  const limited = await conversation('请 LONG 逐步读取目录')
  await until(async () => (await rpc('agent.session.get', { sessionId: limited })).messages.some(item => item.content.includes('你设置的上限（3 轮')))
  assert.equal((await rpc('agent.session.get', { sessionId: limited })).messages.filter(item => item.kind === 'tool').length, 3)
  const cached = join(cfg.storeDir, 'updates', '2.0.4', 'CordiSwarm-Setup-x64.exe')
  mkdirSync(join(cfg.storeDir, 'updates', '2.0.4'), { recursive: true })
  writeFileSync(cached, 'isolated installer fixture')
  await server.close()
  resetResearchServices()
  await launch()
  assert.equal(existsSync(cached), false)
  assert.equal((await rpc('store.read', { key: 'agent-execution' })).value.toolRoundLimit, 3)
  assert.equal((await rpc('store.read', { key: 'web-ui' })).value.updates.automatic, false)
  await open()
  await settings()
  assert.equal(await section.getByLabel('工具轮次上限').inputValue(), '3')
  await page.setViewportSize({ width: 720, height: 740 })
  await page.evaluate(() => document.documentElement.dataset.csTheme = 'light')
  assert.ok(await section.evaluate(el => el.scrollWidth <= el.clientWidth))
  await page.screenshot({ path: join(output, 'execution-settings-narrow.png') })
  assert.deepEqual(errors, [])
  console.log(`PASS real HTTP/RPC and Playwright with isolated protocol fixture: 8 tool rounds, user 3-round limit, stop after ${stopped} rounds in ${latency} ms, persistent settings and upgrade-cache cleanup after runtime restart, dark/light and narrow layout.`)
} finally {
  await browser?.close()
  await server?.close()
  provider.close()
  resetResearchServices()
  rmSync(dir, { recursive: true, force: true })
}
