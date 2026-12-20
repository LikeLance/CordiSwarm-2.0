import { chromium } from 'playwright'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname,join,resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { startServer } from '../../runtime/src/server.ts'
import { loadConfig } from '../../runtime/src/config.ts'
import { registerResearchStages } from '../../runtime/src/swarm/research-stages.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const out = join(root,'output')
const storeDir = mkdtempSync(join(tmpdir(),'cordi-verify-'))
const cfg = loadConfig({ repoRoot:root, storeDir, jobWorkspaceRoot:join(storeDir,'jobs') })
const handle = await startServer({ port:0, cfg })
const { store, runs } = handle.services
const base = 'http://127.0.0.1:'+handle.port
const errors=[]
async function call(method,params={}) {
  const res = await fetch(base+'/rpc',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({method,params})})
  const reply=await res.json()
  assert.equal(reply.ok,true,method+' '+reply.error)
  return reply.result
}
let browser
try {
  browser=await chromium.launch({headless:true})
  const page=await browser.newPage({ viewport:{width:1440,height:920}, reducedMotion:'reduce' })
  page.setDefaultTimeout(8500)
  page.on('pageerror',e=>{errors.push(e.message);console.error(e.message)})
  let offline=false
  page.on('console',m=>{if(!offline && m.type()==='error') console.error(m.text().slice(0,250))})
  const shot=async name=>{
    await page.evaluate(()=>document.fonts.ready)
    await page.waitForTimeout(450)
    await page.screenshot({path:join(out,name+'.png')})
  }
  await page.goto(base)
  await page.locator('.cs-composer textarea').waitFor()
  await page.waitForTimeout(900)
  await shot('01-home')
  async function drag(selector,delta) {
    const box = await page.locator(selector).boundingBox()
    const x = box.x+box.width/2
    await page.mouse.move(x,250)
    await page.mouse.down()
    await page.mouse.move(x+delta,250,{steps:8})
    await page.mouse.up()
  }
  await drag('.cs-sidebar-resize',16)
  await drag('.cs-dock-resize',-12)
  await page.waitForTimeout(550)
  const dimensions = (await call('store.read',{key:'web-ui'})).value
  assert.equal(dimensions.sidebarWidth,296)
  assert.equal(dimensions.dockWidth,376)
  assert.equal((await call('agent.session.activity')).sessions.length,0)
  const a=(await call('agent.session.create',{title:'检索性能研究 · 顺序扫描与集合索引',mode:'research'})).session
  const b=(await call('agent.session.create',{title:'方法讨论与文献整理'})).session
  console.log('session',a.id,b.id)
  const source=readFileSync(join(root,'runtime','src','swarm','agent-session.ts'),'utf8').split('\n')
  for(let i=0;i<155;i++) store.appendMessage({sessionId:b.id,kind:'assistant',id:'fragment-'+i,receivedAt:new Date().toISOString(),
    content:'源码阅读 · 片段 '+i+'\n\n```ts\n'+source.slice(i*8,i*8+8).join('\n')+'\n```'})
  await page.reload()
  await page.getByText(b.title,{exact:true}).first().click()
  for(const [selector,expected] of [['.cs-sidebar-resize',296],['.cs-dock-resize',1440-376]]) {
    const rect=await page.locator(selector).boundingBox()
    assert.equal(rect.x+rect.width/2,expected)
  }
  console.log('resize and layout persistence OK')
  await page.locator('.cs-conversation').getByText('源码阅读 · 片段 154',{exact:false}).first().waitFor()
  for(const action of ['star','pin']){
    const row = page.locator('.cs-session-row').filter({hasText:a.title}).first()
    await row.hover()
    await row.locator('[aria-label^="会话操作"]').first().click()
    await page.locator('.v2-action[data-action="'+action+'"]').click()
    await page.keyboard.press('Escape')
  }
  for(const filter of ['置顶','收藏','全部']){
    await page.locator('.v2-filters button').filter({hasText:filter}).click()
    assert.equal(await page.locator('.cs-session-row').count(),filter==='全部'?2:1)
  }
  console.log('long session, pinned, favorites and filtering OK')
  await page.locator('.cs-conversation textarea').first().fill('讨论稿 · 保留在原会话')
  await page.waitForTimeout(500)
  await page.locator('.cs-session-row').filter({hasText:a.title}).first().click()
  assert.equal(await page.locator('.cs-conversation textarea').first().inputValue(),'')
  await page.locator('.cs-session-row').filter({hasText:b.title}).first().click()
  assert.equal(await page.locator('.cs-conversation textarea').first().inputValue(),'讨论稿 · 保留在原会话')
  await page.keyboard.press('Control+k')
  await page.locator('dialog[open] input').fill('检索性能')
  await shot('02-search')
  await page.keyboard.press('Escape')
  await page.waitForTimeout(400)
  await page.reload()
  await page.locator('.cs-conversation textarea').first().waitFor()
  assert.equal(await page.locator('.cs-conversation textarea').first().inputValue(),'讨论稿 · 保留在原会话')
  console.log('draft isolation, persistence, search OK')
  await page.getByRole('button',{name:'实时监控',exact:true}).first().click()
  await page.locator('.pick select').selectOption(a.id)
  await page.locator('.swap button').waitFor()
  assert.equal(await page.locator('.cs-conversation textarea').first().inputValue(),'讨论稿 · 保留在原会话')
  await shot('03-monitor')
  offline=true
  await page.context().setOffline(true)
  await page.locator('.monitor .warn[role=alert]').waitFor()
  await page.locator('.cs-conversation textarea').first().fill('离线编辑的讨论稿')
  await page.waitForTimeout(450)
  await page.context().setOffline(false)
  await page.locator('.monitor .warn[role=alert]').waitFor({state:'hidden'})
  offline=false
  assert.equal(await page.locator('.cs-conversation textarea').first().inputValue(),'离线编辑的讨论稿')
  await page.waitForTimeout(500)
  assert.equal((await call('store.read',{key:'web-ui'})).value.composers[b.id].text,'离线编辑的讨论稿')
  console.log('offline / reconnect with draft persistence OK')
  await page.locator('.swap button').click()
  await page.waitForTimeout(500)
  // 给隔离验收计划提供本地检索脚本，实测同一份源码上的查询用时与命中数。
  const script = `
    import {readFileSync,writeFileSync} from 'node:fs'
    const corpus = readFileSync(process.env.CORDISWARM_DATASET,'utf8').split(/[^A-Za-z]+/).filter(Boolean)
    const queries = ['session','sessionId','store','execution','experiment','approval','workspace','config','controller','unknownWord']
    const words = new Set(corpus)
    const distinct = [...words]
    const method = process.env.CORDISWARM_EXPERIMENT_ID
    let hits=0
    const t=performance.now()
    for(let i=0; i<2000; i++){
      const k=queries[i%queries.length]
      if(method==='scan'?corpus.includes(k):method==='unique'?distinct.includes(k):words.has(k))hits++
    }
    const latency_ms = performance.now()-t
    console.log(method, 'queries', 2000, 'hits', hits, 'ms',latency_ms)
    writeFileSync(process.env.CORDISWARM_METRICS_FILE,JSON.stringify({latency_ms,hits,$meta:{split:'test',units:{latency_ms:'ms',hits:'次'}}}))
  `
  registerResearchStages({cfg,store,runs,registry:handle.registry,
    codeGenerator:async()=>({relativePath:'lookup.mjs',content:script})})
  // 本用例只验收实验及评估，进入图稿阶段后用正常控制接口暂停。
  runs.registerStage('figures',async ctx=>{
    const run=runs.get(ctx.run.id)
    await runs.control(run.id,'pause',run.version)
    return {}
  })
  const teamId = 'team-lookup'
  const now=new Date().toISOString()
  const datasetRef = join(root,'runtime','src','swarm','agent-session.ts')
  store.upsertSession({...a,teamId})
  const experiments=['scan','index','unique'].map((id,i)=>({
    id, title:['顺序扫描','集合索引','仅去重，保留线性查找'][i],purpose:['baseline','comparison','ablation'][i],datasetRef,modelRef:'Node.js',
    codePath:'lookup.mjs',evaluationCommand:'node lookup.mjs', metrics:['latency_ms','hits'],dependsOn:i?['scan']:[]
  }))
  const planId = 'plan-lookup'
  store.upsertPlan({id:planId, teamId,sessionId:a.id,version:1,intentVersion:1,objective:a.title,
    hypotheses:[],experiments,resourceAssignments:[{id:'source',kind:'dataset',locator:datasetRef}],
    evidenceCriteria:['比较相同查询的用时与命中数'],createdAt:now,updatedAt:now})
  const {runId} = await call('swarm.plan.review',{teamId,planId,version:1,decision:'approve',clientRequestId:'lookup-review'})
  await runs.drain()
  const actual=await call('swarm.run.results',{runId,sessionId:a.id})
  console.log('experiment',actual.run.status,actual.run.stage,actual.run.error, actual.experiments.map(x=>x.status))
  assert.equal(actual.run.status,'paused')
  const evidence=join(out,'evidence')
  mkdirSync(evidence,{recursive:true})
  assert.equal(actual.experiments.length,3)
  assert.equal(actual.failureCount,0)
  for(const exp of actual.experiments){
    assert.equal(exp.status,'succeeded')
    const metric=exp.metrics[0]
    assert.equal(metric.unit,'ms')
    const proof=await call('swarm.artifact.read',{sessionId:a.id,artifactId:metric.artifactId})
    assert.equal(JSON.parse(proof.content)[metric.metricName],metric.value)
    const log=await call('swarm.artifact.read',{sessionId:a.id,artifactId:exp.artifacts.find(a=>a.kind==='log').id})
    assert.match(log.content,/queries 2000/)
    for(const art of exp.artifacts.filter(item=>['metrics','log','code'].includes(item.kind))){
      const raw=await call('swarm.artifact.read',{sessionId:a.id,artifactId:art.id})
      assert.ok(!raw.hasMore)
      writeFileSync(join(evidence,art.relativePath),raw.content)
    }
  }
  await page.reload()
  await page.getByRole('button',{name:'任务通知',exact:true}).click()
  await page.locator('dialog[open] .entries button').filter({hasText:'实验完成'}).first().click()
  await page.getByRole('tab',{name:'实验结果'}).first().click()
  await page.locator('.cs-main .evidence article').nth(2).waitFor()
  await page.locator('.monitor nav button').nth(1).click()
  await page.locator('.monitor .web-stage').waitFor()
  await shot('04-experiments')
  assert.ok(await page.locator('.cs-main .evidence header').first().evaluate(el=>el.getBoundingClientRect().top>0))
  await page.locator('.monitor .expand').click()
  await page.locator('.monitor dialog .web-node.is-member').first().waitFor()
  await shot('09-network')
  await page.keyboard.press('Escape')
  await page.locator('.web-node.is-member').first().click()
  await page.locator('.web-detail').waitFor()
  await page.locator('.cs-main .evidence button').filter({hasText:'日志'}).first().click()
  await page.locator('pre').filter({hasText:'queries 2000'}).first().waitFor()
  await shot('05-evidence')
  for (const [label,ext] of [['CSV','csv'],['Markdown','md']]) {
    const downloading = page.waitForEvent('download')
    await page.locator('.cs-main .evidence').getByText(label,{exact:true}).click()
    const file=join(out,'lookup.'+ext)
    await (await downloading).saveAs(file)
    const exported = readFileSync(file,'utf8')
    for(const exp of actual.experiments) {
      for(const metric of exp.metrics) assert.ok(exported.includes(String(metric.value)))
      assert.ok(exported.includes(exp.artifacts.find(art=>art.kind==='log').relativePath))
    }
  }
  await page.locator('.cs-top-actions button').nth(1).click()
  await shot('06-light')
  assert.equal(await page.evaluate(()=>document.documentElement.getAttribute('data-cs-theme')),'light')
  await page.setViewportSize({width:390,height:844})
  // 从桌面缩到手机尺寸时应先让出主会话，手动打开监控后再检查收起操作。
  await page.locator('.dock-nav').waitFor({state:'hidden'})
  await page.getByRole('button',{name:'实时监控',exact:true}).first().click()
  await page.locator('.dock-nav button').last().click()
  await page.getByRole('tab',{name:'对话'}).first().click()
  await shot('07-mobile')
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
  await page.getByRole('button',{name:'实时监控',exact:true}).first().click()
  await page.locator('.monitor').waitFor()
  await shot('08-drawer')
  assert.deepEqual(errors,[])
  console.log('measurements, source artifacts, graph, downloads, theme and narrow screen OK')
  console.log('independent monitor OK')
} finally {
  await browser?.close()
  await handle.close()
  console.log("Runtime and browser closed")
}
