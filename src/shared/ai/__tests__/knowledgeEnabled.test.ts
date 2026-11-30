import { describe, expect, it } from 'vitest'

import { AGENT_RUNTIME_CAPABILITIES } from '../agentRuntimeCapabilities'
import { KNOWLEDGE_ENABLED } from '../knowledgeEnabled'

describe('KNOWLEDGE_ENABLED', () => {
  it('is hard-off in lite', () => {
    expect(KNOWLEDGE_ENABLED).toBe(false)
  })

  it('turns off knowledge capability on every runtime', () => {
    for (const caps of Object.values(AGENT_RUNTIME_CAPABILITIES)) {
      expect(caps.knowledgeBases).toBe(false)
    }
  })
})
