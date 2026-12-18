import { chromium } from 'playwright'
import { mkdtempSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { startServer } from '../../runtime/src/server.ts'
import { loadConfig } from '../../runtime/src/config.ts'

const root=resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const dir=mkdtempSync(join(tmpdir(),'cordi-parallel-'))
const server=await startServer({port:0,cfg:loadConfig({repoRoot:root,storeDir:dir})})
const url='http://127.0.0.1:'+server.port
const {store,runs}=server.services
const errors=[]
const browser=await chromium.launch()
async function rpc(method,params={}) {
  const reply=await (await fetch(url+'/rpc',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({method,params})})).json()
  assert.equal(reply.ok,true,reply.error)
  return reply.result
}
try {
  const page=await browser.newPage({viewport:{width:1440,height:940},reducedMotion:'reduce'})
  page.on('pageerror',e=>errors.push(e.message))
  page.setDefaultTimeout(9000)
  const sessions=[]
  const runIds=[]
  // 保持阶段打开，单独验收准入和会话控制。不写入模拟运行状态或指标。
  runs.registerStage('prepare', async ctx=>{
    ctx.step('并发验收 · 等待控制指令')
    while(!ctx.pauseRequested()&&!ctx.stopRequested()) await new Promise(r=>setTimeout(r,60))
    return {}
  })
  for(let i=1;i<=3;i++){
    const title='调度测试 '+i+' · 任务'+['甲','乙','丙'][i-1]
    const {session}=await rpc('agent.session.create',{title,mode:'research'})
    const teamId='parallel-team-'+i
    sessions.push(session)
    store.upsertSession({...session,teamId})
    const planId='parallel-plan-'+i
    const now=new Date().toISOString()
    store.upsertPlan({id:planId,sessionId:session.id,teamId,version:1,intentVersion:1,objective:title,
      experiments:[],hypotheses:[],resourceAssignments:[],evidenceCriteria:[],createdAt:now,updatedAt:now})
    runIds.push((await rpc('swarm.plan.review',{teamId,planId,version:1,decision:'approve',clientRequestId:'parallel-'+i})).runId)
  }
  const states=()=>runIds.map(id=>runs.get(id).status)
  assert.deepEqual(states(),['running','running','queued'])
  await page.goto(url)
  await page.locator('.v2-filters select').selectOption('queued')
  const rows=page.locator('.cs-session-row')
  await rows.filter({hasText:'任务丙'}).first().waitFor()
  assert.equal(await rows.count(),1)
  await page.locator('.v2-filters select').selectOption('running')
  await rows.filter({hasText:'任务甲'}).first().click()
  await page.locator('.run-bar-head strong').getByText('运行中').waitFor()
  await page.locator('.pick select').selectOption(sessions[2].id)
  await page.locator('.monitor').getByText('队列第 1 位').waitFor()
  await page.locator('.v2-filters button').getByText('全部').click()
  assert.equal(await page.locator('.monitor').getByText('暂停',{exact:true}).count(),0)
  await page.screenshot({path:join(root,'output','10-parallel.png')})
  const action=name=>page.locator('.run-actions').getByRole('button',{name,exact:true}).click()
  const started=performance.now()
  await action('暂停')
  await page.locator('.run-bar-head strong').getByText('已暂停').waitFor()
  await page.locator('.monitor>header span').getByText('运行中').waitFor()
  const delay=performance.now()-started
  assert.deepEqual(states(),['paused','running','running'])
  console.log('Pause A -> C running in independent monitor',Math.round(delay),'ms')
  await action('继续')
  await page.locator('.run-bar-head strong').getByText('排队中').waitFor()
  assert.deepEqual(states(),['queued','running','running'])
  await page.locator('.swap button').click()
  await page.locator('.run-bar-head strong').getByText('运行中').waitFor()
  await action('终止')
  await page.locator('.run-bar-head strong').getByText('已停止').waitFor()
  await page.locator('.v2-filters select').selectOption('stopped')
  await rows.filter({hasText:'任务丙'}).first().waitFor()
  assert.deepEqual(states(),['running','running','stopped'])
  assert.deepEqual(errors,[])
  console.log('Browser: three approvals, filters, queue position, pause, resume, monitor promotion and manual stop OK')
} finally {
  await browser.close()
  await server.close()
}
