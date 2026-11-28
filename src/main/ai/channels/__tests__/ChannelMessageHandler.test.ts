import { EventEmitter } from 'events'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentChannelService as channelService } from '@data/services/AgentChannelService'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { buildAgentSessionTopicId } from '@main/ai/agentSession/topic'
import { AgentSessionWorkspaceError } from '@main/ai/runtime/agentSessionWorkspace'
import { t } from '@main/i18n'
import { AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY } from '@shared/ai/agentSessionSlashCommands'
import type { CherryMessagePart } from '@shared/data/types/message'

import { resetTelegramRichTablesForTests } from '../adapters/telegram/telegramRichTables'
import type { ChannelMessageEvent } from '../ChannelAdapter'
import { channelMessageHandler } from '../ChannelMessageHandler'
import { sanitizeChannelOutput } from '../security/OutputSanitizer'
import { BUSY_AUTO_STEER_MS, busyOffers, modelPickTokens, resetModelPickTokensForTests } from '../telegramChannelExtras'

const { mockPrepareAgentSessionWorkspaceDirectory, MockAgentSessionWorkspaceError } = vi.hoisted(() => {
  class MockAgentSessionWorkspaceError extends Error {
    constructor(message: string) {
      super(message)
      this.name = 'AgentSessionWorkspaceError'
    }
  }

  return {
    mockPrepareAgentSessionWorkspaceDirectory: vi.fn(),
    MockAgentSessionWorkspaceError
  }
})

const persistedChannelSessions = vi.hoisted(() => ({
  bindings: new Map<string, string>(),
  sessions: new Map<string, Record<string, unknown>>()
}))

vi.mock('@main/ai/runtime/agentSessionWorkspace', () => ({
  AgentSessionWorkspaceError: MockAgentSessionWorkspaceError,
  isAgentSessionWorkspaceError: (error: unknown) => error instanceof MockAgentSessionWorkspaceError,
  prepareAgentSessionWorkspaceDirectory: mockPrepareAgentSessionWorkspaceDirectory
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn(), silly: vi.fn() })
  }
}))

vi.mock('../security/OutputSanitizer', () => ({
  sanitizeChannelOutput: vi.fn((text: string) => ({ text, redacted: false }))
}))

// The global mock (tests/main.setup.ts) wires the default service set, which omits
// AiStreamManager; the abort path reads it, so override locally with a captured spy.
const { mockStreamAbort, mockTrySteer } = vi.hoisted(() => ({
  mockStreamAbort: vi.fn(),
  mockTrySteer: vi.fn()
}))
vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({
    AiStreamManager: { abort: mockStreamAbort, isTopicLive: () => false, hasLiveStream: () => true },
    AgentSessionRuntimeService: { trySteer: mockTrySteer },
    FileManager: {
      createInternalEntry: vi.fn(async (_input: { name: string; ext?: string | null }) => ({
        id: `entry-${Math.random().toString(36).slice(2, 10)}`
      })),
      getUrl: vi.fn((id: string) => `file:///mock/files/${id}`)
    }
  } as never)
})

vi.mock('@data/services/AgentService', () => ({
  agentService: {
    getAgent: vi.fn().mockReturnValue({
      id: 'agent-1',
      configuration: {},
      model: 'openai::gpt-4'
    }),
    updateAgent: vi.fn()
  }
}))

vi.mock('@data/services/AgentSessionService', () => ({
  agentSessionService: (() => {
    const create = vi.fn()
    return {
      getById: vi.fn((id: string) => persistedChannelSessions.sessions.get(id)),
      create,
      createTx: vi.fn((_tx: unknown, id: string, dto: Record<string, unknown>) => {
        const template = create(dto) ?? { agentId: dto.agentId, workspace: { path: '/tmp/test-workspace' } }
        persistedChannelSessions.sessions.set(id, { ...template, id })
      }),
      notifyReadModelChange: vi.fn()
    }
  })()
}))

vi.mock('@shared/data/types/model', async (importOriginal) => {
  const actual = (await importOriginal()) as any
  return {
    ...actual,
    createUniqueModelId: vi.fn((providerId: string, modelId: string) => `${providerId}::${modelId}`)
  }
})

const { mockModelList } = vi.hoisted(() => ({ mockModelList: vi.fn() }))
vi.mock('@data/services/ModelService', () => ({
  modelService: { list: (...args: unknown[]) => mockModelList(...args) }
}))

const { mockStartAgentSessionRun } = vi.hoisted(() => ({ mockStartAgentSessionRun: vi.fn() }))
vi.mock('@main/ai/streamManager/api/startAgentSessionRun', () => ({
  startAgentSessionRun: (...args: unknown[]) => mockStartAgentSessionRun(...args)
}))

vi.mock('@data/services/AgentChannelService', () => ({
  agentChannelService: {
    getChannel: vi
      .fn()
      .mockReturnValue({ id: 'channel-1', sessionId: null, permissionMode: null, workspace: { type: 'system' } }),
    updateChannel: vi.fn().mockResolvedValue(null),
    findBySessionId: vi.fn().mockResolvedValue(null),
    getActiveSessionId: vi.fn((channelId: string, conversationId: string) =>
      persistedChannelSessions.bindings.get(`${channelId}:${conversationId}`)
    ),
    activateSessionTx: vi.fn(
      (_tx: unknown, input: { channelId: string; conversationId: string; sessionId: string }) => {
        persistedChannelSessions.bindings.set(`${input.channelId}:${input.conversationId}`, input.sessionId)
      }
    )
  }
}))

/**
 * Helper: configure mockStartAgentSessionRun to simulate streaming chunks to ALL
 * registered listeners (both the `channel-completion:` sentinel and the
 * `ChannelAdapterListener` that owns delivery), then call onDone on each so the
 * `executionDone` promise inside `collectStreamResponse` resolves and the listener
 * finalizes delivery. `text-delta` chunks carry the payload on `delta` (AI SDK
 * `UIMessageChunk`), not `text`.
 */
function simulateStream(parts: Array<{ type: string; delta?: string }>) {
  mockStartAgentSessionRun.mockImplementationOnce(
    async ({
      listeners
    }: {
      listeners: Array<{
        id: string
        onChunk: (chunk: unknown) => void
        onDone: (result: { status: string }) => void | Promise<void>
      }>
    }) => {
      for (const listener of listeners) {
        for (const part of parts) {
          listener.onChunk(part)
        }
        await listener.onDone({ status: 'success' })
      }
      return { mode: 'started' }
    }
  )
}

function createMockAdapter(overrides: Record<string, unknown> = {}) {
  const adapter = new EventEmitter() as any
  adapter.agentId = overrides.agentId ?? 'agent-1'
  adapter.channelId = overrides.channelId ?? 'channel-1'
  adapter.channelType = overrides.channelType ?? 'telegram'
  adapter.connected = true
  adapter.sendMessage = vi.fn().mockResolvedValue(undefined)
  adapter.sendTypingIndicator = vi.fn().mockResolvedValue(undefined)
  adapter.onTextUpdate = vi.fn().mockResolvedValue(undefined)
  adapter.onStreamComplete = vi.fn().mockResolvedValue(false)
  adapter.onStreamError = vi.fn().mockResolvedValue(undefined)
  adapter.discardResponse = vi.fn()
  adapter.notifyChatIds = []
  return adapter
}

/**
 * Helper: call handleIncoming and advance fake timers so the debounce fires,
 * then await the returned promise to wait for processing to complete.
 */
async function handleIncomingAndFlush(adapter: ReturnType<typeof createMockAdapter>, message: ChannelMessageEvent) {
  const promise = channelMessageHandler.handleIncoming(adapter, { ...message })
  await vi.advanceTimersByTimeAsync(1000)
  return promise
}

describe('ChannelMessageHandler', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    resetModelPickTokensForTests()
    resetTelegramRichTablesForTests()
    // Restore default agent mock after clearAllMocks
    vi.mocked(agentService.getAgent).mockReturnValue({
      id: 'agent-1',
      configuration: {},
      model: 'openai::gpt-4'
    } as any)
    mockPrepareAgentSessionWorkspaceDirectory.mockReset()
    mockPrepareAgentSessionWorkspaceDirectory.mockResolvedValue(undefined)
    persistedChannelSessions.bindings.clear()
    persistedChannelSessions.sessions.clear()
    vi.mocked(agentSessionService.getById).mockImplementation(
      (id) => persistedChannelSessions.sessions.get(id) as never
    )
    // Clear session tracker to ensure clean state
    channelMessageHandler.clearSessionTracker('agent-1')
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('collectStreamResponse accumulates text across turns and sends via adapter', async () => {
    const adapter = createMockAdapter()
    const session = {
      id: 'session-1',
      agentId: 'agent-1',
      agentType: 'claude-code',
      model: 'openai::gpt-4',
      workspace: { path: '/tmp/test-workspace' },
      configuration: {}
    }

    vi.mocked(agentSessionService.create).mockReturnValueOnce(session as any)
    simulateStream([
      { type: 'text-delta', delta: 'Hello ' },
      { type: 'text-delta', delta: 'world!' },
      { type: 'text-end' },
      { type: 'text-delta', delta: '\n\nDone.' },
      { type: 'text-end' }
    ])

    await handleIncomingAndFlush(adapter, {
      chatId: 'chat-1',
      userId: 'user-1',
      userName: 'User',
      text: 'Hi'
    })

    // Delivery is owned by ChannelAdapterListener (the handler no longer post-sends);
    // it accumulates all text-delta chunks via `.delta`, trims, and sends once.
    expect(adapter.sendMessage).toHaveBeenCalledTimes(1)
    expect(adapter.sendMessage).toHaveBeenCalledWith('chat-1', 'Hello world!\n\nDone.', undefined)
  })

  it('delivers a sanitized terminal reply when admission throws an unexpected error', async () => {
    const adapter = createMockAdapter({ channelType: 'wecom' })
    vi.mocked(agentSessionService.create).mockReturnValueOnce({
      id: 'session-admission',
      agentId: 'agent-1',
      workspace: { path: '/tmp/test-workspace' }
    } as any)
    mockStartAgentSessionRun.mockRejectedValueOnce(new Error('provider secret=private'))
    await handleIncomingAndFlush(adapter, {
      chatId: 'chat-1',
      userId: 'user-1',
      userName: 'User',
      text: 'hello',
      messageId: 'inbound-1'
    })
    expect(adapter.sendMessage.mock.calls).toEqual([
      ['chat-1', t('common.channel_message_processing_error'), { replyToMessageId: 'inbound-1' }]
    ])
  })

  it('leaves admitted stream errors to the listener without sending a second terminal reply', async () => {
    const adapter = createMockAdapter()
    vi.mocked(agentSessionService.create).mockReturnValueOnce({
      id: 'session-stream-error',
      agentId: 'agent-1',
      workspace: { path: '/tmp/test-workspace' }
    } as any)
    mockStartAgentSessionRun.mockImplementationOnce(async ({ listeners }: any) => {
      setTimeout(() => {
        for (const listener of listeners) void listener.onError({ error: { message: 'runtime failed' } })
      }, 1)
      return { mode: 'started' }
    })
    const pending = channelMessageHandler.handleIncoming(adapter, {
      chatId: 'chat-1',
      userId: 'user-1',
      userName: 'User',
      text: 'hello'
    })
    await vi.advanceTimersByTimeAsync(1001)
    await pending
    expect(adapter.sendMessage.mock.calls).toEqual([
      ['chat-1', t('common.channel_error', { error: 'runtime failed' }), undefined]
    ])
  })

  it('keeps waiting across a steer roll (isTopicDone=false) and settles on the final done', async () => {
    const adapter = createMockAdapter()
    vi.mocked(agentSessionService.create).mockReturnValueOnce({
      id: 'session-steer-roll',
      agentId: 'agent-1',
      workspace: { path: '/tmp/test-workspace' }
    } as any)
    let settled = false
    mockStartAgentSessionRun.mockImplementationOnce(async ({ listeners }: any) => {
      setTimeout(async () => {
        for (const l of listeners) {
          l.onChunk({ type: 'text-delta', delta: 'A1' })
          await l.onDone({ status: 'success', isTopicDone: false })
        }
      }, 1)
      setTimeout(async () => {
        for (const l of listeners) {
          l.onChunk({ type: 'text-delta', delta: 'A2' })
          await l.onDone({ status: 'success', isTopicDone: true })
        }
      }, 50)
      return { mode: 'started' }
    })
    const pending = channelMessageHandler
      .handleIncoming(adapter, { chatId: 'chat-1', userId: 'user-1', userName: 'User', text: 'hello' })
      .then(() => {
        settled = true
      })
    await vi.advanceTimersByTimeAsync(1010)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(100)
    await pending
    expect(settled).toBe(true)
    expect(adapter.sendMessage.mock.calls.map((c: unknown[]) => c[1])).toEqual(['A1', 'A2'])
  })

  it('settles via onError when the A2 continuation fails after a steer roll', async () => {
    const adapter = createMockAdapter()
    vi.mocked(agentSessionService.create).mockReturnValueOnce({
      id: 'session-steer-err',
      agentId: 'agent-1',
      workspace: { path: '/tmp/test-workspace' }
    } as any)
    mockStartAgentSessionRun.mockImplementationOnce(async ({ listeners }: any) => {
      setTimeout(async () => {
        for (const l of listeners) await l.onDone({ status: 'success', isTopicDone: false })
        for (const l of listeners) void l.onError({ error: { message: 'continuation failed' }, isTopicDone: true })
      }, 1)
      return { mode: 'started' }
    })
    const pending = channelMessageHandler.handleIncoming(adapter, {
      chatId: 'chat-1',
      userId: 'user-1',
      userName: 'User',
      text: 'hello'
    })
    await vi.advanceTimersByTimeAsync(1010)
    await pending
    expect(adapter.sendMessage.mock.calls.at(-1)?.[1]).toBe(t('common.channel_error', { error: 'continuation failed' }))
  })

  it('settles a busy channel message and leaves the chat queue usable', async () => {
    const adapter = createMockAdapter()
    const session = {
      id: 'session-1',
      agentId: 'agent-1',
      agentType: 'claude-code',
      model: 'openai::gpt-4',
      workspace: { path: '/tmp/test-workspace' },
      configuration: {}
    }
    vi.mocked(agentSessionService.create).mockReturnValue(session as any)
    mockStartAgentSessionRun.mockResolvedValueOnce({ mode: 'not-started', reason: 'busy' })

    await handleIncomingAndFlush(adapter, {
      chatId: 'chat-1',
      userId: 'user-1',
      userName: 'User',
      text: 'first'
    })

    expect(adapter.sendMessage).toHaveBeenCalledWith('chat-1', 'The Agent Session is busy. Please try again shortly.', {
      replyToMessageId: undefined
    })
    const typingCallsAfterBusy = adapter.sendTypingIndicator.mock.calls.length
    await vi.advanceTimersByTimeAsync(8_000)
    expect(adapter.sendTypingIndicator).toHaveBeenCalledTimes(typingCallsAfterBusy)

    simulateStream([{ type: 'text-delta', delta: 'second completed' }])
    await handleIncomingAndFlush(adapter, {
      chatId: 'chat-1',
      userId: 'user-1',
      userName: 'User',
      text: 'second'
    })
    expect(adapter.sendMessage).toHaveBeenCalledWith('chat-1', 'second completed', undefined)
  })

  describe('Telegram busy confirmation card', () => {
    const SID = 'session-tg-busy'
    let abortController: AbortController
    let startedTexts: string[]

    function setupBusy() {
      const adapter = createMockAdapter({ channelType: 'telegram' })
      adapter.dismissToolProgress = vi.fn().mockResolvedValue(undefined)
      const session = {
        id: SID,
        agentId: 'agent-1',
        agentType: 'claude-code',
        model: 'openai::gpt-4',
        workspace: { path: '/tmp/test-workspace' },
        configuration: {}
      }
      vi.mocked(agentSessionService.create).mockReturnValue(session as any)
      abortController = new AbortController()
      ;(channelMessageHandler as any).activeAbortControllers.set(SID, abortController)
      persistedChannelSessions.bindings.set('channel-1:chat-1', SID)
      persistedChannelSessions.sessions.set(SID, session as any)
      startedTexts = []
      mockStartAgentSessionRun.mockImplementation(async (args: any) => {
        startedTexts.push(JSON.stringify(args.message ?? args.userMessage ?? args))
        for (const l of args.listeners ?? []) await l.onDone?.({ status: 'success' })
        return { mode: 'started' }
      })
      return adapter
    }

    function cardCall(adapter: any, n = 1) {
      return vi.mocked(adapter.sendMessage).mock.calls.filter((c: any[]) => c[2]?.replyMarkup)[n - 1]
    }

    function offerIdFrom(adapter: any, n = 1): string {
      const markup = cardCall(adapter, n)![2].replyMarkup
      return markup.inline_keyboard[0][0].callback_data.split(':')[2]
    }

    function cb(data: string) {
      return {
        chatId: 'chat-1',
        userId: 'user-1',
        userName: 'User',
        data,
        answerCallbackQuery: vi.fn().mockResolvedValue(undefined),
        editReplyMarkup: vi.fn().mockResolvedValue(undefined),
        editMessageText: vi.fn().mockResolvedValue(undefined)
      }
    }

    afterEach(() => {
      ;(channelMessageHandler as any).activeAbortControllers.delete(SID)
      ;(channelMessageHandler as any).chatQueues.clear()
      channelMessageHandler.disposeBusyOffers()
      mockStartAgentSessionRun.mockReset()
      mockTrySteer.mockReset()
    })

    it('sends a plain-text card with steer/send/cancel buttons and does not auto-steer', async () => {
      const adapter = setupBusy()
      const p = channelMessageHandler.handleIncoming(adapter, {
        chatId: 'chat-1',
        userId: 'user-1',
        userName: 'User',
        text: 'hello *new*'
      })
      const call = cardCall(adapter)!
      expect(call[1]).toBe(
        [
          '📋 New message pending (queue #1)',
          '',
          'hello *new*',
          '',
          '🧭 Steer — keep the current task running and inject this message to guide it (default, auto in 10s)',
          '⚡ Send — abort the current task and run this now',
          '❎ Cancel — drop this new message (the running task is unaffected)'
        ].join('\n')
      )
      expect(call[2].parseMode).toBe('plain')
      const buttons = call[2].replyMarkup.inline_keyboard[0]
      expect(buttons.map((b: any) => b.callback_data.split(':')[1])).toEqual(['steer', 'send', 'cancel'])
      expect(buttons.every((b: any) => b.callback_data.length <= 64)).toBe(true)
      expect(mockTrySteer).not.toHaveBeenCalled()
      expect(abortController.signal.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(1000)
      await p
    })

    it('numbers multiple pending cards by queue position', async () => {
      const adapter = setupBusy()
      const p1 = channelMessageHandler.handleIncoming(adapter, {
        chatId: 'chat-1',
        userId: 'user-1',
        userName: 'User',
        text: 'a'
      })
      const p2 = channelMessageHandler.handleIncoming(adapter, {
        chatId: 'chat-1',
        userId: 'user-1',
        userName: 'User',
        text: 'b'
      })
      expect(cardCall(adapter, 1)![1]).toContain('queue #1')
      expect(cardCall(adapter, 2)![1]).toContain('queue #2')
      await vi.advanceTimersByTimeAsync(1000)
      await Promise.all([p1, p2])
    })

    it('steer: injects into the running turn, edits the card and drops the queued copy', async () => {
      const adapter = setupBusy()
      mockTrySteer.mockReturnValueOnce(true)
      const p = channelMessageHandler.handleIncoming(adapter, {
        chatId: 'chat-1',
        userId: 'user-1',
        userName: 'User',
        text: 'steer me'
      })
      const ev = cb(`busy:steer:${offerIdFrom(adapter)}`)
      await channelMessageHandler.handleCallbackQuery(adapter, ev as any)
      expect(mockTrySteer).toHaveBeenCalledWith(SID, 'steer me')
      expect(ev.editMessageText).toHaveBeenCalledWith(expect.stringContaining('🧭 Steered into the current task'))
      await vi.advanceTimersByTimeAsync(1000)
      await p
      expect(mockStartAgentSessionRun).not.toHaveBeenCalled()
      expect(abortController.signal.aborted).toBe(false)
    })

    it('steer: falls back to queue when the runtime cannot steer', async () => {
      const adapter = setupBusy()
      mockTrySteer.mockReturnValueOnce(false)
      const p = channelMessageHandler.handleIncoming(adapter, {
        chatId: 'chat-1',
        userId: 'user-1',
        userName: 'User',
        text: 'q me'
      })
      const ev = cb(`busy:steer:${offerIdFrom(adapter)}`)
      await channelMessageHandler.handleCallbackQuery(adapter, ev as any)
      expect(ev.editMessageText).toHaveBeenCalledWith(
        expect.stringContaining('This runtime cannot steer; message queued')
      )
      await vi.advanceTimersByTimeAsync(1000)
      await p
      expect(mockStartAgentSessionRun).toHaveBeenCalledTimes(1)
    })

    it('send: aborts the current turn and runs the new message', async () => {
      const adapter = setupBusy()
      const p = channelMessageHandler.handleIncoming(adapter, {
        chatId: 'chat-1',
        userId: 'user-1',
        userName: 'User',
        text: 'now'
      })
      const ev = cb(`busy:send:${offerIdFrom(adapter)}`)
      await channelMessageHandler.handleCallbackQuery(adapter, ev as any)
      expect(mockStreamAbort).toHaveBeenCalledWith(expect.stringContaining(SID), 'channel-session-aborted')
      expect(ev.editMessageText).toHaveBeenCalledWith(expect.stringContaining('Current task aborted'))
      await vi.advanceTimersByTimeAsync(1000)
      await p
      expect(mockStartAgentSessionRun).toHaveBeenCalledTimes(1)
    })

    it('cancel: drops the new message without touching the running turn', async () => {
      const adapter = setupBusy()
      const p = channelMessageHandler.handleIncoming(adapter, {
        chatId: 'chat-1',
        userId: 'user-1',
        userName: 'User',
        text: 'nope'
      })
      const ev = cb(`busy:cancel:${offerIdFrom(adapter)}`)
      await channelMessageHandler.handleCallbackQuery(adapter, ev as any)
      expect(ev.editMessageText).toHaveBeenCalledWith(expect.stringContaining('New message cancelled'))
      await vi.advanceTimersByTimeAsync(1000)
      await p
      expect(mockStartAgentSessionRun).not.toHaveBeenCalled()
      expect(abortController.signal.aborted).toBe(false)
    })

    it('runs normally if the turn finishes first, and a later tap is treated as stale', async () => {
      const adapter = setupBusy()
      const p = channelMessageHandler.handleIncoming(adapter, {
        chatId: 'chat-1',
        userId: 'user-1',
        userName: 'User',
        text: 'later'
      })
      const offerId = offerIdFrom(adapter)
      await vi.advanceTimersByTimeAsync(1000)
      await p
      expect(mockStartAgentSessionRun).toHaveBeenCalledTimes(1)
      const ev = cb(`busy:send:${offerId}`)
      await channelMessageHandler.handleCallbackQuery(adapter, ev as any)
      expect(ev.answerCallbackQuery).toHaveBeenCalledWith({ text: '⚪ This action has expired or was already handled' })
      expect(ev.editReplyMarkup).toHaveBeenCalledWith({ inline_keyboard: [] })
      expect(mockTrySteer).not.toHaveBeenCalled()
    })

    describe('auto-steer timeout', () => {
      function holdTurn() {
        // Keep the running turn alive so the queued message waits past the timeout.
        let release!: () => void
        const gate = new Promise<void>((r) => (release = r))
        ;(channelMessageHandler as any).chatQueues.set('agent-1:channel-1:chat-1', gate)
        return release
      }

      it('auto-steers after BUSY_AUTO_STEER_MS and edits the card', async () => {
        const adapter = setupBusy()
        const release = holdTurn()
        adapter.editMessageText = vi.fn().mockResolvedValue(undefined)
        adapter.sendMessage = vi.fn(async (_c: string, _t: string, o: any) => o?.onSent?.(777))
        mockTrySteer.mockReturnValueOnce(true)
        const p = channelMessageHandler.handleIncoming(adapter, {
          chatId: 'chat-1',
          userId: 'user-1',
          userName: 'User',
          text: 'auto me'
        })
        const offerId = offerIdFrom(adapter)
        expect(busyOffers.has(offerId)).toBe(true)
        await vi.advanceTimersByTimeAsync(BUSY_AUTO_STEER_MS - 1)
        expect(mockTrySteer).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(1)
        expect(mockTrySteer).toHaveBeenCalledWith(SID, 'auto me')
        expect(adapter.editMessageText).toHaveBeenCalledWith(
          'chat-1',
          777,
          expect.stringContaining('🧭 Auto-steered into the current task')
        )
        expect(busyOffers.has(offerId)).toBe(false)
        release()
        await vi.advanceTimersByTimeAsync(10)
        await p
        expect(mockStartAgentSessionRun).not.toHaveBeenCalled()
        const ev = cb(`busy:send:${offerId}`)
        await channelMessageHandler.handleCallbackQuery(adapter, ev as any)
        expect(ev.answerCallbackQuery).toHaveBeenCalledWith({
          text: '⚪ This action has expired or was already handled'
        })
        expect(abortController.signal.aborted).toBe(false)
      })

      it('auto-steer falls back to queue when the runtime cannot steer', async () => {
        const adapter = setupBusy()
        const release = holdTurn()
        adapter.editMessageText = vi.fn().mockResolvedValue(undefined)
        adapter.sendMessage = vi.fn(async (_c: string, _t: string, o: any) => o?.onSent?.(9))
        mockTrySteer.mockReturnValueOnce(false)
        const p = channelMessageHandler.handleIncoming(adapter, {
          chatId: 'chat-1',
          userId: 'user-1',
          userName: 'User',
          text: 'queue me'
        })
        await vi.advanceTimersByTimeAsync(BUSY_AUTO_STEER_MS)
        expect(adapter.editMessageText).toHaveBeenCalledWith(
          'chat-1',
          9,
          expect.stringContaining('This runtime cannot steer; message queued')
        )
        release()
        await vi.advanceTimersByTimeAsync(10)
        await p
        expect(mockStartAgentSessionRun).toHaveBeenCalledTimes(1)
      })

      it('a tap cancels the timer (no auto-steer afterwards)', async () => {
        const adapter = setupBusy()
        const release = holdTurn()
        adapter.editMessageText = vi.fn().mockResolvedValue(undefined)
        const p = channelMessageHandler.handleIncoming(adapter, {
          chatId: 'chat-1',
          userId: 'user-1',
          userName: 'User',
          text: 'tap'
        })
        const ev = cb(`busy:cancel:${offerIdFrom(adapter)}`)
        await channelMessageHandler.handleCallbackQuery(adapter, ev as any)
        await vi.advanceTimersByTimeAsync(BUSY_AUTO_STEER_MS * 2)
        expect(mockTrySteer).not.toHaveBeenCalled()
        expect(adapter.editMessageText).not.toHaveBeenCalled()
        release()
        await vi.advanceTimersByTimeAsync(10)
        await p
      })

      it('turn finishing first cancels the timer', async () => {
        const adapter = setupBusy()
        adapter.editMessageText = vi.fn().mockResolvedValue(undefined)
        const p = channelMessageHandler.handleIncoming(adapter, {
          chatId: 'chat-1',
          userId: 'user-1',
          userName: 'User',
          text: 'runs'
        })
        await vi.advanceTimersByTimeAsync(1000)
        await p
        expect(busyOffers.size).toBe(0)
        await vi.advanceTimersByTimeAsync(BUSY_AUTO_STEER_MS * 2)
        expect(mockTrySteer).not.toHaveBeenCalled()
        expect(adapter.editMessageText).not.toHaveBeenCalled()
      })

      it('shutdown clears pending timers', async () => {
        const adapter = setupBusy()
        const release = holdTurn()
        const p = channelMessageHandler.handleIncoming(adapter, {
          chatId: 'chat-1',
          userId: 'user-1',
          userName: 'User',
          text: 'bye'
        })
        expect(busyOffers.size).toBe(1)
        channelMessageHandler.disposeBusyOffers()
        expect(busyOffers.size).toBe(0)
        await vi.advanceTimersByTimeAsync(BUSY_AUTO_STEER_MS * 2)
        expect(mockTrySteer).not.toHaveBeenCalled()
        release()
        await vi.advanceTimersByTimeAsync(10)
        await p
      })
    })
  })

  // channels-core-3: the streaming delivery path (real ChannelAdapterListener) must route
  // output through the OutputSanitizer before sending — otherwise secrets in the model reply
  // leak to the IM platform. simulateStream drives the real listener, so a redacting sanitizer
  // must be reflected in what the adapter sends.
  it('routes channel output through the OutputSanitizer before delivery (REGRESSION channels-core-3)', async () => {
    const adapter = createMockAdapter()
    const session = {
      id: 'session-1',
      agentId: 'agent-1',
      agentType: 'claude-code',
      model: 'openai::gpt-4',
      workspace: { path: '/tmp/test-workspace' },
      configuration: {}
    }
    vi.mocked(agentSessionService.create).mockReturnValueOnce(session as any)

    vi.mocked(sanitizeChannelOutput).mockImplementation((text: string) => ({
      text: text.replace('sk-SECRET', '<redacted>'),
      redacted: text.includes('sk-SECRET')
    }))
    simulateStream([{ type: 'text-delta', delta: 'the key is sk-SECRET' }])

    await handleIncomingAndFlush(adapter, {
      chatId: 'chat-1',
      userId: 'user-1',
      userName: 'User',
      text: 'Hi'
    })

    expect(sanitizeChannelOutput).toHaveBeenCalled()
    // The redacted text — not the raw secret — is what reaches the adapter.
    expect(adapter.sendMessage).toHaveBeenCalledWith('chat-1', 'the key is <redacted>', undefined)

    // Restore the identity default so later tests are unaffected.
    vi.mocked(sanitizeChannelOutput).mockImplementation((text: string) => ({ text, redacted: false }))
  })

  // stream-context-5: a workspace error is thrown before streaming starts, so onStreamError
  // (a no-op without a live controller on most adapters) can't surface it. The handler must
  // fall back to a plain sendMessage so the inbound message isn't silently dropped.
  it('surfaces a pre-stream workspace error as a plain message (REGRESSION stream-context-5)', async () => {
    const adapter = createMockAdapter()
    const session = {
      id: 'session-1',
      agentId: 'agent-1',
      agentType: 'claude-code',
      model: 'openai::gpt-4',
      workspace: { path: '/tmp/test-workspace' },
      configuration: {}
    }
    vi.mocked(agentSessionService.create).mockReturnValueOnce(session as any)
    mockStartAgentSessionRun.mockRejectedValueOnce(new AgentSessionWorkspaceError('workspace is missing'))

    await handleIncomingAndFlush(adapter, {
      chatId: 'chat-1',
      userId: 'user-1',
      userName: 'User',
      text: 'Hi'
    })

    expect(adapter.sendMessage).toHaveBeenCalledWith('chat-1', 'workspace is missing', { replyToMessageId: undefined })
    expect(adapter.onStreamError).not.toHaveBeenCalled()
  })

  it('validates the workspace before persisting channel attachments', async () => {
    const adapter = createMockAdapter()
    const session = {
      id: 'session-1',
      agentId: 'agent-1',
      agentType: 'claude-code',
      model: 'openai::gpt-4',
      workspaceId: 'workspace-1',
      workspace: {
        id: 'workspace-1',
        name: 'Workspace',
        path: '/tmp/test-workspace',
        type: 'user',
        orderKey: 'a0',
        createdAt: '2026-05-20T00:00:00.000Z',
        updatedAt: '2026-05-20T00:00:00.000Z'
      },
      configuration: {}
    }
    vi.mocked(agentSessionService.create).mockReturnValueOnce(session as any)
    mockPrepareAgentSessionWorkspaceDirectory.mockRejectedValueOnce(
      new AgentSessionWorkspaceError('workspace is missing')
    )

    await handleIncomingAndFlush(adapter, {
      chatId: 'chat-1',
      userId: 'user-1',
      userName: 'User',
      text: 'Hi',
      images: [{ media_type: 'image/png', data: 'AA==' }]
    })

    expect(mockPrepareAgentSessionWorkspaceDirectory).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: 'agent-1', workspace: session.workspace })
    )
    expect(mockStartAgentSessionRun).not.toHaveBeenCalled()
    expect(adapter.sendMessage).toHaveBeenCalledWith('chat-1', 'workspace is missing', { replyToMessageId: undefined })
  })

  it.each(['Compare these attachments', ''])('sends structured attachments with unchanged text %j', async (text) => {
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'channel-attachments-'))
    try {
      const adapter = createMockAdapter()
      vi.mocked(agentSessionService.create).mockReturnValueOnce({
        agentId: 'agent-1',
        workspace: { path: workDir }
      } as any)
      simulateStream([{ type: 'text-delta', delta: 'ok' }])

      await handleIncomingAndFlush(adapter, {
        chatId: 'chat-1',
        userId: 'user-1',
        userName: 'User',
        text,
        images: [{ media_type: 'image/png', data: Buffer.from('image bytes').toString('base64') }],
        files: ['first file', 'second file'].map((content) => ({
          filename: 'report #1 中文.txt',
          media_type: 'text/plain',
          data: Buffer.from(content).toString('base64'),
          size: Buffer.byteLength(content)
        }))
      })

      const parts: CherryMessagePart[] = mockStartAgentSessionRun.mock.calls[0][0].userParts
      expect(parts.filter((part) => part.type === 'text')).toEqual(text ? [{ type: 'text', text }] : [])
      const files = parts.filter((part) => part.type === 'file')
      expect(files).toEqual([
        {
          type: 'file',
          url: expect.stringMatching(/^file:\/\//),
          mediaType: 'image/png',
          filename: expect.stringMatching(/\.png$/),
          providerMetadata: expect.anything()
        },
        {
          type: 'file',
          url: expect.stringMatching(/^file:\/\//),
          mediaType: 'text/plain',
          filename: 'report #1 中文.txt',
          providerMetadata: expect.anything()
        },
        {
          type: 'file',
          url: expect.stringMatching(/^file:\/\//),
          mediaType: 'text/plain',
          filename: 'report #1 中文.txt',
          providerMetadata: expect.anything()
        }
      ])
      expect(new Set(files.map((file) => file.url)).size).toBe(3)
      const fm = application.get('FileManager') as unknown as { createInternalEntry: ReturnType<typeof vi.fn> }
      expect(fm.createInternalEntry).toHaveBeenCalledTimes(3)
      const writtenBytes = fm.createInternalEntry.mock.calls.map((c) =>
        Buffer.from((c[0] as { data: Buffer }).data).toString('utf8')
      )
      expect(writtenBytes).toEqual(['image bytes', 'first file', 'second file'])
    } finally {
      await rm(workDir, { recursive: true, force: true })
    }
  })

  it.each(['images', 'files'] as const)('does not dispatch a turn when saving %s fails', async (kind) => {
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'channel-attachments-'))
    try {
      const fm = application.get('FileManager') as unknown as { createInternalEntry: ReturnType<typeof vi.fn> }
      fm.createInternalEntry.mockRejectedValueOnce(new Error('disk full'))
      const adapter = createMockAdapter()
      vi.mocked(agentSessionService.create).mockReturnValueOnce({
        agentId: 'agent-1',
        workspace: { path: workDir }
      } as any)
      simulateStream([{ type: 'text-delta', delta: 'should not run' }])

      await handleIncomingAndFlush(adapter, {
        chatId: 'chat-1',
        userId: 'user-1',
        userName: 'User',
        text: 'Read the attachment',
        [kind]: [
          { filename: 'report.txt', media_type: kind === 'images' ? 'image/png' : 'text/plain', data: 'AA==', size: 1 }
        ]
      })

      expect(mockStartAgentSessionRun).not.toHaveBeenCalled()
      expect(adapter.sendMessage.mock.calls).toEqual([
        ['chat-1', t('common.channel_message_processing_error'), { replyToMessageId: undefined }]
      ])
    } finally {
      mockStartAgentSessionRun.mockReset()
      await rm(workDir, { recursive: true, force: true })
    }
  })

  it('confines an image with a hostile media type to channel-images as .png', async () => {
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'channel-images-'))
    try {
      const adapter = createMockAdapter()
      const session = {
        id: 'session-1',
        agentId: 'agent-1',
        agentType: 'claude-code',
        model: 'openai::gpt-4',
        workspace: { path: workDir },
        configuration: {}
      }
      vi.mocked(agentSessionService.create).mockReturnValueOnce(session as any)
      simulateStream([{ type: 'text-delta', delta: 'ok' }])

      await handleIncomingAndFlush(adapter, {
        chatId: 'chat-1',
        userId: 'user-1',
        userName: 'User',
        text: 'Hi',
        images: [{ media_type: 'image/a\\..\\..\\..\\evil', data: Buffer.from('img').toString('base64') }]
      })

      // media_type is attacker-supplied; only a registered extension may reach the entry ext.
      const fm = application.get('FileManager') as unknown as { createInternalEntry: ReturnType<typeof vi.fn> }
      expect(fm.createInternalEntry).toHaveBeenCalledTimes(1)
      expect((fm.createInternalEntry.mock.calls[0][0] as { ext?: string | null }).ext).toBe('png')
    } finally {
      await rm(workDir, { recursive: true, force: true })
    }
  })

  it('skips final send when adapter handles stream completion', async () => {
    const adapter = createMockAdapter()
    const session = {
      id: 'session-1',
      agentId: 'agent-1',
      agentType: 'claude-code',
      model: 'openai::gpt-4',
      workspace: { path: '/tmp/test-workspace' },
      configuration: {}
    }

    adapter.onStreamComplete.mockResolvedValueOnce(true)
    vi.mocked(agentSessionService.create).mockReturnValueOnce(session as any)
    simulateStream([{ type: 'text-delta', delta: 'Hello world!' }])

    await handleIncomingAndFlush(adapter, {
      chatId: 'chat-1',
      userId: 'user-1',
      userName: 'User',
      text: 'Hi'
    })

    expect(adapter.onStreamComplete).toHaveBeenCalledWith('chat-1', 'Hello world!', undefined, { status: 'success' })
    expect(adapter.sendMessage).not.toHaveBeenCalled()
  })

  it('delivers a long response in a single send (platform splitting is the adapter concern)', async () => {
    const adapter = createMockAdapter()
    const session = {
      id: 'session-1',
      agentId: 'agent-1',
      agentType: 'claude-code',
      model: 'openai::gpt-4',
      workspace: { path: '/tmp/test-workspace' },
      configuration: {}
    }

    vi.mocked(agentSessionService.create).mockReturnValueOnce(session as any)

    const longText = 'A'.repeat(5000)
    simulateStream([{ type: 'text-delta', delta: longText }])

    await handleIncomingAndFlush(adapter, {
      chatId: 'chat-1',
      userId: 'user-1',
      userName: 'User',
      text: 'Hi'
    })

    // The handler-level 4096-char chunking was dead code (post-hoc path never ran)
    // and has been removed; ChannelAdapterListener delivers the full text once and
    // each adapter splits per its own platform limit.
    expect(adapter.sendMessage).toHaveBeenCalledTimes(1)
    expect(adapter.sendMessage).toHaveBeenCalledWith('chat-1', longText, undefined)
  })

  it('handleCommand /new creates a new session in the channel-bound workspace', async () => {
    const adapter = createMockAdapter()
    vi.mocked(channelService.getChannel).mockReturnValueOnce({
      id: 'channel-1',
      sessionId: null,
      permissionMode: null,
      workspace: { type: 'user', workspaceId: 'workspace-bound' }
    } as any)
    vi.mocked(agentSessionService.create).mockReturnValueOnce({ id: 'new-session' } as any)

    await channelMessageHandler.handleCommand(adapter, {
      chatId: 'chat-1',
      userId: 'user-1',
      userName: 'User',
      command: 'new'
    })

    expect(agentSessionService.createTx).toHaveBeenCalledWith(expect.anything(), expect.any(String), {
      agentId: 'agent-1',
      name: 'Channel session',
      workspace: { type: 'user', workspaceId: 'workspace-bound' }
    })
    expect(channelService.activateSessionTx).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        channelId: 'channel-1',
        conversationId: 'chat-1'
      })
    )
    expect(adapter.sendMessage).toHaveBeenCalledWith('chat-1', 'New session created.', { replyToMessageId: undefined })
  })

  it('handleCommand /compact sends /compact as message content', async () => {
    const adapter = createMockAdapter()
    const session = {
      id: 'session-1',
      agentId: 'agent-1',
      agentType: 'claude-code',
      model: 'openai::gpt-4',
      workspace: { path: '/tmp/test-workspace' },
      configuration: {}
    }

    vi.mocked(agentSessionService.create).mockReturnValueOnce(session as any)
    simulateStream([{ type: 'text-delta', delta: 'Compacted.' }])

    await channelMessageHandler.handleCommand(adapter, {
      chatId: 'chat-1',
      userId: 'user-1',
      userName: 'User',
      command: 'compact'
    })

    const createdSessionId = vi.mocked(agentSessionService.createTx).mock.calls[0][1]
    expect(mockStartAgentSessionRun).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: createdSessionId,
        userParts: [{ type: 'text', text: '/compact' }],
        // Channel-triggered runs have no interactive responder — headless keeps AskUserQuestion
        // disallowed so the run can't stall on an approval prompt.
        headless: true,
        requireIdle: { expectedAgentId: 'agent-1' },
        listeners: expect.arrayContaining([
          expect.objectContaining({ id: expect.stringContaining('channel-completion:') })
        ])
      })
    )
    // ChannelAdapterListener delivers the compact output once; the handler no longer
    // also sends it (would have been a double-send once the `.delta` read was fixed).
    expect(adapter.sendMessage).toHaveBeenCalledTimes(1)
    expect(adapter.sendMessage).toHaveBeenCalledWith('chat-1', 'Compacted.', undefined)
  })

  it('handleCommand /model lists chat models two per row, hides embedding/image, and marks the current one', async () => {
    const adapter = createMockAdapter({ channelType: 'telegram' })
    mockModelList.mockReturnValueOnce([
      { id: 'p::kimi-k3', providerId: 'p', name: 'Kimi K3', capabilities: ['reasoning'] },
      { id: 'p::gemini-flash', providerId: 'p', name: 'Gemini Flash', capabilities: ['image-recognition'] },
      { id: 'p::gemini-image', providerId: 'p', name: 'Gemini Image', capabilities: ['image-generation'] },
      { id: 'p::qwen-embed', providerId: 'p', name: 'Qwen3 Embedding 0.6B', capabilities: ['embedding'] },
      { id: 'p::rerank-x', providerId: 'p', name: 'Rerank X', capabilities: ['rerank'] },
      { id: 'openai::gpt-4', providerId: 'openai', name: 'GPT-4', capabilities: ['function-call'] }
    ])

    await channelMessageHandler.handleCommand(adapter, {
      chatId: 'chat-1',
      userId: 'user-1',
      userName: 'User',
      command: 'model'
    })

    // The hint suffix is gone; only the plain title remains.
    expect(adapter.sendMessage).toHaveBeenCalledWith(
      'chat-1',
      '🧠 <b>选择底座模型</b>',
      expect.objectContaining({ parseMode: 'html' })
    )
    const markup = vi.mocked(adapter.sendMessage).mock.calls.at(-1)?.[2]?.replyMarkup as {
      inline_keyboard: Array<Array<{ text: string; callback_data: string }>>
    }
    // Embedding / rerank / image-generation models are never offered as a base model.
    const flat = markup.inline_keyboard.flat()
    // callback_data uses short tokens (Telegram 64-byte cap) that map back to full UniqueModelIds.
    expect(flat.every((b) => b.callback_data.startsWith('mdl:') && b.callback_data.length <= 64)).toBe(true)
    expect(flat.map((b) => modelPickTokens.get(b.callback_data.slice(4))?.id)).toEqual([
      'p::kimi-k3',
      'p::gemini-flash',
      'openai::gpt-4'
    ])
    // Two buttons per row (last row may hold the odd one out).
    expect(markup.inline_keyboard.map((row) => row.length)).toEqual([2, 1])
    // The agent's current model is flagged so the picker shows current state.
    expect(flat[2].text).toContain('✅')
    expect(flat[2].text).toContain('GPT-4')
  })

  it('handleCallbackQuery mdl: stores the full UniqueModelId and shows the friendly name', async () => {
    const adapter = createMockAdapter({ channelType: 'telegram' })
    const longProvider = '3e39ea56-ea80-47ef-a301-42f2d196fed9'
    const fullId = `${longProvider}::gemini-flash`
    mockModelList.mockReturnValueOnce([
      { id: fullId, providerId: longProvider, name: 'Gemini Flash', capabilities: ['image-recognition'] }
    ])

    await channelMessageHandler.handleCommand(adapter, {
      chatId: 'chat-1',
      userId: 'user-1',
      userName: 'User',
      command: 'model'
    })

    const markup = vi.mocked(adapter.sendMessage).mock.calls.at(-1)?.[2]?.replyMarkup as {
      inline_keyboard: Array<Array<{ text: string; callback_data: string }>>
    }
    const callbackData = markup.inline_keyboard.flat()[0].callback_data
    expect(callbackData.length).toBeLessThanOrEqual(64)
    expect(callbackData).not.toContain(longProvider)

    const answerCallbackQuery = vi.fn().mockResolvedValue(undefined)
    const editReplyMarkup = vi.fn().mockResolvedValue(undefined)
    await channelMessageHandler.handleCallbackQuery(adapter, {
      chatId: 'chat-1',
      userId: 'user-1',
      data: callbackData,
      answerCallbackQuery,
      editReplyMarkup
    } as any)

    expect(agentService.updateAgent).toHaveBeenCalledWith('agent-1', { model: fullId })
    expect(editReplyMarkup).toHaveBeenCalledWith({
      inline_keyboard: [[{ text: '✅ Gemini Flash', callback_data: 'noop' }]]
    })
  })

  it('serializes commands after earlier messages in the same conversation', async () => {
    const adapter = createMockAdapter()
    let releaseStream!: () => void
    let markStreamStarted!: () => void
    const streamStarted = new Promise<void>((resolve) => (markStreamStarted = resolve))

    mockStartAgentSessionRun.mockImplementationOnce(
      async ({ listeners }: { listeners: Array<{ onDone: (result: { status: string }) => void | Promise<void> }> }) => {
        markStreamStarted()
        await new Promise<void>((resolve) => (releaseStream = resolve))
        for (const listener of listeners) await listener.onDone({ status: 'success' })
      }
    )

    const message = channelMessageHandler.handleIncoming(adapter, {
      chatId: 'chat-1',
      userId: 'user-1',
      userName: 'User',
      text: 'Use the current session'
    })
    const command = channelMessageHandler.handleCommand(adapter, {
      chatId: 'chat-1',
      userId: 'user-1',
      userName: 'User',
      command: 'new'
    })

    await streamStarted
    expect(agentSessionService.createTx).toHaveBeenCalledTimes(1)
    expect(adapter.sendMessage).not.toHaveBeenCalledWith('chat-1', 'New session created.', expect.anything())

    releaseStream()
    await Promise.all([message, command])

    expect(agentSessionService.createTx).toHaveBeenCalledTimes(2)
    expect(adapter.sendMessage).toHaveBeenCalledWith('chat-1', 'New session created.', {
      replyToMessageId: undefined
    })
  })

  it('handleCommand /help sends help text with agent info', async () => {
    const adapter = createMockAdapter()
    vi.mocked(agentService.getAgent).mockReturnValueOnce({
      name: 'TestAgent',
      description: 'A test agent'
    } as any)

    await channelMessageHandler.handleCommand(adapter, {
      chatId: 'chat-1',
      userId: 'user-1',
      userName: 'User',
      command: 'help'
    })

    expect(adapter.sendMessage).toHaveBeenCalledTimes(1)
    const helpText = adapter.sendMessage.mock.calls[0][1] as string
    expect(helpText).toContain('*TestAgent*')
    expect(helpText).toContain('_A test agent_')
    expect(helpText).toContain('Available commands:')
    expect(helpText).toContain('/new')
    expect(helpText).toContain('/compact')
    expect(helpText).toContain('/stop')
    expect(helpText).toContain('/model')
    expect(helpText).toContain('/rich')
    expect(helpText).not.toContain('/help')
  })

  it('handleCommand /help merges the bound session slash commands (control wins on collision)', async () => {
    const adapter = createMockAdapter()
    vi.mocked(agentService.getAgent).mockResolvedValueOnce({ name: 'TestAgent', description: '' } as any)
    persistedChannelSessions.bindings.set('channel-1:chat-merge', 'session-xyz')
    persistedChannelSessions.sessions.set('session-xyz', { id: 'session-xyz', agentId: 'agent-1' })
    MockMainCacheServiceUtils.setSharedCacheValue(AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY('session-xyz'), [
      { name: 'deploy', description: 'Deploy the app', argumentHint: '' },
      // Collides with the control command — control description must win, session dup dropped.
      { name: 'compact', description: 'session dup', argumentHint: '' }
    ])

    try {
      await channelMessageHandler.handleCommand(adapter, {
        chatId: 'chat-merge',
        userId: 'user-1',
        userName: 'User',
        command: 'help'
      })

      const helpText = adapter.sendMessage.mock.calls[0][1] as string
      expect(helpText).toContain('/deploy - Deploy the app')
      expect(helpText).toContain('/compact - 🗜️ 压缩会话记忆')
      expect(helpText).not.toContain('session dup')
    } finally {
      MockMainCacheServiceUtils.setSharedCacheValue(AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY('session-xyz'), null)
    }
  })

  it('handleCommand /help ignores a channel session that belongs to another agent', async () => {
    const adapter = createMockAdapter()
    vi.mocked(agentService.getAgent).mockResolvedValueOnce({ name: 'TestAgent', description: '' } as any)
    persistedChannelSessions.bindings.set('channel-1:chat-stale', 'stale-session')
    persistedChannelSessions.sessions.set('stale-session', { id: 'stale-session', agentId: 'other-agent' })
    MockMainCacheServiceUtils.setSharedCacheValue(AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY('stale-session'), [
      { name: 'leak', description: 'commands from the wrong agent', argumentHint: '' }
    ])

    try {
      await channelMessageHandler.handleCommand(adapter, {
        chatId: 'chat-stale',
        userId: 'user-1',
        userName: 'User',
        command: 'help'
      })

      const helpText = adapter.sendMessage.mock.calls[0][1] as string
      expect(helpText).not.toContain('/leak')
      // Control commands are still listed — only the foreign session catalog is withheld.
      expect(helpText).toContain('/new')
    } finally {
      MockMainCacheServiceUtils.setSharedCacheValue(AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY('stale-session'), null)
    }
  })

  it('handleCommand /reboot notifies user and triggers application.relaunch', async () => {
    vi.useFakeTimers()
    try {
      const adapter = createMockAdapter()
      const { application } = await import('@application')

      await channelMessageHandler.handleCommand(adapter, {
        chatId: 'oc_123',
        userId: 'user-1',
        userName: 'User',
        command: 'reboot'
      })

      expect(adapter.sendMessage).toHaveBeenCalledWith('oc_123', '🍒 正在重启樱桃服务', {
        replyToMessageId: undefined,
        parseMode: 'plain'
      })

      expect(application.relaunch).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1000)
      expect(application.relaunch).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('handleCommand /rich toggles table rich text and reports status', async () => {
    const adapter = createMockAdapter({ channelType: 'telegram' })

    await channelMessageHandler.handleCommand(adapter, {
      chatId: 'chat-1',
      userId: 'user-1',
      userName: 'User',
      command: 'rich'
    })
    expect(adapter.sendMessage.mock.calls[0][1]).toContain('已切换为')
    expect(adapter.sendMessage.mock.calls[0][1]).toContain('开')

    await channelMessageHandler.handleCommand(adapter, {
      chatId: 'chat-1',
      userId: 'user-1',
      userName: 'User',
      command: 'rich',
      args: 'status'
    })
    expect(adapter.sendMessage.mock.calls[1][1]).toContain('当前')
    expect(adapter.sendMessage.mock.calls[1][1]).toContain('开')

    await channelMessageHandler.handleCommand(adapter, {
      chatId: 'chat-1',
      userId: 'user-1',
      userName: 'User',
      command: 'rich',
      args: 'off'
    })
    expect(adapter.sendMessage.mock.calls[2][1]).toContain('已设为')
    expect(adapter.sendMessage.mock.calls[2][1]).toContain('关')
  })

  it('handleCommand /rich rejects unknown args and non-telegram channels', async () => {
    const telegram = createMockAdapter({ channelType: 'telegram' })
    await channelMessageHandler.handleCommand(telegram, {
      chatId: 'chat-1',
      userId: 'user-1',
      userName: 'User',
      command: 'rich',
      args: 'maybe'
    })
    expect(telegram.sendMessage.mock.calls[0][1]).toContain('/rich on')

    const discord = createMockAdapter({ channelType: 'discord' })
    await channelMessageHandler.handleCommand(discord, {
      chatId: 'chat-1',
      userId: 'user-1',
      userName: 'User',
      command: 'rich',
      args: 'on'
    })
    expect(discord.sendMessage).toHaveBeenCalledWith(
      'chat-1',
      '📐 /rich 仅用于 Telegram 通道。',
      expect.objectContaining({ parseMode: 'plain' })
    )
  })

  it('handleCommand /whoami sends the current chat ID', async () => {
    const adapter = createMockAdapter()

    await channelMessageHandler.handleCommand(adapter, {
      chatId: 'oc_123',
      userId: 'user-1',
      userName: 'User',
      command: 'whoami'
    })

    expect(adapter.sendMessage).toHaveBeenCalledWith(
      'oc_123',
      'Current chat ID: `oc_123`\n\nAdd this value to `allowed_chat_ids` (or `allowed_channel_ids` for Discord) in settings to receive notifications.',
      { replyToMessageId: undefined }
    )
  })

  it('resolveSession tracks sessions after /new', async () => {
    const adapter = createMockAdapter()
    const newSession = {
      id: 'new-session',
      agentId: 'agent-1',
      agentType: 'claude-code',
      model: 'openai::gpt-4',
      workspace: { path: '/tmp/test-workspace' },
      configuration: {}
    }

    vi.mocked(agentSessionService.create).mockReturnValueOnce(newSession as any)

    await channelMessageHandler.handleCommand(adapter, {
      chatId: 'chat-1',
      userId: 'user-1',
      userName: 'User',
      command: 'new'
    })

    const createdSessionId = vi.mocked(agentSessionService.createTx).mock.calls[0][1]
    simulateStream([{ type: 'text-delta', delta: 'OK' }])

    await handleIncomingAndFlush(adapter, {
      chatId: 'chat-1',
      userId: 'user-1',
      userName: 'User',
      text: 'test'
    })

    expect(agentSessionService.getById).toHaveBeenCalledWith(createdSessionId)
  })

  it('clearSessionTracker causes fresh session resolution', async () => {
    const adapter = createMockAdapter()
    const session1 = {
      id: 'session-1',
      agentId: 'agent-1',
      agentType: 'claude-code',
      model: 'openai::gpt-4',
      workspace: { path: '/tmp/test-workspace' },
      configuration: {}
    }

    // First interaction creates a session
    vi.mocked(agentSessionService.create).mockReturnValueOnce(session1 as any)
    simulateStream([{ type: 'text-delta', delta: 'R1' }])

    await handleIncomingAndFlush(adapter, {
      chatId: 'chat-1',
      userId: 'user-1',
      userName: 'User',
      text: 'msg1'
    })

    // Clear session tracker
    channelMessageHandler.clearSessionTracker('agent-1')

    // Next interaction should restore the persisted conversation binding.
    simulateStream([{ type: 'text-delta', delta: 'R2' }])

    await handleIncomingAndFlush(adapter, {
      chatId: 'chat-1',
      userId: 'user-1',
      userName: 'User',
      text: 'msg2'
    })

    expect(channelService.getActiveSessionId).toHaveBeenCalledWith('channel-1', 'chat-1')
    expect(agentSessionService.create).toHaveBeenCalledTimes(1)
  })

  it('keeps conversations isolated and restores each persisted session after tracker reset', async () => {
    const adapter = createMockAdapter({ channelType: 'feishu' })

    for (const chatId of ['dm-alice', 'dm-bob']) {
      simulateStream([{ type: 'text-delta', delta: `reply:${chatId}` }])
      await handleIncomingAndFlush(adapter, {
        chatId,
        userId: chatId,
        userName: chatId,
        text: 'hello'
      })
    }

    channelMessageHandler.clearSessionTracker('agent-1')
    simulateStream([{ type: 'text-delta', delta: 'welcome back' }])
    await handleIncomingAndFlush(adapter, {
      chatId: 'dm-alice',
      userId: 'dm-alice',
      userName: 'Alice',
      text: 'again'
    })

    const sessionIds = mockStartAgentSessionRun.mock.calls.map(([input]) => input.sessionId)
    expect(sessionIds[0]).not.toBe(sessionIds[1])
    const listenerIds = mockStartAgentSessionRun.mock.calls.map(
      ([input]) => input.listeners.find((listener: { id: string }) => listener.id.startsWith('channel:'))?.id
    )
    expect(listenerIds[0]).not.toBe(listenerIds[1])
    expect(sessionIds[2]).toBe(sessionIds[0])
    expect(agentSessionService.createTx).toHaveBeenCalledTimes(2)
  })

  it('dispatches a single message after exactly one second', async () => {
    const adapter = createMockAdapter()
    simulateStream([{ type: 'text-delta', delta: 'reply' }])

    const turn = channelMessageHandler.handleIncoming(adapter, {
      chatId: 'chat-1',
      userId: 'user-1',
      userName: 'User',
      text: 'hello'
    })

    await vi.advanceTimersByTimeAsync(999)
    expect(mockStartAgentSessionRun).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    await turn
    expect(mockStartAgentSessionRun).toHaveBeenCalledTimes(1)
  })

  it('dispatches a merged batch one second after the latest rapid message', async () => {
    const adapter = createMockAdapter()
    simulateStream([{ type: 'text-delta', delta: 'reply' }])

    const first = channelMessageHandler.handleIncoming(adapter, {
      chatId: 'chat-1',
      userId: 'user-1',
      userName: 'User',
      text: 'first',
      messageId: 'first-id'
    })
    await vi.advanceTimersByTimeAsync(500)
    const second = channelMessageHandler.handleIncoming(adapter, {
      chatId: 'chat-1',
      userId: 'user-1',
      userName: 'User',
      text: 'second',
      messageId: 'second-id'
    })

    await vi.advanceTimersByTimeAsync(999)
    expect(mockStartAgentSessionRun).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    await Promise.all([first, second])
    expect(mockStartAgentSessionRun).toHaveBeenCalledTimes(1)
    expect(mockStartAgentSessionRun.mock.calls[0][0].userParts[0].text).toBe('first\nsecond')
    expect(adapter.discardResponse.mock.calls).toEqual([['chat-1', { replyToMessageId: 'first-id' }]])
  })

  it('flushes a sustained message burst at the original sixteen-second deadline', async () => {
    const adapter = createMockAdapter()
    simulateStream([{ type: 'text-delta', delta: 'reply' }])
    const turns = [
      channelMessageHandler.handleIncoming(adapter, {
        chatId: 'chat-1',
        userId: 'user-1',
        userName: 'User',
        text: 'message-0'
      })
    ]

    for (let index = 1; index <= 17; index++) {
      await vi.advanceTimersByTimeAsync(900)
      turns.push(
        channelMessageHandler.handleIncoming(adapter, {
          chatId: 'chat-1',
          userId: 'user-1',
          userName: 'User',
          text: `message-${index}`
        })
      )
    }

    await vi.advanceTimersByTimeAsync(699)
    expect(mockStartAgentSessionRun).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    await Promise.all(turns)
    expect(mockStartAgentSessionRun).toHaveBeenCalledTimes(1)
    expect(mockStartAgentSessionRun.mock.calls[0][0].userParts[0].text).toBe(
      Array.from({ length: 18 }, (_, index) => `message-${index}`).join('\n')
    )
  })

  it('preserves first-arrival order across senders whose debounce timers expire out of order', async () => {
    const adapter = createMockAdapter()
    simulateStream([{ type: 'text-delta', delta: 'A reply' }])
    simulateStream([{ type: 'text-delta', delta: 'B reply' }])

    const firstA = channelMessageHandler.handleIncoming(adapter, {
      chatId: 'group-1',
      userId: 'alice',
      userName: 'Alice',
      text: 'A1'
    })
    await vi.advanceTimersByTimeAsync(100)
    const B = channelMessageHandler.handleIncoming(adapter, {
      chatId: 'group-1',
      userId: 'bob',
      userName: 'Bob',
      text: 'B1'
    })
    await vi.advanceTimersByTimeAsync(100)
    const secondA = channelMessageHandler.handleIncoming(adapter, {
      chatId: 'group-1',
      userId: 'alice',
      userName: 'Alice',
      text: 'A2'
    })

    await vi.advanceTimersByTimeAsync(1000)
    await Promise.all([firstA, B, secondA])

    expect(mockStartAgentSessionRun.mock.calls.map(([input]) => input.userParts[0].text)).toEqual(['A1\nA2', 'B1'])
  })

  it('caps a sender debounce so queued messages from another sender are eventually admitted', async () => {
    const adapter = createMockAdapter()
    simulateStream([{ type: 'text-delta', delta: 'A reply' }])
    simulateStream([{ type: 'text-delta', delta: 'B reply' }])

    const turns = [
      channelMessageHandler.handleIncoming(adapter, {
        chatId: 'group-1',
        userId: 'alice',
        userName: 'Alice',
        text: 'A0'
      })
    ]
    await vi.advanceTimersByTimeAsync(100)
    const B = channelMessageHandler.handleIncoming(adapter, {
      chatId: 'group-1',
      userId: 'bob',
      userName: 'Bob',
      text: 'B1'
    })

    for (let index = 1; index <= 17; index++) {
      await vi.advanceTimersByTimeAsync(index === 1 ? 800 : 900)
      turns.push(
        channelMessageHandler.handleIncoming(adapter, {
          chatId: 'group-1',
          userId: 'alice',
          userName: 'Alice',
          text: `A${index}`
        })
      )
    }

    await vi.advanceTimersByTimeAsync(700)
    await Promise.all([...turns, B])

    expect(mockStartAgentSessionRun.mock.calls.map(([input]) => input.userParts[0].text)).toEqual([
      Array.from({ length: 18 }, (_, index) => `A${index}`).join('\n'),
      'B1'
    ])
  })

  it('isolates threads in the same chat and preserves their reply context', async () => {
    const adapter = createMockAdapter({ channelType: 'feishu' })

    for (const conversationId of ['thread:one', 'thread:two']) {
      simulateStream([{ type: 'text-delta', delta: conversationId }])
      await handleIncomingAndFlush(adapter, {
        chatId: 'group-1',
        conversationId,
        userId: 'user-1',
        userName: 'User',
        messageId: `${conversationId}:message`,
        replyInThread: true,
        text: 'hello'
      })
    }

    const sessionIds = mockStartAgentSessionRun.mock.calls.map(([input]) => input.sessionId)
    expect(sessionIds[0]).not.toBe(sessionIds[1])
    expect(channelService.activateSessionTx).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ conversationId: 'thread:one' })
    )
    expect(adapter.sendMessage).toHaveBeenCalledWith('group-1', 'thread:one', {
      replyToMessageId: 'thread:one:message',
      replyInThread: true
    })
    expect(adapter.sendMessage).toHaveBeenCalledWith('group-1', 'thread:two', {
      replyToMessageId: 'thread:two:message',
      replyInThread: true
    })
  })

  // channels-core-3: discarding a pending (un-flushed) batch must settle its callers'
  // handleIncoming promises instead of leaving them hanging forever, so .catch fires.
  it('clearSessionTracker rejects pending-batch handleIncoming promises', async () => {
    const adapter = createMockAdapter()

    // Start a batch but do NOT advance timers — it stays pending in pendingBatches.
    const pending = channelMessageHandler.handleIncoming(adapter, {
      chatId: 'chat-1',
      userId: 'user-1',
      userName: 'User',
      text: 'Hi'
    })
    const rejection = expect(pending).rejects.toThrow('Agent removed; batch discarded')

    // Clearing the agent's tracker discards the pending batch.
    channelMessageHandler.clearSessionTracker('agent-1')

    await rejection
    expect(mockStartAgentSessionRun).not.toHaveBeenCalled()
  })

  // channels-core-2: a local AbortController only flips a listener's isAlive() — clearing
  // a tracked session must stop the upstream agent-session turn via the manager.
  it('clearSessionTracker aborts the upstream agent-session turn via the manager', async () => {
    const adapter = createMockAdapter()
    vi.mocked(agentSessionService.create).mockReturnValueOnce({ id: 'sess-x' } as any)

    await channelMessageHandler.handleCommand(adapter, {
      chatId: 'chat-1',
      userId: 'user-1',
      userName: 'User',
      command: 'new'
    })
    const createdSessionId = vi.mocked(agentSessionService.createTx).mock.calls[0][1]
    mockStreamAbort.mockClear()

    channelMessageHandler.clearSessionTracker('agent-1')

    expect(mockStreamAbort).toHaveBeenCalledWith(buildAgentSessionTopicId(createdSessionId), 'agent-cleared')
  })
})
