import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'

const check = process.argv.includes('--check')
if (check) process.env.SWARM_STORE_DIR = mkdtempSync(join(tmpdir(),'cordi-launch-'))
const { startServer } = await import('../runtime/src/server.ts')
const handle = await startServer()
const url = 'http://127.0.0.1:' + handle.port
async function rpc(method) {
  const res = await fetch(url + '/rpc', {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({method,params:{}})})
  const reply = await res.json()
  assert.ok(reply.ok, reply.error)
  return reply.result
}
console.log('CordiSwarm 2.0   ' + url)
if (check) {
  try {
    assert.equal((await (await fetch(url+'/health')).json()).status,'ok')
    assert.match(await (await fetch(url)).text(),/CordiSwarm 2\.0/)
    const activity = await rpc('agent.session.activity')
    assert.deepEqual(activity.sessions,[])
    console.log('Windows launcher, HTTP health, Web, isolated session RPC OK')
    const {provider,model,apiKeySet,ollama} = await rpc('llm.status')
    console.log('Model configuration', {provider,model,apiKeySet,ollamaOnline:ollama?.running})
  } finally { await handle.close() }
} else {
  const recovered = handle.services.sessions.recoverPendingTurns()
  if (recovered) console.log('恢复未完成会话', recovered)
  if (process.env.CORDISWARM_NO_BROWSER !== '1') {
    const browser = spawn('explorer.exe',[url],{windowsHide:true,stdio:'ignore',detached:true})
    browser.on('error', () => console.log('请在浏览器打开 ' + url))
    browser.unref()
  }
  let closing = false
  async function stop() {
    if (closing) return
    closing = true
    await handle.close()
  }
  process.on('SIGINT',stop)
  process.on('SIGTERM',stop)
}
