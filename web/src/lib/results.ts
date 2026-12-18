export interface Metric {
  metricName: string
  datasetRef: string
  split: string
  unit?: string
  value: number
  artifactId: string
}
export interface Experiment {
  id: string
  title: string
  purpose: string
  status: string
  attempt: number
  failureCount?: number
  error?: string
  expected: string[]
  metrics: Metric[]
  artifacts: { id: string; relativePath: string; kind: string }[]
}
export const purposes: Record<string, string> = { baseline:'基线', comparison:'对比', ablation:'消融', main:'主实验' }
export function comparison(experiments: Experiment[]) {
  const rows: { exp: Experiment; name: string; metric?: Metric; delta?: number; base?: string }[] = []
  for (const exp of experiments) {
    const metrics = exp.metrics.filter(m => Number.isFinite(m.value))
    for (const metric of metrics) {
      const baseline = experiments.find(e => e.purpose === 'baseline' && e.status === 'succeeded' &&
        e.metrics.some(m => comparable(m, metric)))
      const ref = baseline?.metrics.find(m => comparable(m, metric))
      const paired = exp.purpose !== 'baseline' && exp.status === 'succeeded' && ref !== undefined
      rows.push({ exp, name:metric.metricName, metric, delta: paired ? metric.value - ref.value : undefined, base: paired ? baseline?.id : undefined })
    }
    for (const name of exp.expected) if (!metrics.some(m => m.metricName === name)) rows.push({ exp, name })
    if (!metrics.length && !exp.expected.length) rows.push({ exp, name:'—' })
  }
  return rows
}
export function comparable(a: Metric, b: Metric) {
  return a.metricName === b.metricName && !!a.datasetRef && a.datasetRef === b.datasetRef
    && !!a.split && a.split === b.split && !!a.unit?.trim() && a.unit === b.unit && Number.isFinite(a.value)
}
export const numberText = (v?: number) => v == null ? '—' : String(Number(v.toPrecision(7)))
export function formatReport(experiments: Experiment[], format: 'md'|'csv', runId: string) {
  const table = [['运行','实验编号','实验','类型','指标','数值','基线编号','差值','单位','数据集','划分','指标文件','日志']]
  for (const {exp, name, metric, delta, base} of comparison(experiments)) {
    const file = (id?: string) => exp.artifacts.find(a => a.id === id)?.relativePath ?? ''
    table.push([runId, exp.id, exp.title, purposes[exp.purpose] ?? exp.purpose, name, String(metric?.value ?? '—'),
      base ?? '', numberText(delta), metric?.unit ?? '', metric?.datasetRef ?? '', metric?.split ?? '',
      file(metric?.artifactId), exp.artifacts.find(a => a.kind === 'log')?.relativePath ?? ''])
  }
  if (format === 'csv') return '\uFEFF' + table.map(row => row.map(s => '"' + s.replaceAll('"','""') + '"').join(',')).join('\r\n')
  table.splice(1,0,table[0].map(() => '---'))
  return '# 实验对比 · ' + runId + '\n\n' + table.map(row => '| ' + row.map(s => s.replaceAll('|','\\|').replace(/\r?\n/g,' ')).join(' | ') + ' |').join('\n')
}
