import type { ExtensionFactory } from '@earendil-works/pi-coding-agent'

import { PromptBuilder } from '@main/ai/agents/prompt'

import { sanitizePiGeminiIdentity } from './sanitizePiGeminiIdentity'

export function createPiIdentityExtension(agentDataPath: string): ExtensionFactory {
  const builder = new PromptBuilder()
  return (pi) => {
    pi.on('before_agent_start', async (event) => {
      const { text, resources } = await builder.buildMemoriesContext(agentDataPath)
      event.systemPromptOptions.sections.agent_identity = text
      event.systemPromptOptions.sectionSources ??= {}
      event.systemPromptOptions.sectionSources.agent_identity = { kind: 'memory-files', resources }

      const rendered = event.systemPrompt
      if (typeof rendered !== 'string' || rendered.length === 0) return undefined
      const sanitized = sanitizePiGeminiIdentity(rendered)
      if (sanitized !== rendered) return { systemPrompt: sanitized }
      return undefined
    })
  }
}
