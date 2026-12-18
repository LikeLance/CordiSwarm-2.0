/** 在两个独立 Node 进程间检查中断恢复。所有输入、作业和状态均位于临时目录。 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { loadConfig } from '../runtime/src/config.ts'
import { CapabilityRegistry } from '../runtime/src/capabilities/registry.ts'
import { registerBuiltinCapabilities } from '../runtime/src/capabilities/builtins.ts'
import { SwarmStore } from '../runtime/src/swarm/store.ts'
import { ProcessJobManager } from '../runtime/src/distributed/process-job.ts'
import { ResearchRunService, createRunRecord } from '../runtime/src/swarm/research-run.ts'
import { registerResearchStages, readExperiments } from '../runtime/src/swarm/research-stages.ts'

const phase = process.argv[2]
if (!phase) {
  const storeDir = mkdtempSync(join(tmpdir(),'cordi-restart-'))
  for (const step of ['interrupt','recover']) {
    const child=spawnSync(process.execPath,[process.argv[1],step,storeDir],{
      env:{...process.env, SWARM_STORE_DIR:storeDir}, stdio:'inherit', windowsHide:true, timeout:60000,
    })
    assert.equal(child.status, step==='interrupt'?73:0)
  }
} else {
  const dir = process.argv[3]
  const cfg=loadConfig({storeDir:dir, jobWorkspaceRoot:join(dir,'jobs'),
    hosts:[{id:'local', kind:'local', workspaceRoot:join(dir,'jobs'), sshTarget:'', maxConcurrentJobs:1}]})
  const store=new SwarmStore(dir)
  const jobs=new ProcessJobManager({store,cfg})
  const runs=new ResearchRunService({store,cfg,jobs})
  const registry=new CapabilityRegistry()
  registerBuiltinCapabilities(registry,cfg)
  const datasetRef=join(dir,'sample.txt')
  const input={sessionId:'restart-session',teamId:'restart-team',planId:'restart-plan',planVersion:1,intentVersion:1}
  const runId='restart-run'
  const first=()=>readExperiments(store,runId).executions[0]
  registerResearchStages({store,cfg,registry,runs,codeGenerator:async ({experiment})=>{
    if (phase==='interrupt' && experiment.id==='second') {
      assert.equal(first().status,'succeeded')
      console.log('Before interruption',process.pid,'first job',first().jobId,'metric',first().metrics[0].id)
      // 在首项已提交、第二个进程尚未启动时硬退出，不调用 shutdown。
      process.exit(73)
    }
    return {relativePath:experiment.codePath,content:[
      "import {readFileSync,writeFileSync,appendFileSync} from 'node:fs'",
      "const text=readFileSync(process.env.CORDISWARM_DATASET,'utf8')",
      "appendFileSync('starts.txt', process.env.CORDISWARM_EXPERIMENT_ID+'\\n')",
      "writeFileSync(process.env.CORDISWARM_METRICS_FILE, JSON.stringify({length:text.length}))",
    ].join('\n')}
  }})
  runs.registerStage('learn',async()=>({status:'completed'}))
  if (phase==='interrupt') {
    const now = new Date().toISOString()
    writeFileSync(datasetRef,'CordiSwarm')
    const experiments=['first','second'].map((id,i)=>({id,title:id,purpose:i?'comparison':'baseline',
      datasetRef,modelRef:'node',codePath:id+'.mjs',evaluationCommand:'node '+id+'.mjs',metrics:['length'],dependsOn:i?['first']:[]}))
    store.upsertPlan({...input,id:input.planId,version:1,objective:'测量输入长度',hypotheses:[],experiments,
      evidenceCriteria:['length'],resourceAssignments:[{id:'source',kind:'dataset',locator:datasetRef}],createdAt:now,updatedAt:now})
    runs.start({...input,run:{...createRunRecord(input),id:runId}})
    await runs.drain()
    throw Error(runs.get(runId).error ?? '未到达中断点')
  }
  assert.equal(phase,'recover')
  const before=first()
  assert.equal(runs.get(runId).stage,'experiment')
  await runs.recover()
  await runs.drain()
  assert.equal(runs.get(runId).status,'completed',runs.get(runId).error)
  assert.deepEqual(first(),before)
  assert.equal(store.readMetrics({runId}).length,2)
  assert.equal(store.readJobs({runId}).length,2)
  const order=readFileSync(join(dir,'jobs',runId,'starts.txt'),'utf8').trim().split('\n')
  assert.deepEqual(order,['first','second'])
  console.log('After restart',process.pid,'first job',first().jobId,'metric',first().metrics[0].id)
  console.log('Actual process starts',order,'one launch per experiment. Both completed.')
  await runs.shutdown()
  await jobs.shutdown()
}
