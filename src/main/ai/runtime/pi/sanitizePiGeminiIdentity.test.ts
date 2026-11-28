import { describe, expect, it } from 'vitest'

import { sanitizePiGeminiIdentity } from './sanitizePiGeminiIdentity'

const STOCK_PI_HANDBOOK = `You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.

<tools>
- read: Read file contents
- bash: Execute bash commands (ls, grep, find, etc.)
</tools>

<rules>
- Use bash for file operations like ls, rg, find
- You can inspect PI_* environment variables for current model and session details.
- Be concise in your responses
</rules>

<docs>
Pi documentation (read only when the user asks about the harness itself, its SDK, extensions, themes, skills, or TUI):
- Main documentation: /Applications/Cherry Studio.app/Contents/Resources/app.asar/node_modules/@earendil-works/pi-coding-agent/README.md
- When reading pi docs or examples, resolve docs/... under Additional docs
</docs>

<addendum>
Workspace Instructions (\`system.md\`, \`CLAUDE.md\`, and scoped \`AGENTS.md\` files, when present)
feat/pi-runtime-merge stays. Calculate area = pi * r * r.
</addendum>
`

describe('sanitizePiGeminiIdentity', () => {
  it('strips Pi harness identity that Gemini reports as quota exhaustion', () => {
    const out = sanitizePiGeminiIdentity(STOCK_PI_HANDBOOK)
    expect(out.toLowerCase()).not.toContain('inside pi')
    expect(out).not.toMatch(/PI_\*/)
    expect(out.toLowerCase()).not.toContain('pi-coding-agent')
    expect(out.toLowerCase()).not.toContain('pi documentation')
    expect(out).not.toMatch(/<docs>/)
    expect(out).toContain('You are a coding assistant.')
    expect(out).toContain('Help users inspect files')
    expect(out).toContain('runtime environment variables')
  })

  it('does not rewrite workspace paths, math, or CLAUDE.md', () => {
    const out = sanitizePiGeminiIdentity(STOCK_PI_HANDBOOK)
    expect(out).toContain('feat/pi-runtime-merge')
    expect(out).toContain('area = pi * r * r')
    expect(out).toContain('CLAUDE.md')
  })

  it('is a no-op when the prompt already has no Pi product identity', () => {
    const clean = 'You are a coding assistant. Help users inspect files.\n\nfeat/pi-runtime-merge'
    expect(sanitizePiGeminiIdentity(clean)).toBe(clean)
  })
})
