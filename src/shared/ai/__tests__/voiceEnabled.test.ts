import { describe, expect, it } from 'vitest'

import { VOICE_ENABLED } from '@shared/ai/voiceEnabled'

describe('VOICE_ENABLED', () => {
  it('is hard-off in lite', () => {
    expect(VOICE_ENABLED).toBe(false)
  })
})
