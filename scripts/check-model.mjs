// 可选的真实模型连通测试，仅向 DeepSeek 官方预设发送一条固定短消息。
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
process.env.SWARM_STORE_DIR = mkdtempSync(join(tmpdir(),'cordi-model-'))
const { startServer } = await import('../runtime/src/server.ts')
const handle = await startServer({ port:0 })
async function rpc(method,params={}) {
  const reply=await (await fetch('http://127.0.0.1:'+handle.port+'/rpc',{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({method,params})
  })).json()
  if (!reply.ok) throw Error(method+' failed')
  return reply.result
}
try {
  const p=await rpc('llm.select',{provider:'deepseek',model:'deepseek-chat',thinkingEffort:'off'})
  if (new URL(p.baseUrl).origin !== 'https://api.deepseek.com' || !p.apiKeySet) {
    console.log('DeepSeek official preset or key unavailable. No request sent.')
    process.exitCode=2
  } else {
    const result=await rpc('llm.chat',{messages:[{role:'user',content:'Reply with OK only.'}],maxTokens:16,temperature:0})
    const ok=result.ok && result.content.trim().toUpperCase().includes('OK')
    console.log('Official DeepSeek via llm.chat', {model:result.model,ok,latencyMs:result.latencyMs,
      status:ok?'OK':result.error?.match(/\b[45]\d\d\b|timeout|timed out|fetch failed|ECONNRESET|超时/i)?.[0] ?? 'no confirmation'})
    if (!ok) process.exitCode=1
  }
} finally { await handle.close() }
