// After building runtime and web, run with node web/scripts/verify-updates.mjs.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium } from 'playwright'

const dir = mkdtempSync(join(tmpdir(), 'cordi-updates-'))
const output = resolve(import.meta.dirname, '../../output/updates')
mkdirSync(output, { recursive: true })
process.env.SWARM_STORE_DIR = dir
process.env.CORDISWARM_CONFIG_DIR = join(dir, 'config')
delete process.env.OPENAI_API_KEY
delete process.env.DEEPSEEK_API_KEY
const { startServer } = await import('../../runtime/dist/server.js')
const { checkDesktopUpdate } = await import('../../runtime/dist/desktop-updates.js')
const desktopToken = 'updates-test'
const desktopVersion = '2.0.3'
const server = await startServer({ port: 0, desktopVersion, desktopToken })
const origin = 'http://127.0.0.1:' + server.port
const original = globalThis.fetch
let calls = 0, latest = '2.0.10', offline = false, downloads = 0
const githubCalls = []
globalThis.fetch = async (url, options) => {
  if (String(url).startsWith('https://github.com/LikeLance/CordiSwarm-2.0/releases/download/')) {
    downloads++
    return new Response(new Uint8Array(52953088))
  }
  if (url !== 'https://api.github.com/repos/LikeLance/CordiSwarm-2.0/releases/latest') return original(url, options)
  calls++
  if (offline) throw new Error('offline')
  return Response.json({
    tag_name: 'v' + latest, draft: false, prerelease: false,
    assets: ['CordiSwarm-Setup-x64.exe', 'CordiSwarm-macOS-universal.dmg'].map(name => ({ name, size: 52953088, state: 'uploaded' })),
    body: '- 优化长会话的加载速度。\n- 支持在设置中查看版本并手动检查更新。\n- 可以跳过当前版本或稍后提醒。',
  })
}
let browser
try {
  assert.equal((await original(origin + '/desktop/update')).status, 403)
  browser = await chromium.launch()
  const page = await browser.newPage({ viewport: { width: 1200, height: 780 }, colorScheme: 'dark' })
  page.setDefaultTimeout(9000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.addInitScript(() => { window.chrome ??= {}; window.chrome.webview = {} })
  await page.route(origin + '/**', route => route.continue({
    headers: { ...route.request().headers(), 'x-cordiswarm-desktop': desktopToken },
  }))
  await page.route('https://github.com/**', route => {
    githubCalls.push(route.request().url())
    return route.fulfill({ status: 204 })
  })
  const dialog = page.locator('.update-dialog[open]')
  const automatic = page.getByLabel('自动检查更新')
  const settings = page.locator('button.cs-settings')
  const check = page.getByRole('button', { name: '检查更新', exact: true })
  const open = () => page.goto(origin + '/?desktop=app')
  const saved = async () => (await (await original(origin + '/rpc', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-cordiswarm-desktop': desktopToken },
    body: JSON.stringify({ method: 'store.read', params: { key: 'web-ui' } }),
  })).json()).result.value?.updates
  await page.goto(origin + '/?desktop=setup')
  await page.waitForTimeout(3600)
  assert.equal(calls, 0)
  await open()
  await dialog.waitFor()
  assert.match(await dialog.innerText(), /v2\.0\.10/)
  assert.equal(downloads, 0)
  assert.match(await dialog.locator('.download').innerText(), /下载 Windows 版/)
  await page.evaluate(() => document.documentElement.dataset.csTheme = 'dark')
  await page.screenshot({ path: join(output, 'windows-prompt.png') })
  await dialog.getByRole('button', { name: '稍后提醒' }).click()
  await page.waitForTimeout(350)
  assert.ok((await saved()).remindAt > Date.now() + 23 * 60 * 60 * 1000)
  await open()
  await page.waitForTimeout(4200)
  assert.equal(calls, 2)
  assert.equal(await dialog.count(), 0)
  await settings.click()
  await check.click()
  await dialog.getByText('跳过此版本').click()
  await page.waitForTimeout(350)
  assert.equal((await saved()).skipped, latest)
  await open()
  await page.waitForTimeout(4200)
  assert.equal(await dialog.count(), 0)
  assert.equal(calls, 4)
  latest = '2.0.11'
  await open()
  await dialog.waitFor()
  assert.match(await dialog.innerText(), /v2\.0\.11/)
  await page.keyboard.press('Escape')
  await settings.click()
  await automatic.uncheck()
  await page.waitForTimeout(350)
  await open()
  await page.waitForTimeout(4000)
  assert.equal(calls, 5)
  await settings.click()
  assert.equal(await automatic.isChecked(), false)
  offline = true
  await check.click()
  await page.getByText('暂时无法检查更新，请稍后重试').waitFor()
  offline = false
  latest = desktopVersion
  await check.click()
  await page.getByText('已是最新正式版').waitFor()
  await page.screenshot({ path: join(output, 'settings.png') })
  latest = '2.0.12'
  await page.addInitScript(() => { window.cordiMac = true })
  await page.route(origin + '/desktop/update', async route => route.fulfill({
    json: { version: desktopVersion, update: await checkDesktopUpdate(desktopVersion, 'darwin') },
  }))
  await open()
  await settings.click()
  await check.click()
  await dialog.waitFor()
  await page.setViewportSize({ width: 375, height: 640 })
  await page.evaluate(() => document.documentElement.dataset.csTheme = 'light')
  assert.match(await dialog.innerText(), /下载 Mac 版/)
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth))
  await page.screenshot({ path: join(output, 'mac-narrow.png') })
  assert.equal(githubCalls.length, 0)
  assert.equal(downloads, 0)
  await page.unroute(origin + '/desktop/update')
  await page.evaluate(() => fetch('/desktop/update'))
  await dialog.locator('.download').click()
  await dialog.getByRole('button', { name: '查看安装包', exact: true }).waitFor()
  assert.equal(downloads, 1)
  assert.equal(githubCalls.length, 0)
  await dialog.getByRole('button', { name: '稍后提醒' }).click()
  const { cleanInstalledUpdates } = await import('../../runtime/dist/desktop-updates.js')
  const { existsSync } = await import('node:fs')
  const file = join(dir, 'updates', latest, process.platform === 'darwin' ? 'CordiSwarm-macOS-universal.dmg' : 'CordiSwarm-Setup-x64.exe')
  assert.ok(existsSync(file))
  cleanInstalledUpdates(join(dir, 'updates'), desktopVersion)
  assert.ok(existsSync(file))
  cleanInstalledUpdates(join(dir, 'updates'), latest)
  assert.equal(existsSync(file), false)
  assert.deepEqual(errors, [])
  console.log('Passed: desktop authentication, setup, reminders, skip and next release, manual check, persisted opt-out, offline, current, Windows and Mac layout, user-started managed download and post-upgrade cleanup.')
} finally {
  globalThis.fetch = original
  await browser?.close()
  await server.close()
  rmSync(dir, { recursive: true, force: true })
}
