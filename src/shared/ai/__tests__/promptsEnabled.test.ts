import { describe, expect, it } from 'vitest'

import { PROMPTS_ENABLED } from '../promptsEnabled'

describe('PROMPTS_ENABLED', () => {
  it('is hard-off in lite', () => {
    expect(PROMPTS_ENABLED).toBe(false)
  })
})
