import type { RuntimeConfig } from '../config.ts'
import type { CapabilityPlugin } from '../capabilities/types.ts'
import { readUserMemory, updateUserMemory } from '../swarm/user-memory.ts'
export function createUserMemoryPlugin(cfg: RuntimeConfig): CapabilityPlugin {
  return {
    name: 'user-memory',
    def: { service: 'user.memory', methods: ['get', 'update'], description: '用户习惯与信息记忆' },
    provider: {
      get: () => readUserMemory(cfg.storeDir),
      update: (...args: unknown[]) =>
        updateUserMemory(cfg.storeDir, args[0] as Parameters<typeof updateUserMemory>[1]),
    },
  }
}
