import { describe, expect, it } from 'vitest'

import { PAINTING_ENABLED } from '../paintingEnabled'

describe('PAINTING_ENABLED', () => {
  it('is hard-off in lite', () => {
    expect(PAINTING_ENABLED).toBe(false)
  })
})
