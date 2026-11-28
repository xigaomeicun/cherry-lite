import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { isSlashCommand } from '../../../constants'
import {
  isTelegramRichTablesEnabled,
  resetTelegramRichTablesForTests,
  setTelegramRichTablesEnabled
} from '../telegramRichTables'

describe('telegramRichTables', () => {
  beforeEach(() => {
    resetTelegramRichTablesForTests()
  })

  afterEach(() => {
    resetTelegramRichTablesForTests()
  })

  it('defaults to off and can be toggled per channel', () => {
    expect(isTelegramRichTablesEnabled('ch-a')).toBe(false)
    expect(setTelegramRichTablesEnabled('ch-a', true)).toBe(true)
    expect(isTelegramRichTablesEnabled('ch-a')).toBe(true)
    expect(isTelegramRichTablesEnabled('ch-b')).toBe(false)
    expect(setTelegramRichTablesEnabled('ch-a', false)).toBe(false)
    expect(isTelegramRichTablesEnabled('ch-a')).toBe(false)
  })

  it('detects /rich as a slash command', () => {
    expect(isSlashCommand('/rich')).toBe(true)
    expect(isSlashCommand('/rich on')).toBe(true)
    expect(isSlashCommand('/richer')).toBe(false)
  })
})
