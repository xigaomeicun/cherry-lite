import fs from 'node:fs'
import path from 'node:path'

import { application } from '@application'

const FILE_NAME = 'telegram-rich.json'

const enabledByChannel = new Map<string, boolean>()
let loaded = false
let persistEnabled = true

function resolveStatePath(): string | null {
  try {
    const dir = application.getPath?.('feature.agents.data')
    if (!dir) return null
    return path.join(dir, FILE_NAME)
  } catch {
    return null
  }
}

function ensureLoaded(): void {
  if (loaded) return
  loaded = true
  const file = resolveStatePath()
  if (!file) return
  try {
    const raw = fs.readFileSync(file, 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
    for (const [channelId, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'boolean') enabledByChannel.set(channelId, value)
    }
  } catch {
    // missing or corrupt file → default off
  }
}

function persist(): void {
  if (!persistEnabled) return
  const file = resolveStatePath()
  if (!file) return
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const obj: Record<string, boolean> = {}
    for (const [channelId, value] of enabledByChannel) {
      if (value) obj[channelId] = true
    }
    fs.writeFileSync(file, `${JSON.stringify(obj, null, 2)}\n`, 'utf8')
  } catch {
    // best-effort; in-memory flag still applies this process
  }
}

/** Default off: tables go out as list HTML, matching copilot-telegram-bridge. */
export function isTelegramRichTablesEnabled(channelId: string): boolean {
  ensureLoaded()
  return enabledByChannel.get(channelId) === true
}

export function setTelegramRichTablesEnabled(channelId: string, enabled: boolean): boolean {
  ensureLoaded()
  if (enabled) enabledByChannel.set(channelId, true)
  else enabledByChannel.delete(channelId)
  persist()
  return enabled
}

/** Tests: memory-only, skip disk, default off. */
export function resetTelegramRichTablesForTests(): void {
  enabledByChannel.clear()
  loaded = true
  persistEnabled = false
}
