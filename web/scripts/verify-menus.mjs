// 运行前构建 runtime 和 web。使用临时目录和回环地址，不调用在线模型。
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'

const store = mkdtempSync(join(tmpdir(), 'cordi-menus-'))
process.env.SWARM_STORE_DIR = store
process.env.CORDISWARM_CONFIG_DIR = join(store, 'config')
delete process.env.OPENAI_API_KEY
delete process.env.DEEPSEEK_API_KEY
const { startServer } = await import('../../runtime/dist/server.js')
const runtime = await startServer({ port: 0 })
const base = 'http://127.0.0.1:' + runtime.port
const errors = []
let browser
try {
  const folder = join(store, '新建的空工作区')
  mkdirSync(folder)
  const reply = await fetch(base + '/rpc', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ method: 'workspace.add', params: { path: folder } }),
  })
  const body = await reply.json()
  assert.ok(body.ok, body.error?.message)
  const models = Array.from({ length: 64 }, (_, i) => 'long-model-' + 'a'.repeat(45) + '-test-' + (i + 1))
  runtime.llm.upsertProvider({
    id: 'test-menu', name: '列表测试', protocol: 'openai-chat', kind: 'remote',
    baseUrl: 'http://127.0.0.1:9/v1', requiresKey: false, defaultModel: models[0], models,
  })
  browser = await chromium.launch()
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, reducedMotion: 'reduce' })
  page.setDefaultTimeout(4500)
  page.on('pageerror', err => errors.push(err.message))
  const button = name => page.getByRole('button', { name, exact: true }).first()
  const menu = page.locator('.cs-menu-panel')
  const modelList = page.locator('.llm-col-models .llm-item')
  async function fits(locator) {
    await locator.waitFor({ state: 'visible' })
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    assert.ok(await locator.evaluate(el => {
      const r = el.getBoundingClientRect()
      return r.x >= 0 && r.right <= innerWidth + 1 && r.top >= 0 && r.bottom <= innerHeight + 1 &&
        el.scrollWidth <= el.clientWidth + 1
    }), '容器越界 ' + locator)
  }
  await page.addInitScript(() => { window.cordiMac = true })
  await page.goto(base + '/?desktop=app')
  await page.locator('.llm-controls button').waitFor()
  await page.evaluate(() => document.fonts.ready)
  await button('选择工作区').click()
  await menu.getByText('新建的空工作区', {exact:true}).click()
  assert.match(await button('选择工作区').innerText(), /新建的空工作区/)
  await button('选择大语言模型').click()
  await page.locator('.llm-providers .llm-item').filter({ hasText:'列表测试' }).click()
  assert.equal(await modelList.count(), models.length)
  await fits(menu)
  await modelList.last().scrollIntoViewIfNeeded()
  assert.ok(await modelList.last().evaluate(el => el.offsetHeight >= 36 && el.scrollWidth <= el.clientWidth))
  const search = page.getByRole('searchbox', { name:'搜索模型' })
  await search.fill('test-64')
  assert.equal(await modelList.count(), 1)
  await modelList.first().click()
  await menu.waitFor({state:'hidden'})
  await button('选择大语言模型').click()
  await fits(menu)
  assert.ok(await modelList.last().evaluate(el => {
    const box = el.parentElement.getBoundingClientRect(), last = el.getBoundingClientRect()
    return el.getAttribute('aria-current') === 'true' && last.bottom <= box.bottom + 1 && last.top >= box.top - 1
  }), '再次打开应滚到选中的模型')
  for (const width of [760, 640, 390, 320]) {
    await page.setViewportSize({width, height:540})
    await fits(menu)
    await search.fill('no-match')
    assert.equal(await modelList.count(), 0)
    await search.clear()
    assert.equal(await modelList.count(), 64)
    await fits(menu)
  }
  await page.keyboard.press('Escape')
  await fits(page.locator('.cs-composer'))
  console.log('空工作区、异步变高、64 项搜索与选择、窗口缩放通过')
  await button('实时监控').click()
  await page.locator('.dock-nav button').nth(1).click()
  await button('新增 dock 面板').click()
  await fits(menu)
  await page.keyboard.press('End')
  await page.keyboard.press('Escape')
  assert.equal(await menu.count(), 0)
  assert.ok(await page.locator('.dock-nav').isVisible(), '第一次 Esc 应保留右栏')
  await page.keyboard.press('Escape')
  await page.locator('.dock-nav').waitFor({ state:'hidden' })
  console.log('窄屏插件面板和逐层关闭通过')
  await page.setViewportSize({width:390, height:720})
  await page.locator('.cs-expand-floating').click()
  await page.locator('button.cs-settings').click()
  await page.locator('.cs-settings-nav-cell').filter({hasText:'供应商'}).click()
  await page.locator('.pcp-card-head').filter({hasText:'列表测试'}).click()
  await page.getByRole('searchbox',{name:'筛选模型'}).fill('test-64')
  await page.getByTitle('编辑参数').click()
  await page.locator('.pcp-model-editor').waitFor()
  for (const width of [390, 320, 760, 1024]) {
    await page.setViewportSize({width, height:600})
    await fits(page.locator('.cs-settings-options'))
    for (const selector of ['.pcp-body','.pcp-model','.pcp-model-editor']) {
      assert.ok(await page.locator(selector).first().evaluate(el => el.scrollWidth <= el.clientWidth + 1), selector + ' 横向溢出 ' + width)
    }
  }
  await button('收起配置').click()
  await page.locator('.pcp-body').waitFor({state:'hidden'})
  console.log('多尺寸配置、模型编辑和展开收起通过')
  await page.setViewportSize({width:360,height:620})
  await page.route('**/rpc', route => route.request().postDataJSON().method === 'llm.provider.preview'
    ? route.fulfill({json:{ok:true,result:{models}}}) : route.continue())
  await button('快速配置').click()
  const setup = page.locator('dialog[open]').last()
  await setup.getByText('兼容服务',{exact:true}).click()
  await setup.locator('input[type=url]').fill('http://127.0.0.1:9/v1')
  await button('读取模型').click()
  await setup.getByRole('searchbox').fill('test-64')
  await setup.locator('.model-options button').click()
  await fits(setup)
  assert.equal(await setup.locator('.model-row input').inputValue(), models[63])
  const created = await fetch(base+'/rpc', {
    method:'POST', headers:{'Content-Type':'application/json'},
    body:JSON.stringify({method:'agent.session.create',params:{title:'展开工具参数'}}),
  })
  const session = (await created.json()).result.session
  runtime.services.store.appendMessage({sessionId: session.id, kind:'tool', id:'detail',
    receivedAt:new Date().toISOString(), content:'文件读取：' + 'very-long-path/'.repeat(50) + 'end.txt'})
  await page.setViewportSize({width:1280,height:720})
  await page.goto(base)
  await page.getByRole('button',{name:'视图选项'}).click()
  await menu.getByText('单列表').click()
  await page.keyboard.press('Escape')
  await page.locator('.cs-session-row:visible').filter({hasText:'展开工具参数'}).first().click()
  const flow = page.locator('.cs-flow-details').first()
  await flow.locator('summary').click()
  assert.match(await flow.locator('pre').innerText(), /end\.txt$/)
  assert.ok(await flow.locator('pre').evaluate(el => el.scrollWidth <= el.clientWidth + 1))
  await flow.locator('summary').click()
  assert.ok(await flow.locator('pre').isHidden())
  assert.deepEqual(errors, [])
  console.log('桌面首次配置模型列表和会话工具详情通过')
} finally {
  await browser?.close()
  await runtime.close()
  rmSync(store, {recursive:true,force:true})
}
