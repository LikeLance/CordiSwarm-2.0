// Run with node desktop/smoke.mjs <installed folder>. All data is isolated.
import { chromium } from '../web/node_modules/playwright/index.mjs'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'

const mac = process.platform === 'darwin'
const app = resolve(process.argv[2], mac ? 'Contents/Resources/app' : 'app')
const node = mac ? resolve(process.argv[2], 'Contents/MacOS/node') : join(app, 'node.exe')
const data = mkdtempSync(join(tmpdir(), 'cordi-desktop-'))
const key = randomUUID()
const output = resolve(import.meta.dirname, '../output/desktop')
mkdirSync(output, {recursive: true})
// Protocol fixture for transport tests only. The installer ships no model or credentials.
const provider = createServer((req, res) => {
  res.setHeader('content-type', 'application/json')
  if (req.headers.authorization !== 'Bearer ' + key) {
    res.writeHead(401)
    res.end(JSON.stringify({error: 'unauthorized'}))
  } else if (req.url === '/v1/models') {
    res.end(JSON.stringify({data: [{id: 'integration-model'}]}))
  } else if (req.url === '/v1/chat/completions') {
    res.end(JSON.stringify({choices: [{message: {role:'assistant',content:'protocol-ok'}}]}))
  } else {
    res.writeHead(404).end()
  }
})
provider.listen(0, '127.0.0.1')
await once(provider, 'listening')
const base = 'http://127.0.0.1:' + provider.address().port + '/v1'
let host, browser
async function launch(mode) {
  const token = randomUUID()
  host = spawn(node, ['host.mjs'], {
    cwd: app, windowsHide: true, env: { ...process.env, CORDISWARM_DESKTOP_HOME: data, PATH: mac ? '/usr/bin:/bin' : process.env.WINDIR + '\\System32' },
    stdio: ['pipe', 'pipe', 'inherit']
  })
  host.stdin.write(token + '\n')
  const lines = createInterface({input: host.stdout})
  for await (const line of lines) {
    if (!line.startsWith('CORDI_READY ')) continue
    const [,port,screen] = line.split(' ')
    assert.equal(screen, mode)
    const origin = 'http://127.0.0.1:' + port
    assert.equal((await fetch(origin + '/health')).status, 403)
    assert.equal((await fetch(origin + '/desktop/update')).status, 403)
    const installed = await fetch(origin + '/desktop/version', { headers: { 'x-cordiswarm-desktop': token } })
    assert.equal((await installed.json()).version, readFileSync(resolve(import.meta.dirname, 'version.txt'), 'utf8').trim())
    const page = await browser.newPage({ viewport:{width:1360,height:870}, colorScheme:'dark' })
    page.setDefaultTimeout(12000)
    await page.addInitScript(isMac => {
      if (isMac) window.cordiMac = true
      else { window.chrome ??= {}; window.chrome.webview = {} }
    }, mac)
    await page.route(origin + '/**', route => mac && !route.request().isNavigationRequest() ? route.continue() : route.continue({
      headers: {...route.request().headers(), 'x-cordiswarm-desktop': token}
    }))
    page.on('pageerror', error => console.error(error.message))
    await page.goto(origin + '/?desktop=' + mode)
    await page.waitForSelector('.cs-shell')
    return page
  }
  throw new Error('Runtime could not start')
}
async function stop() {
  if (!host || host.exitCode !== null) return
  const closed = once(host, 'exit')
  host.stdin.end()
  const [code] = await closed
  assert.equal(code, 0)
}
async function rpc(page, method, params = {}) {
  const reply = await page.evaluate(async body => (await fetch('/rpc', {
    method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(body)
  })).json(), {method,params})
  assert.ok(reply.ok, reply.error)
  assert.ok(!JSON.stringify(reply).includes(key), 'credential leaked into an RPC response')
  return reply.result
}
try {
  const { documentBuffer } = await import(pathToFileURL(join(app, 'runtime/dist/shared/documents.js')).href)
  for (const format of ['pdf', 'docx']) {
    const bytes = await documentBuffer({format, title:'中文报告', content:'安装包文档生成检查'})
    assert.ok(bytes.length > 2000)
    assert.equal(bytes.subarray(0,format === 'pdf' ? 5 : 2).toString(), format === 'pdf' ? '%PDF-' : 'PK')
  }
  console.log('PASS packaged PDF and Word with Chinese text')
  browser = await chromium.launch({headless:true, ...(mac && process.env.CI ? {channel:'chrome'} : {})})
  const page = await launch('setup')
  const dialog = page.getByRole('dialog', {name:'连接你的 AI 模型'})
  await dialog.waitFor()
  await page.evaluate(() => document.fonts.ready)
  await page.screenshot({path:join(output, 'model-setup.png')})
  await dialog.getByRole('button',{name:'兼容服务'}).click()
  await dialog.locator('input[type=url]').fill(base)
  await dialog.locator('input[type=password]').fill('rejected')
  await dialog.getByRole('button',{name:'读取模型'}).click()
  await dialog.getByText(/HTTP 401/).waitFor()
  await dialog.locator('input[type=password]').fill(key)
  await dialog.getByRole('button',{name:'读取模型'}).click()
  await dialog.getByText(/读取到 1 个模型/).waitFor()
  await dialog.getByRole('button',{name:'保存并进入工作台'}).click()
  await dialog.waitFor({state:'detached'})
  assert.equal((await rpc(page,'llm.status')).model, 'integration-model')
  assert.ok(!readFileSync(join(data,'store/llm-config.json'),'utf8').includes(key))
  if (!mac) assert.ok(!readFileSync(join(data,'credentials.dat'),'utf8').includes(key))
  await page.close()
  await stop()
  const second = await launch('app')
  const status = await rpc(second,'llm.status')
  assert.equal(status.apiKeySet,true)
  assert.equal(status.model,'integration-model')
  assert.equal(status.baseUrl, base)
  assert.deepEqual((await rpc(second,'llm.provider.models',{id:'compatible'})).models,['integration-model'])
  const result = await rpc(second,'llm.chat',{messages:[{role:'user',content:'test'}]})
  assert.equal(result.content,'protocol-ok',result.error)
  assert.equal(await second.locator('dialog[open]').count(),0)
  await rpc(second,'llm.provider.remove',{id:'compatible'})
  await second.close()
  await stop()
  const third = await launch('app')
  const list = await rpc(third, 'llm.providers')
  assert.ok(!list.providers.some(p => p.id === 'compatible'))
  console.log('PASS: desktop access, model setup, 401, encrypted persistence, restart, compatible chat transport and provider removal')
} finally {
  provider.close()
  await browser?.close()
  await stop()
}
