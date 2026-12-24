// 先构建 runtime 和 web。使用独立存储与本机模型协议测试端点。
import { chromium } from 'playwright'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync, existsSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'

const root = mkdtempSync(join(tmpdir(),'cordi-dialogue-'))
const out = resolve(import.meta.dirname, '../../output/dialogue')
mkdirSync(out,{recursive:true})
process.env.SWARM_STORE_DIR = join(root, 'store')
process.env.CORDISWARM_CONFIG_DIR = join(root, 'config')
delete process.env.DEEPSEEK_API_KEY
delete process.env.OPENAI_API_KEY
const { startServer } = await import('../../runtime/dist/server.js')
const calls = []
const slow = Promise.withResolvers()
const started = Promise.withResolvers()
const model = createServer(async (req,res) => {
  let payload = ''
  for await (const chunk of req) payload += chunk
  const { messages = [], stream } = JSON.parse(payload || '{}')
  const prompt = messages.at(-1)?.content || ''
  calls.push(messages)
  if (prompt === 'Keep working') {
    started.resolve()
    await slow.promise
  }
  const question = JSON.stringify({ question:'本次分析应该优先关注什么？', options:[
    {key:'A',label:'准确率'},{key:'B',label:'响应速度'},{key:'C',label:'运行成本'},
  ]})
  const content = prompt.includes('项目想法') ? question : 'Reply to ' + prompt
  if (!stream) {
    res.writeHead(200,{'Content-Type':'application/json'})
    return res.end(JSON.stringify({choices:[{message:{role:'assistant',content}}]}))
  }
  res.writeHead(200,{'Content-Type':'text/event-stream'})
  res.write('data: ' + JSON.stringify({choices:[{delta:{content}}]}) + '\n\n')
  res.end('data: [DONE]\n\n')
})
model.listen(0,'127.0.0.1')
await once(model,'listening')
const runtime = await startServer({port:0})
const base = 'http://127.0.0.1:' + runtime.port
const rpc = async (method,params={}) => {
  const response = await fetch(base+'/rpc',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({method,params})})
  const reply = await response.json()
  assert.ok(reply.ok, method + ' ' + reply.error)
  return reply.result
}
const {store,sessions} = runtime.services
let browser, page
try {
  runtime.llm.upsertProvider({id:'dialogue',name:'Local test',protocol:'openai-chat',kind:'remote',
    baseUrl:'http://127.0.0.1:'+model.address().port+'/v1',requiresKey:false,models:['dialogue'],defaultModel:'dialogue'})
  await runtime.llm.select({provider:'dialogue'})
  browser = await chromium.launch()
  page = await browser.newPage({viewport:{width:1280,height:768},reducedMotion:'reduce'})
  page.setDefaultTimeout(6500)
  const errors=[]
  page.on('pageerror',e=>errors.push(e.message))
  const home = page.locator('.cs-composer textarea')
  const input = page.locator('.cs-conversation-composer textarea')
  const button = name=>page.getByRole('button',{name,exact:true}).first()
  const row = title=>page.locator('.cs-session-row:visible').filter({hasText:title}).first()
  const messages = page.locator('.cs-message-column')
  const send = async (box,text) => {await box.fill(text); await box.press('Enter')}
  const answer = text => messages.getByText(text,{exact:true}).first().waitFor()
  async function usable() {
    await input.waitFor()
    assert.ok(await input.evaluate(el=>{
      const r=el.getBoundingClientRect()
      return r.width>140 && r.y>0 && r.bottom<=innerHeight && document.elementFromPoint(r.x+16,r.y+10)===el
    }), '输入框应可见且可直接输入')
  }
  async function action(title,id) {
    await row(title).hover()
    await row(title).locator('[aria-label^="会话操作"]').click()
    await page.locator('.v2-action[data-action="'+id+'"]').click()
  }
  const shot = name=>page.screenshot({path:join(out,name+'.png')})
  await page.goto(base)
  await home.waitFor()
  await page.evaluate(()=>document.fonts.ready)
  await send(home,'Keep working')
  await button('停止生成').waitFor()
  await Promise.race([started.promise, page.waitForTimeout(5000)])
  assert.equal(calls.at(-1)?.at(-1)?.content,'Keep working')
  await send(input,'Queued follow-up')
  await answer('Queued follow-up')
  await input.fill('Draft in A')
  await action('Keep working','delete')
  await button('永久删除').click()
  await page.locator('.delete-dialog [role=alert]').waitFor()
  await page.locator('.delete-dialog').getByText('取消').click()
  await button('新建对话').click()
  await home.waitFor()
  assert.equal(await home.inputValue(),'')
  await send(home,'Hello there')
  await answer('Reply to Hello there')
  await usable()
  await input.fill('Draft in B')
  slow.resolve()
  await sessions.drain()
  const queued = calls.find(m=>m.at(-1)?.content==='Queued follow-up')
  assert.deepEqual(queued.slice(-3).map(m=>m.content),['Keep working','Reply to Keep working','Queued follow-up'])
  assert.equal(await input.inputValue(),'Draft in B')
  assert.doesNotMatch(await messages.innerText(),/Keep working/)
  await send(input,'Please continue')
  await answer('Reply to Please continue')
  assert.deepEqual(calls.at(-1).slice(-3).map(m=>m.content),['Hello there','Reply to Hello there','Please continue'])
  await shot('conversation')
  console.log('连续对话、排队、运行中保护、切换后回执和草稿隔离通过')
  await button('选择指令').click()
  await page.locator('.cs-menu-panel').getByText('新建会话',{exact:true}).click()
  await home.waitFor()
  await row('Keep working').click()
  await answer('Reply to Queued follow-up')
  assert.equal(await input.inputValue(),'Draft in A')
  const id=(await rpc('agent.session.list')).sessions.find(s=>s.title==='Keep working').id
  const log=store.sessionLogPath(id)
  assert.ok(existsSync(log))
  const keep=join(store.sessionDir(id),'result.txt')
  writeFileSync(keep,'keep')
  await action('Keep working','pin')
  await action('Keep working','star')
  await action('Keep working','delete')
  await page.locator('.delete-dialog[open]').waitFor()
  await shot('delete')
  await page.keyboard.press('Escape')
  assert.ok(existsSync(log))
  await action('Keep working','delete')
  await button('永久删除').click()
  await home.waitFor()
  await row('Keep working').waitFor({state:'hidden'})
  assert.ok(!existsSync(log) && existsSync(keep))
  assert.ok(!store.readSession(id))
  assert.equal((await rpc('session.ops.search',{query:'Queued follow-up'})).items.length,0)
  await page.locator('.delete-dialog').waitFor({ state:'hidden' })
  await page.reload()
  await home.waitFor()
  await row('Hello there').waitFor()
  assert.equal(await row('Keep working').count(),0)
  assert.ok(!JSON.stringify((await rpc('store.read',{key:'web-ui'})).value).includes(id))
  console.log('取消、彻底删除会话、保留文件、重载后偏好清理通过')
  const another = (await rpc('agent.session.create',{title:'Temporary chat'})).session
  await page.reload()
  await row('Hello there').click()
  await input.fill('Draft after immediate reload')
  await action(another.title,'delete')
  await button('永久删除').click()
  await page.locator('.delete-dialog').waitFor({ state:'hidden' })
  await page.reload()
  await input.waitFor()
  assert.equal(await input.inputValue(),'Draft after immediate reload')
  await button('新建对话').click()
  await action('Hello there','archive')
  await row('Hello there').waitFor({state:'hidden'})
  await button('视图选项').click()
  await page.getByRole('switch',{name:'显示已归档'}).click()
  await page.keyboard.press('Escape')
  await button('删除会话：Hello there').click()
  await button('永久删除').click()
  await page.locator('.delete-dialog').waitFor({state:'hidden'})
  assert.equal((await rpc('session.ops.archived')).sessions.length,0)
  assert.equal((await rpc('agent.session.list')).sessions.length,0)
  await button('新会话').click()
  await page.locator('.cs-work-card').filter({hasText:'科研'}).click()
  await send(home,'比较两种图像分类方法在同一测试集上的表现')
  await page.locator('.cs-init-option').first().waitFor()
  await usable()
  await shot('research')
  await page.setViewportSize({width:390,height:630})
  await page.waitForFunction(() => {
    const list = document.querySelector('.cs-message-list').getBoundingClientRect()
    const q = document.querySelector('.cs-init-question').getBoundingClientRect()
    return q.top >= list.top && q.bottom <= list.bottom
  })
  await usable()
  await shot('narrow')
  await send(input,'我想优先考虑准确率')
  await answer('我想优先考虑准确率')
  await page.locator('.cs-init-card-index').filter({hasText:'第 2'}).waitFor()
  await usable()
  await page.keyboard.press('Control+Shift+o')
  await home.waitFor()
  console.log('归档后删除最后一项、科研提问与自由输入、窄窗和快捷键通过')
  const long=(await rpc('agent.session.create',{title:'Long chat'})).session
  for (let i=0;i<26;i++) store.appendMessage({id:'test-'+i,sessionId:long.id,kind:'assistant',content:'History '+i,receivedAt:new Date().toISOString()})
  await rpc('agent.message.send',{sessionId:long.id,text:'Tell me more',clientRequestId:'test-last'})
  await sessions.drain(long.id)
  assert.equal(calls.at(-1).at(-2).content,'History 25')
  assert.deepEqual(errors,[])
  console.log('长对话使用最近上下文通过')
} catch(error) {
  console.error('Latest page', (await page?.locator('body').innerText())?.slice(-620))
  await page?.screenshot({path:join(out,'debug.png')})
  throw error
} finally {
  slow.resolve()
  await browser?.close()
  await runtime.close()
  model.close()
  rmSync(root,{recursive:true,force:true})
}
