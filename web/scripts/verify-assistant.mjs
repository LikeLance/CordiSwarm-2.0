import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium } from 'playwright'

const dir = mkdtempSync(join(tmpdir(), 'cordi-assistant-browser-'))
const output = resolve(import.meta.dirname, '../../output/assistant')
mkdirSync(output, { recursive: true })
process.env.SWARM_STORE_DIR = join(dir, 'store')
process.env.CORDISWARM_CONFIG_DIR = join(dir, 'config')
delete process.env.OPENAI_API_KEY
delete process.env.DEEPSEEK_API_KEY
const { startServer, resetResearchServices } = await import('../../runtime/dist/server.js')
const { loadConfig } = await import('../../runtime/dist/config.js')
const cfg = loadConfig({ agentWorkspaceRoot: join(dir, 'workspaces'), sessionStreaming: false })
const requests = []
let audioBytes = 0
const provider = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const body = Buffer.concat(chunks)
  res.setHeader('content-type', 'application/json')
  if (req.url.endsWith('/audio/transcriptions')) {
    const form = await new Response(body, {
      headers: { 'content-type': req.headers['content-type'] },
    }).formData()
    if (form.get('model') === 'whisper-1' && form.get('language') === 'zh') audioBytes = form.get('file').size
    return res.end(JSON.stringify({ text: '这是可编辑的语音草稿' }))
  }
  if (req.url.endsWith('/models')) return res.end(JSON.stringify({ data: [{ id: 'test-model' }] }))
  const data = JSON.parse(body.toString())
  const last = data.messages?.at(-1)
  const text = last?.content || ''
  const call = (name, args, id = name) => ({
    id,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) },
  })
  const message = { role: 'assistant', content: '已完成，请查看下方附件。' }
  if (data.tools?.length) {
    requests.push(data)
    if (last?.role === 'user' && text.includes('生成中文')) {
      message.content = '整理文档中'
      message.tool_calls = ['pdf', 'docx'].map((format) =>
        call(
          'document',
          {
            path: '实验报告.' + format,
            format,
            title: '实验报告',
            content: '# 结果概览\n中文文档验收。\n\n# 导出格式\n支持 PDF 与 Word。',
          },
          format,
        ),
      )
    } else if (last?.role === 'user' && text.startsWith('执行一次')) {
      message.content = ''
      message.tool_calls = [
        call('command', {
          executable: process.execPath,
          args: ['-e', "require('node:fs').appendFileSync('result.txt','done')"],
        }),
      ]
    } else if (last?.role === 'user' && text.includes('只制定方案')) {
      message.content = '先整理数据，再生成报告。'
    }
  }
  res.end(JSON.stringify({ choices: [{ message }] }))
})
provider.listen(0, '127.0.0.1')
await once(provider, 'listening')
let server, browser, page, origin
const token = 'assistant-browser'
async function rpc(method, params = {}) {
  const reply = await (
    await fetch(origin + '/rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cordiswarm-desktop': token },
      body: JSON.stringify({ method, params }),
    })
  ).json()
  assert.ok(reply.ok, method + ' ' + reply.error)
  return reply.result
}
async function launch() {
  server = await startServer({ port: 0, cfg, desktopToken: token, desktopVersion: '2.0.5' })
  origin = 'http://127.0.0.1:' + server.port
}
async function until(fn) {
  for (let i = 0; i < 180; i++) {
    if (await fn()) return
    await new Promise((resolve) => setTimeout(resolve, 60))
  }
  throw new Error('等待运行状态超时')
}
try {
  await launch()
  await rpc('llm.provider.upsert', {
    id: 'assistant-test',
    name: '本地协议验收',
    kind: 'local',
    protocol: 'openai-chat',
    baseUrl: 'http://127.0.0.1:' + provider.address().port + '/v1',
    defaultModel: 'test-model',
    models: ['test-model'],
  })
  await rpc('llm.select', { provider: 'assistant-test', model: 'test-model' })
  await rpc('store.write', {
    key: 'web-ui',
    merge: true,
    value: {
      themePreference: 'dark',
      updates: { automatic: false, skipped: '', remindVersion: '', remindAt: 0 },
    },
  })
  await rpc('store.write', {
    key: 'speech-input',
    value: { mode: 'provider', provider: 'assistant-test', model: 'whisper-1', language: 'zh' },
  })
  browser = await chromium.launch({
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  })
  page = await browser.newPage({
    viewport: { width: 1366, height: 880 },
    permissions: ['microphone', 'clipboard-read', 'clipboard-write'],
  })
  page.setDefaultTimeout(7500)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.addInitScript(() => {
    window.chrome ??= {}
    window.chrome.webview = {}
  })
  await page.route('http://127.0.0.1:*/**', (route) =>
    route.continue({ headers: { ...route.request().headers(), 'x-cordiswarm-desktop': token } }),
  )
  const open = () => page.goto(origin + '/?desktop=app')
  const button = (name) => page.getByRole('button', { name, exact: true })
  const draft = page.getByLabel('发消息或创建任务')
  const snap = (name) => page.screenshot({ path: join(output, name + '.png') })
  const send = async (text) => {
    await draft.fill(text)
    await button('发送消息').click()
  }
  const create = async () => {
    await page.goto('about:blank')
    const { session } = await rpc('agent.session.create', { title: '工作台验收', presetId: 'minimal' })
    await rpc('store.write', { key: 'web-ui', merge: true, value: { sessionId: session.id } })
    await open()
    await draft.waitFor()
    assert.equal((await rpc('store.read', { key: 'web-ui' })).value.sessionId, session.id)
    return session.id
  }
  const view = (sessionId) => rpc('agent.session.get', { sessionId })
  const documents = await create()
  await send('我喜欢简洁的中文回答。生成中文 PDF 和 Word 实验报告。')
  const cards = page.locator('.artifact-card')
  await cards.nth(1).waitFor()
  await page.locator('.cs-assistant-message').filter({ hasText: '已完成' }).waitFor()
  const processRow = page.locator('.cs-process').first()
  assert.equal(await processRow.evaluate((el) => el.open), false)
  await snap('documents')
  await processRow.locator(':scope > summary').click()
  assert.ok((await processRow.locator('.cs-process-step').count()) >= 2)
  await snap('expanded')
  await processRow.locator(':scope > summary').click()
  for (const format of ['pdf', 'docx']) {
    const card = cards.filter({ hasText: '实验报告.' + format })
    const href = await card.getAttribute('href')
    const response = await fetch(origin + href + '?download=1', {
      headers: { 'x-cordiswarm-desktop': token },
    })
    assert.match(response.headers.get('content-disposition') || '', /attachment/)
    const bytes = Buffer.from(await response.arrayBuffer())
    assert.ok(bytes.length > 2000)
    writeFileSync(join(output, '实验报告.' + format), bytes)
    await card.click({ button: 'right' })
    await page.getByRole('menuitem', { name: '复制文件地址' }).click()
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), origin + href)
    await card.click({ button: 'right' })
    await page.getByRole('menuitem', { name: '复制本机路径' }).click()
    await until(async () =>
      (await page.evaluate(() => navigator.clipboard.readText())).endsWith('.' + format),
    )
    assert.ok(existsSync(await page.evaluate(() => navigator.clipboard.readText())))
    await card.click()
    if (format === 'docx')
      await page.locator('.artifact-preview pre').filter({ hasText: '中文文档验收' }).waitFor()
    else {
      const canvas = page.locator('.artifact-preview canvas')
      await canvas.waitFor()
      assert.ok(
        await canvas.evaluate((el) =>
          el
            .getContext('2d')
            .getImageData(0, 0, el.width, el.height)
            .data.some((value, index) => index % 4 === 0 && value < 100),
        ),
      )
    }
    await page.waitForTimeout(350)
    await snap('preview-' + format)
    await button('关闭文件预览').click()
  }
  console.log('PASS documents, disclosure, preview and copy')
  await button('执行模式').click()
  await page.locator('button.cs-menu-item').filter({ hasText: '计划模式' }).click()
  await until(async () => (await view(documents)).session.executionMode === 'plan')
  await open()
  await send('只制定方案')
  await page.getByText('先整理数据，再生成报告。', { exact: true }).first().waitFor()
  assert.ok(requests.at(-1).tools.every((t) => ['read', 'list'].includes(t.function.name)))
  assert.match(requests.at(-1).messages[0].content, /我喜欢简洁的中文回答/)
  await page.locator('button.cs-settings').click()
  await page.locator('button.cs-settings-nav-cell').filter({ hasText: '记忆' }).click()
  await page.locator('.memory-settings article').waitFor()
  await page.getByLabel('记忆内容').fill('偏好表格')
  await button('添加记忆').click()
  await page.locator('.memory-settings article').nth(1).waitFor()
  await snap('memory')
  await page.locator('.memory-settings article').nth(1).getByText('编辑').click()
  await page.getByLabel('记忆内容').fill('偏好列表')
  await button('保存修改').click()
  await page.locator('.memory-settings article').filter({ hasText: '偏好列表' }).getByText('删除').click()
  await until(async () => (await rpc('user.memory.get')).entries.length === 1)
  await button('关闭设置').click()
  await button('语音输入').first().click()
  await button('停止录音并转写').waitFor()
  await page.waitForTimeout(700)
  await button('停止录音并转写').click()
  await until(async () => (await draft.inputValue()).includes('可编辑的语音草稿'))
  assert.ok(audioBytes > 100)
  await page.setViewportSize({ width: 420, height: 790 })
  await page.evaluate(() => (document.documentElement.dataset.csTheme = 'light'))
  await page.waitForTimeout(320)
  await snap('speech-narrow')
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await page.setViewportSize({ width: 1366, height: 880 })
  await button('语音输入').first().click()
  await button('停止录音并转写').waitFor()
  await button('取消语音输入').click()
  assert.equal(await draft.inputValue(), '这是可编辑的语音草稿')
  await button('语音输入').first().click()
  await button('停止录音并转写').waitFor()
  await page.getByText('新对话', { exact: true }).first().click()
  await button('停止录音并转写').waitFor({ state: 'detached' })
  await page.locator('textarea:visible').first().waitFor()
  assert.equal(await page.locator('textarea:visible').first().inputValue(), '')
  assert.equal(await button('停止录音并转写').count(), 0)
  console.log('PASS plan, memory CRUD, microphone protocol and narrow viewport', audioBytes)
  for (const action of ['approve', 'reject', 'stop', 'restart']) {
    const sessionId = await create()
    await send('执行一次命令，输出文本文件')
    await button('允许并继续').waitFor()
    const approval = (await view(sessionId)).approval
    assert.equal(approval.status, 'pending')
    const file = join(cfg.agentWorkspaceRoot, sessionId, 'result.txt')
    assert.equal(existsSync(file), false)
    if (action === 'approve') await snap('approval')
    if (action === 'restart') {
      await page.goto('about:blank')
      await server.close()
      resetResearchServices()
      await launch()
      await open()
      await button('允许并继续').waitFor()
    }
    if (action === 'stop' || action === 'reject') {
      await button(action === 'stop' ? '停止生成' : '拒绝').click()
      await until(
        async () =>
          (await view(sessionId)).approval?.status === (action === 'stop' ? 'superseded' : 'rejected'),
      )
      assert.equal(existsSync(file), false)
    } else {
      await button('允许并继续').click()
      await cards.filter({ hasText: 'result.txt' }).waitFor()
      await rpc('agent.approval.resolve', {
        sessionId,
        approvalId: approval.id,
        actionDigest: approval.actionDigest,
        decision: 'approve',
        clientRequestId: 'repeat-' + action,
      })
      await server.services.sessions.drain(sessionId)
      assert.equal(readFileSync(file, 'utf8'), 'done')
    }
    console.log('PASS ' + action)
  }
  assert.deepEqual(errors, [])
} catch (error) {
  if (page) {
    console.log((await page.locator('body').innerText()).slice(-950))
    await page.screenshot({ path: join(output, 'diagnostic.png') })
  }
  throw error
} finally {
  await browser?.close()
  await server?.close()
  provider.close()
  resetResearchServices()
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
