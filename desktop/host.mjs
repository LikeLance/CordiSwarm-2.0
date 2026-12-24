import { existsSync, readFileSync, cpSync, mkdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { delimiter, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'

const home = process.env.CORDISWARM_DESKTOP_HOME
const root = import.meta.dirname
const mac = process.platform === 'darwin'
const bin = dirname(process.execPath)
const storeDir = join(home, 'store')
const knowledgeDir = join(home, 'knowledge')
const keyFile = join(home, 'credentials.dat')
const input = createInterface({ input: process.stdin })
const messages = input[Symbol.asyncIterator]()
const { value: desktopToken } = await messages.next()
if (!desktopToken) process.exit(1)

mkdirSync(storeDir, { recursive: true })
cpSync(join(root, 'knowledge'), knowledgeDir, { recursive: true, force: false })
process.env.SWARM_STORE_DIR = storeDir
process.env.CORDISWARM_CONFIG_DIR = join(home, 'config')
process.env.PATH = [bin, process.env.PATH, ...(mac ? ['/opt/homebrew/bin', '/usr/local/bin'] : [])].join(delimiter)
// Desktop uses the URL shown in the provider editor, even on developer machines.
for (const key of ['LLM_BASE_URL', 'LLM_PROTOCOL', 'LLM_PROVIDER', 'LLM_MODEL', 'DEEPSEEK_BASE_URL',
  'CORDISWARM_AGENT_WORKSPACE', 'CORDISWARM_JOB_WORKSPACE', 'CORDISWARM_HOSTS']) delete process.env[key]

const { loadConfig } = await import('./runtime/dist/config.js')
const { startServer } = await import('./runtime/dist/server.js')
const { LlmProviderManager } = await import('./runtime/dist/providers/registry.js')
const { writeTextAtomic } = await import('./runtime/dist/shared/json-store.js')
function protect(mode, text) {
  return execFileSync(join(bin, mac ? 'KeyStore' : 'KeyStore.exe'), [mode], {
    input: text, encoding: 'utf8', windowsHide: true, timeout: mac ? 60000 : 10000
  })
}
const keyStore = {
  load() {
    if (mac) return new Map(JSON.parse(protect('read', '')))
    if (!existsSync(keyFile)) return new Map()
    try {
      return new Map(JSON.parse(protect('read', readFileSync(keyFile, 'utf8'))))
    } catch {
      throw new Error('Windows 无法解密 credentials.dat。请使用原账户，或备份并移走该文件后重新配置。')
    }
  },
  save(keys) {
    if (mac) {
      protect('write', JSON.stringify([...keys]))
      return
    }
    writeTextAtomic(keyFile, protect('write', JSON.stringify([...keys])))
  },
}
const cfg = loadConfig({ repoRoot: root, storeDir, knowledgeDir, skillsDir: join(knowledgeDir, 'skills'), llmProvider: 'openai' })
const firstRun = !existsSync(join(storeDir, 'llm-config.json'))
const llm = new LlmProviderManager(cfg, keyStore)
const desktopVersion = readFileSync(join(root, 'version.txt'), 'utf8').trim()
const handle = await startServer({ port: 0, desktopToken, desktopVersion, cfg, llm })
handle.services.sessions.recoverPendingTurns()
console.log('CORDI_READY ' + handle.port + ' ' + (firstRun ? 'setup' : 'app'))
// The parent closes its pipe on normal exit and on a crash.
await messages.next()
await handle.close()
// Let pending network callbacks finish before Node tears down Windows handles.
// A provider that still holds the event loop open must not keep the app running.
setTimeout(() => process.exit(0), 3000).unref()
