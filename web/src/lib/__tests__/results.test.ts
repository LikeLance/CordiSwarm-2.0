import { describe, expect, it } from 'vitest'
import { comparison, formatReport, type Experiment, type Metric } from '../results'

const metric: Metric = {metricName:'latency',datasetRef:'trial',value:0,unit:'ms',split:'test',artifactId:'m'}
const baseline: Experiment = {id:'A',purpose:'baseline',title:'扫描',status:'succeeded',attempt:1,
  metrics:[metric],expected:['latency'],artifacts:[{id:'m',relativePath:'file.json',kind:'metrics'}]}
const other: Experiment = {...baseline,id:'B',purpose:'ablation',title:'索引 | "消融"',metrics:[{...metric,value:11}]}

describe('实验对比', () => {
  it('基线为零仍可比较，保留缺测项', () => {
    const rows = comparison([baseline,other,{...other,id:'C',metrics:[]}])
    expect(rows[1]).toMatchObject({base:'A',delta:11})
    expect(rows[2].metric).toBeUndefined()
    expect(rows[2].delta).toBeUndefined()
  })
  it.each([{unit:'s'},{split:'val'},{datasetRef:'other'},{metricName:'t'},{value:NaN}])('不混算 %o',patch=>{
    const rows=comparison([baseline,{...other,metrics:[{...metric,...patch}]}])
    expect(rows.every(r=>r.delta === undefined)).toBe(true)
  })
  it('两份记录都缺单位时不推断可比性', () => {
    const metrics = [{...metric,unit:undefined}]
    expect(comparison([{...baseline,metrics},{...other,metrics}])[1].delta).toBeUndefined()
  })
  it('失败不参与计算，导出保留证据和特殊字符',()=>{
    expect(comparison([baseline,{...other,status:'failed'}])[1].delta).toBeUndefined()
    const csv = formatReport([baseline,other],'csv','lookup')
    expect(csv).toContain('"索引 | ""消融"""')
    expect(csv).toContain('"11","A","11","ms","trial","test","file.json"')
    expect(formatReport([baseline,other],'md','lookup')).toContain('索引 \\|')
  })
})
