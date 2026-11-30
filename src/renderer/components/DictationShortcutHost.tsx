import type { ReactElement } from 'react'

import { useDictationMouseHold } from '@renderer/hooks/useDictationMouseHold'
import { useDictationShortcuts } from '@renderer/hooks/useDictationShortcuts'
import { VOICE_ENABLED } from '@shared/ai/voiceEnabled'

export function DictationShortcutHost(): ReactElement | null {
  if (!VOICE_ENABLED) return null
  return <DictationShortcutRuntime />
}

function DictationShortcutRuntime(): null {
  useDictationShortcuts()
  useDictationMouseHold()
  return null
}
