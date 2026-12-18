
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
  