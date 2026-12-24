import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { loadConfig } from '../src/config.ts'
import { SwarmStore } from '../src/swarm/store.ts'
import { AgentSessionService } from '../src/swarm/agent-session.ts'
import { CapabilityRegistry } from '../src/capabilities/registry.ts'
import { registerBuiltinCapabilities } from '../src/capabilities/builtins.ts'
import { createAgentToolsPlugin } from '../src/plugins/agent-tools.ts'
import { decideApproval } from '../src/swarm/approval.ts'
import { learnUserMemory, readUserMemory, updateUserMemory, userMemoryContext } from '../src/swarm/user-memory.ts'

const directories: string[] = []
afterEach(() => {
  for (const dir of directories.splice(0))
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})
function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), 'cordi-assistant-'))
  directories.push(dir)
  const cfg = loadConfig({ storeDir: path.join(dir, 'store'), agentWorkspaceRoot: path.join(dir, 'workspaces') })
  const store = new SwarmStore(cfg.storeDir)
  const registry = new CapabilityRegistry()
  registerBuiltinCapabilities(registry, cfg)
  const sessions = new AgentSessionService({ cfg, store, registry })
  const session = sessions.create({ presetId: 'minimal' })
  return { dir, cfg, store, registry, sessions, session, tools: createAgentToolsPlugin(cfg).provider }
}
async function waitFor<T>(fn: () => T | undefined): Promise<T> {
  for (let i = 0; i < 100; i++) {
    const v = fn()
    if (v) return v
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error('状态未出现')
}

describe('助手工作台', () => {
  it('从明确表达学习，支持编辑删除、关闭及重启持久化', () => {
    const { cfg } = setup()
    learnUserMemory(cfg.storeDir, '我叫小林。以后请使用中文回答。请记住我使用 Windows。')
    expect(readUserMemory(cfg.storeDir).entries).toHaveLength(3)
    learnUserMemory(cfg.storeDir, '请记住我的密码是 test-secret')
    expect(readUserMemory(cfg.storeDir).entries).toHaveLength(3)
    const id = readUserMemory(cfg.storeDir).entries[0].id
    updateUserMemory(cfg.storeDir, { entry: { id, text: '我叫小周' } })
    expect(userMemoryContext(cfg.storeDir)).toContain('小周')
    updateUserMemory(cfg.storeDir, { enabled: false })
    expect(userMemoryContext(cfg.storeDir)).toBe('')
    learnUserMemory(cfg.storeDir, '我喜欢简短回答')
    expect(readUserMemory(cfg.storeDir).entries).toHaveLength(3)
    updateUserMemory(cfg.storeDir, { removeId: id })
    expect(readUserMemory(cfg.storeDir).entries).toHaveLength(2)
    updateUserMemory(cfg.storeDir, { clear: true })
    expect(readUserMemory(cfg.storeDir).entries).toHaveLength(0)
  })
  it('直接生成含中文的 PDF 和 Word，登记可下载的真实产物', async () => {
    const { tools, session, store } = setup()
    for (const format of ['pdf', 'docx'] as const) {
      const result = await tools.document(session.id, {
        path: '报告.' + format,
        format,
        title: '文档生成验收',
        content: '# 实验结果\n基线准确率为 90%，改进准确率为 92%。\n中文与 English 2026。',
      })
      const artifact = result.artifact
      expect(artifact.bytes).toBeGreaterThan(2000)
      expect(store.readArtifact(artifact.id)?.relativePath).toContain('报告')
      const bytes = readFileSync(result.absolutePath)
      expect(bytes.subarray(0, format === 'pdf' ? 5 : 2).toString()).toBe(format === 'pdf' ? '%PDF-' : 'PK')
    }
  })
  it('命令创建真实待确认记录，批准后恢复原调用且只执行一次', async () => {
    const { sessions, session, store, cfg } = setup()
    const controller = new AbortController()
    const call = {
      id: 'command-1',
      name: 'command',
      arguments: JSON.stringify({
        executable: process.execPath,
        args: ['-e', "require('node:fs').appendFileSync('done.txt','x')"],
      }),
    }
    const running = sessions.executeTool(session.id, call, controller.signal)
    const approval = await waitFor(() =>
      store.readApprovals({ sessionId: session.id }).find((a) => a.status === 'pending'),
    )
    expect(approval.tool?.name).toBe('command')
    expect(approval.summary).toContain(process.execPath)
    const decided = decideApproval(approval, { decision: 'approve' })
    store.upsertApproval(decided)
    sessions.resumeToolApproval(decided)
    expect((await running).ok).toBe(true)
    expect(readFileSync(path.join(cfg.agentWorkspaceRoot, session.id, 'done.txt'), 'utf8')).toBe('x')
    expect(store.readApproval(approval.id)?.executedAt).toBeTruthy()
    expect(store.readArtifacts({ sessionId: session.id }).some((a) => a.relativePath === 'done.txt')).toBe(true)
    sessions.resumeToolApproval(store.readApproval(approval.id)!)
    await sessions.drain(session.id)
    expect(readFileSync(path.join(cfg.agentWorkspaceRoot, session.id, 'done.txt'), 'utf8')).toBe('x')
  })
  it('拒绝与停止等待审批都不会执行命令', async () => {
    for (const action of ['reject', 'stop']) {
      const { sessions, session, store, cfg } = setup()
      const controller = new AbortController()
      const running = sessions.executeTool(
        session.id,
        {
          id: action,
          name: 'command',
          arguments: JSON.stringify({
            executable: process.execPath,
            args: ['-e', "require('node:fs').writeFileSync('blocked.txt','x')"],
          }),
        },
        controller.signal,
      )
      const approval = await waitFor(() =>
        store.readApprovals({ sessionId: session.id }).find((a) => a.status === 'pending'),
      )
      if (action === 'reject') {
        const decided = decideApproval(approval, { decision: 'reject' })
        store.upsertApproval(decided)
        sessions.resumeToolApproval(decided)
      } else controller.abort()
      expect(store.readApproval(approval.id)?.status).toBe(action === 'reject' ? 'rejected' : 'superseded')
      expect((await running).ok).toBe(false)
      expect(existsSync(path.join(cfg.agentWorkspaceRoot, session.id, 'blocked.txt'))).toBe(false)
    }
  })
  it('计划模式拒绝写入和执行工具，目标模式恢复工具能力', async () => {
    const { sessions, session } = setup()
    sessions.setExecutionMode(session.id, 'plan')
    const call = { id: 'write', name: 'write', arguments: JSON.stringify({ path: 'plan.txt', content: '计划' }) }
    expect((await sessions.executeTool(session.id, call)).content).toContain('计划模式')
    sessions.setExecutionMode(session.id, 'goal')
    expect((await sessions.executeTool(session.id, call)).ok).toBe(true)
  })
})
