import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

import mime from 'mime'

import { application } from '@application'
import { agentChannelService as channelService } from '@data/services/AgentChannelService'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { loggerService } from '@logger'
import { buildAgentSessionTopicId } from '@main/ai/agentSession/topic'
import {
  isAgentSessionWorkspaceError,
  prepareAgentSessionWorkspaceDirectory
} from '@main/ai/runtime/agentSessionWorkspace'
import { ChannelAdapterListener, startAgentSessionRun, type StreamListener } from '@main/ai/streamManager'
import type { Disposable } from '@main/core/lifecycle'
import { t } from '@main/i18n'
import type { FileAttachment, ImageAttachment } from '@main/utils/downloadAsBase64'
import { AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY } from '@shared/ai/agentSessionSlashCommands'
import type { AgentChannelEntity } from '@shared/data/api/schemas/agentChannels'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { CherryMessagePart, FileUIPart } from '@shared/data/types/message'
import { MODEL_CAPABILITY, type UniqueModelId } from '@shared/data/types/model'
import { withCherryMeta } from '@shared/data/types/uiParts'

import { isTelegramRichTablesEnabled, setTelegramRichTablesEnabled } from './adapters/telegram/telegramRichTables'
import type {
  ChannelAdapter,
  ChannelCallbackQueryEvent,
  ChannelCommandEvent,
  ChannelMessageEvent,
  SendMessageOptions
} from './ChannelAdapter'
import { SLASH_COMMANDS } from './constants'
import {
  askUserPending,
  buildBusyCardKeyboard,
  buildBusyCardText,
  buildBusyResultText,
  BUSY_AUTO_STEER_MS,
  type BusyOffer,
  busyOffers,
  clearAllBusyOffers,
  escHtml,
  MODEL_PICK_LIMIT,
  modelPickTokens,
  rememberModelPick,
  takeBusyOffer
} from './telegramChannelExtras'

const logger = loggerService.withContext('ChannelMessageHandler')

class AgentSessionRunNotStartedError extends Error {
  constructor(readonly reason: 'busy' | 'session-invalid') {
    super(reason === 'busy' ? t('agent.session.run_status.busy') : t('agent.session.run_status.unavailable'))
    this.name = 'AgentSessionRunNotStartedError'
  }
}

const TYPING_INTERVAL_MS = 4000

/** Max number of entries in the session tracker before evicting oldest entries. */
const SESSION_TRACKER_MAX_SIZE = 500

/**
 * How long to wait for additional messages before flushing a batch.
 * IM users (especially on WeChat) often send multiple short messages in rapid
 * succession. Debouncing prevents each fragment from triggering a separate
 * agent round-trip and avoids concurrent stream interleaving.
 */
const MESSAGE_BATCH_DELAY_MS = 1000
// Cap a sender's debounce extension so another sender in the conversation cannot wait forever.
const MESSAGE_BATCH_MAX_DELAY_MS = 16000

type BatchResolver = {
  resolve: () => void
  reject: (err: unknown) => void
}

type PendingBatch = {
  adapter: ChannelAdapter
  messages: ChannelMessageEvent[]
  timer: ReturnType<typeof setTimeout>
  deadline: number
  resolvers: BatchResolver[]
  release: () => void
  cancelled: boolean
  admissionId: string
  admit: () => void
}

function conversationIdOf(event: Pick<ChannelMessageEvent | ChannelCommandEvent, 'chatId' | 'conversationId'>): string {
  return event.conversationId ?? event.chatId
}

function conversationKey(agentId: string, channelId: string, conversationId: string): string {
  return `${agentId}:${channelId}:${conversationId}`
}

function responseOptionsFor(
  event: Pick<ChannelMessageEvent | ChannelCommandEvent, 'messageId' | 'replyInThread'>
): SendMessageOptions {
  return {
    replyToMessageId: event.messageId,
    ...(event.replyInThread && { replyInThread: true })
  }
}

function streamResponseOptionsFor(
  event: Pick<ChannelMessageEvent | ChannelCommandEvent, 'messageId' | 'replyInThread'>
): SendMessageOptions | undefined {
  return event.messageId !== undefined || event.replyInThread ? responseOptionsFor(event) : undefined
}

export class ChannelMessageHandler {
  // TODO: in v2 use cacheService
  private readonly sessionTracker = new Map<string, string>() // `${agentId}:${channelId}:${conversationId}` -> sessionId
  private readonly pendingResolutions = new Map<string, Promise<AgentSessionEntity | null>>()
  /** Per-chat debounce buffer — accumulates rapid messages before flushing */
  private readonly pendingBatches = new Map<string, PendingBatch>()
  /** Per-sender serial queue; shared-session admission rejects cross-sender overlap visibly. */
  private readonly chatQueues = new Map<string, Promise<void>>()
  /** Active abort controllers per session — allows renderer to abort via IPC */
  private readonly activeAbortControllers = new Map<string, AbortController>()
  /** Write-quiesce holds (backup restore). Quiesced ⇔ non-empty. See `pause()`. */
  private readonly pauseHolds = new Set<symbol>()
  /** Queued work whose write admission hasn't landed yet — `drainInFlight`'s wait-set.
   *  Resolved (idempotently) once a turn is admitted, a command write completes, or processing
   *  exits early; NOT held open for the full turn (post-admission stream writes are
   *  AiStreamManager's drain). Entries self-remove on resolve. */
  private readonly pendingAdmissions = new Map<string, Promise<void>>()
  private admissionSeq = 0

  // ── Write quiesce (backup restore) ───────────────────────────────
  // Contract shared with JobManager / AiStreamManager / AgentSessionRuntimeService
  // (issues #16849/#16850). Every adapter acks at the transport layer on receipt,
  // so a buffered batch is the only copy of its messages — pause() therefore
  // FLUSHES the buffers immediately (never cancels), and messages arriving while
  // quiesced are dropped with a warning (they'd die with the relaunch anyway).

  /** True while any write-quiesce hold is live. */
  get isWriteQuiesced(): boolean {
    return this.pauseHolds.size > 0
  }

  /**
   * Stop channel intake and immediately flush the buffered debounce batches (not waiting out
   * the 1 s timer) so their agent-turn admissions land before the orchestrator pauses the AI
   * writers. No resume() — dispose your own hold. There is no release compensation: intake
   * dropped while quiesced is not replayable.
   *
   * ORCHESTRATION CONTRACT: flush only SCHEDULES each batch's admission (`processIncoming` runs on
   * the per-chat queue microtask); `pause()` returning does NOT mean the batches admitted. The
   * orchestrator MUST `await drainInFlight()` to completion BEFORE it pauses the AI writers —
   * otherwise a still-in-flight batch can reach `startAgentSessionRun` after the AI gate closes
   * and lose an already ACKed message.
   */
  pause(reason?: string): Disposable {
    const token = Symbol(reason ?? 'channel-intake-pause')
    const firstHold = this.pauseHolds.size === 0
    this.pauseHolds.add(token)
    logger.info('Channel intake paused', { reason: reason ?? null, holds: this.pauseHolds.size })
    if (firstHold) this.flushAllPendingBatches()
    return {
      dispose: () => {
        if (!this.pauseHolds.delete(token)) return
        logger.info('Channel intake pause hold released', { reason: reason ?? null, holds: this.pauseHolds.size })
      }
    }
  }

  /**
   * Await queued work admissions, bounded by timeoutMs. Never rejects. A single
   * snapshot suffices (unlike the AI writers' fixed-point drains): intake is gated and pause()
   * already flushed every buffer synchronously, so the admission set can only shrink.
   *
   * PRECONDITION: hold a live pause() hold — without one the verdict is a point-in-time
   * snapshot (warned, not thrown).
   */
  async drainInFlight(opts: { timeoutMs: number }): Promise<{ stragglerIds: string[] }> {
    if (!this.isWriteQuiesced) {
      logger.warn('drainInFlight called without an active pause hold — the verdict is a point-in-time snapshot')
    }
    const snapshot = [...this.pendingAdmissions.entries()]
    if (snapshot.length === 0) return { stragglerIds: [] }

    let timeoutHandle: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<'timeout'>((resolve) => {
      timeoutHandle = setTimeout(() => resolve('timeout'), opts.timeoutMs)
    })
    try {
      const winner = await Promise.race([
        Promise.allSettled(snapshot.map(([, admission]) => admission)).then(() => 'done' as const),
        timeout
      ])
      if (winner === 'done') return { stragglerIds: [] }
      const stragglerIds = snapshot.filter(([id]) => this.pendingAdmissions.has(id)).map(([id]) => id)
      logger.warn('drainInFlight timed out with unadmitted channel work', {
        timeoutMs: opts.timeoutMs,
        stragglerIds
      })
      return { stragglerIds }
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle)
    }
  }

  /** Advisory pre-flight enumeration for the restore orchestrator. Read-only, in-memory. */
  listActiveWork(): Array<{ id: string; summary: string }> {
    const work: Array<{ id: string; summary: string }> = []
    const bufferedAdmissionIds = new Set<string>()
    for (const [batchKey, batch] of this.pendingBatches) {
      work.push({ id: batchKey, summary: `buffered=${batch.messages.length}` })
      bufferedAdmissionIds.add(batch.admissionId)
    }
    for (const admissionId of this.pendingAdmissions.keys()) {
      if (bufferedAdmissionIds.has(admissionId)) continue
      work.push({
        id: admissionId,
        summary: admissionId.startsWith('command:')
          ? 'queued command awaiting write admission'
          : 'flushed batch awaiting turn admission'
      })
    }
    return work
  }

  /** First-hold bookkeeping: fire every buffered batch now instead of at its debounce timer. */
  private flushAllPendingBatches(): void {
    const keys = [...this.pendingBatches.keys()]
    if (keys.length === 0) return
    logger.info('Flushing buffered channel batches for write quiesce', { count: keys.length })
    for (const batchKey of keys) {
      const batch = this.pendingBatches.get(batchKey)
      if (!batch) continue
      clearTimeout(batch.timer)
      this.flushBatch(batchKey)
    }
  }

  handleIncoming(adapter: ChannelAdapter, message: ChannelMessageEvent): Promise<void> {
    // Write-quiesce intake gate. Resolve (don't reject) — a rejection would trigger the
    // adapters' misleading "an error occurred" reply for a deliberate drop.
    if (this.isWriteQuiesced) {
      logger.warn('Channel message dropped: intake is write-quiesced (backup restore in progress)', {
        agentId: adapter.agentId,
        channelId: adapter.channelId,
        chatId: message.chatId
      })
      return Promise.resolve()
    }

    // Telegram: if a turn is already streaming for this session, post a confirmation card
    // (🧭 引导 / ⚡ 发送 / ❎ 取消). The message is queued meanwhile, so if the current turn
    // finishes before the user taps, it simply runs normally (and the card's offer expires).
    if (adapter.channelType === 'telegram') {
      const sid = this.peekSessionId(adapter.agentId, adapter.channelId, conversationIdOf(message))
      if (sid && this.activeAbortControllers.has(sid)) {
        this.offerBusyCard(adapter, sid, message)
      }
    }

    const batchKey = `${conversationKey(adapter.agentId, adapter.channelId, conversationIdOf(message))}:${message.userId}`

    return new Promise<void>((resolve, reject) => {
      const existing = this.pendingBatches.get(batchKey)
      if (existing) {
        const previous = existing.messages.at(-1)!
        adapter.discardResponse(previous.chatId, responseOptionsFor(previous))
        // Append to existing batch and reset the debounce timer
        existing.messages.push(message)
        existing.resolvers.push({ resolve, reject })
        clearTimeout(existing.timer)
        existing.timer = setTimeout(
          () => this.flushBatch(batchKey),
          Math.min(MESSAGE_BATCH_DELAY_MS, Math.max(0, existing.deadline - Date.now()))
        )
        logger.debug('Message appended to pending batch', {
          batchKey,
          batchSize: existing.messages.length
        })
        return
      }

      // Start a new batch
      let release!: () => void
      const ready = new Promise<void>((resolve) => {
        release = resolve
      })
      const admissionId = `${batchKey}#${++this.admissionSeq}`
      let admit!: () => void
      const admission = new Promise<void>((resolve) => {
        admit = resolve
      })
      this.pendingAdmissions.set(admissionId, admission)
      void admission.then(() => this.pendingAdmissions.delete(admissionId))

      const batch: PendingBatch = {
        adapter,
        messages: [message],
        timer: setTimeout(() => this.flushBatch(batchKey), MESSAGE_BATCH_DELAY_MS),
        deadline: Date.now() + MESSAGE_BATCH_MAX_DELAY_MS,
        resolvers: [{ resolve, reject }],
        release,
        cancelled: false,
        admissionId,
        admit
      }
      this.pendingBatches.set(batchKey, batch)
      this.enqueueBatch(batchKey, batch, ready)
    })
  }

  private flushBatch(batchKey: string): void {
    const batch = this.pendingBatches.get(batchKey)
    if (!batch) return
    this.pendingBatches.delete(batchKey)
    batch.release()
  }

  private enqueueBatch(batchKey: string, batch: PendingBatch, ready: Promise<void>): void {
    const queueKey = conversationKey(
      batch.adapter.agentId,
      batch.adapter.channelId,
      conversationIdOf(batch.messages[0])
    )
    const prev = this.chatQueues.get(queueKey) ?? Promise.resolve()
    const current = prev
      .then(async () => {
        await ready
        if (batch.cancelled) return

        const alive = batch.messages.filter((m) => !(m as { _cherryBusyCancelled?: boolean })._cherryBusyCancelled)
        for (const m of batch.messages) {
          const offerId = (m as { _cherryBusyOfferId?: string })._cherryBusyOfferId
          if (offerId) takeBusyOffer(offerId)
        }
        if (!alive.length) {
          batch.admit()
          return
        }

        const merged = this.mergeMessages(alive)
        if (alive.length > 1) {
          logger.info('Flushing merged message batch', { batchKey, messageCount: alive.length })
        }
        if ((merged as { _cherryBusyCancelled?: boolean })._cherryBusyCancelled) {
          batch.admit()
          return
        }
        await this.processIncoming(batch.adapter, merged, batch.admit)
      })
      .then(
        () => batch.resolvers.forEach((r) => r.resolve()),
        (err) => batch.resolvers.forEach((r) => r.reject(err))
      )
      .finally(() => {
        // Clean up queue entry when no newer work has been enqueued
        if (this.chatQueues.get(queueKey) === settled) {
          this.chatQueues.delete(queueKey)
        }
      })
    // Log errors but keep the queue chain intact
    const settled = current.catch((err) => {
      const errMsg = err instanceof Error ? err.message : String(err)
      logger.error('Channel message processing failed', { batchKey, error: errMsg })

      // Best-effort: notify the user with a generic message (no internal details)
      try {
        const adapter = batch.adapter
        const message = batch.messages.at(-1)
        const chatId = message?.chatId
        if (adapter && message && chatId) {
          adapter
            .sendMessage(chatId, t('common.channel_message_processing_error'), {
              ...responseOptionsFor(message)
            })
            .catch((sendErr) => {
              logger.debug('Failed to send error notification to channel', {
                chatId,
                error: sendErr instanceof Error ? sendErr.message : String(sendErr)
              })
            })
        }
      } catch {
        // Do not let error notification break the queue
      }
    })
    this.chatQueues.set(queueKey, settled)
  }

  private mergeMessages(messages: ChannelMessageEvent[]): ChannelMessageEvent {
    if (messages.length === 1) return messages[0]

    const first = messages[0]
    const mergedText = messages
      .map((m) => m.text)
      .filter(Boolean)
      .join('\n')
    const mergedImages = messages.flatMap((m) => m.images ?? [])
    const mergedFiles = messages.flatMap((m) => m.files ?? [])
    // Reply against the most recent message in the batch: freshest passive-reply window and the
    // closest match to "what the user just finished saying".
    const messageId = messages[messages.length - 1].messageId

    return {
      chatId: first.chatId,
      ...(first.conversationId ? { conversationId: first.conversationId } : {}),
      userId: first.userId,
      userName: first.userName,
      text: mergedText,
      ...(messageId ? { messageId } : {}),
      ...(first.replyInThread ? { replyInThread: true } : {}),
      ...(mergedImages.length > 0 ? { images: mergedImages } : {}),
      ...(mergedFiles.length > 0 ? { files: mergedFiles } : {})
    }
  }

  private async processIncoming(
    adapter: ChannelAdapter,
    message: ChannelMessageEvent,
    onAdmitted?: () => void
  ): Promise<void> {
    if ((message as { _cherryBusyCancelled?: boolean })._cherryBusyCancelled) {
      onAdmitted?.()
      return
    }
    const offerId = (message as { _cherryBusyOfferId?: string })._cherryBusyOfferId
    if (offerId) takeBusyOffer(offerId)

    const { agentId } = adapter
    let streamStarted = false

    try {
      const session = await this.resolveSession(agentId, adapter.channelId, conversationIdOf(message))
      if (!session) {
        logger.error('Failed to resolve session', { agentId })
        await this.notifySessionResolutionError(adapter, message)
        return
      }

      // Resolve agent for cognitive config (model / configuration / mcps / disabledTools).
      // Workspace is read from the session itself (CMA Environment binding).
      // An orphan session (`agentId === null`) cannot run; skip it.
      if (!session.agentId) {
        logger.error('Channel message hit an orphan session', { sessionId: session.id })
        await this.notifySessionResolutionError(adapter, message)
        return
      }
      const agent = agentService.getAgent(session.agentId)
      if (!agent) {
        logger.error('Agent not found for session', { sessionId: session.id, agentId: session.agentId })
        await this.notifySessionResolutionError(adapter, message)
        return
      }

      // TODO(channel-perm-override): channel-level permission_mode used to mutate
      // session.configuration in-place; with config now living on agent, this
      // override needs to flow as a per-dispatch option instead. Tracked separately.

      const workDir = session.workspace?.path
      const hasAttachments = !!(message.images?.length || message.files?.length)
      if (hasAttachments) {
        await prepareAgentSessionWorkspaceDirectory(session)
      }

      const userParts: CherryMessagePart[] = message.text ? [{ type: 'text', text: message.text }] : []
      if (message.images?.length && workDir) {
        userParts.push(...(await this.persistImages(message.images)))
      }
      if (message.files?.length && workDir) {
        userParts.push(...(await this.persistFiles(message.files)))
      }

      const abortController = new AbortController()
      this.activeAbortControllers.set(session.id, abortController)

      // Show typing indicator immediately and keep refreshing every 4s
      const responseOptions = streamResponseOptionsFor(message)
      adapter.sendTypingIndicator(message.chatId, responseOptions).catch(() => {})
      const typingInterval = setInterval(
        () => adapter.sendTypingIndicator(message.chatId, responseOptions).catch(() => {}),
        TYPING_INTERVAL_MS
      )

      try {
        // Delivery (streaming updates + the sanitized finalize) is owned by the
        // `ChannelAdapterListener` registered inside `collectStreamResponse`; we only await
        // turn completion here. (The old post-hoc finalize was dead — the sentinel's `c.text`
        // read never accumulated — and reviving it would double-send.)
        await this.collectStreamResponse(
          session,
          userParts,
          abortController,
          adapter,
          message.chatId,
          responseOptions,
          onAdmitted,
          () => {
            streamStarted = true
          }
        )
      } finally {
        this.activeAbortControllers.delete(session.id)
        clearInterval(typingInterval)
      }
    } catch (error) {
      if (!streamStarted) {
        const messageText =
          isAgentSessionWorkspaceError(error) || error instanceof AgentSessionRunNotStartedError
            ? error.message
            : t('common.channel_message_processing_error')
        await adapter.sendMessage(message.chatId, messageText, responseOptionsFor(message)).catch(() => {})
      }
      const context = {
        agentId,
        chatId: message.chatId,
        error: error instanceof Error ? error.message : String(error)
      }
      if (error instanceof AgentSessionRunNotStartedError) {
        logger.warn('Channel message was not admitted', context)
      } else {
        logger.error('Error handling incoming message', context)
      }
    } finally {
      // Backstop for the admission deferred: every early return / swallowed error above
      // settles it too, so the write-quiesce drain never hangs on a bailed batch. No-op when
      // `collectStreamResponse` already fired it at the real admission point.
      onAdmitted?.()
    }
  }

  async handleCommand(adapter: ChannelAdapter, command: ChannelCommandEvent): Promise<void> {
    // Write-quiesce intake gate — commands write too (`/new` creates session+channel rows,
    // `/compact` runs a full turn). Resolve, don't reject (see `handleIncoming`).
    if (this.isWriteQuiesced) {
      logger.warn('Channel command dropped: intake is write-quiesced (backup restore in progress)', {
        agentId: adapter.agentId,
        channelId: adapter.channelId,
        chatId: command.chatId,
        command: command.command
      })
      return
    }

    if (
      command.command === 'help' ||
      command.command === 'whoami' ||
      command.command === 'stop' ||
      command.command === 'status' ||
      command.command === 'mode' ||
      command.command === 'model' ||
      command.command === 'switch' ||
      command.command === 'rename' ||
      command.command === 'rich'
    ) {
      return this.processCommand(adapter, command, () => {})
    }

    // Preserve transport arrival order: messages received before a command must finish before
    // `/new` rotates the session or `/compact` starts another turn for the same conversation.
    for (const [batchKey, batch] of this.pendingBatches) {
      if (
        batch.adapter.agentId === adapter.agentId &&
        batch.adapter.channelId === adapter.channelId &&
        conversationIdOf(batch.messages[0]) === conversationIdOf(command)
      ) {
        clearTimeout(batch.timer)
        this.flushBatch(batchKey)
      }
    }

    const queueKey = conversationKey(adapter.agentId, adapter.channelId, conversationIdOf(command))
    const admissionId = `command:${queueKey}#${++this.admissionSeq}`
    let admit!: () => void
    const admission = new Promise<void>((resolve) => {
      admit = resolve
    })
    this.pendingAdmissions.set(admissionId, admission)
    void admission.then(() => this.pendingAdmissions.delete(admissionId))

    const previous = this.chatQueues.get(queueKey) ?? Promise.resolve()
    const current = previous.then(() => this.processCommand(adapter, command, admit))
    const settled = current.finally(() => {
      if (this.chatQueues.get(queueKey) === settled) {
        this.chatQueues.delete(queueKey)
      }
    })
    this.chatQueues.set(queueKey, settled)
    return settled
  }

  private async processCommand(
    adapter: ChannelAdapter,
    command: ChannelCommandEvent,
    onAdmitted: () => void
  ): Promise<void> {
    const { agentId } = adapter
    const replyOpts = responseOptionsFor(command)
    try {
      switch (command.command) {
        case 'new': {
          // TODO(channel-perm-override): channel.permissionMode no longer
          // applied here — config lives on agent now. Tracked separately.
          const newSession = this.createSessionForConversation(agentId, adapter.channelId, conversationIdOf(command))
          const trackerKey = conversationKey(agentId, adapter.channelId, conversationIdOf(command))
          this.sessionTracker.set(trackerKey, newSession.id)
          this.evictSessionTracker()
          onAdmitted()
          await adapter.sendMessage(command.chatId, t('common.channel_new_session_created'), replyOpts)
          break
        }
        case 'compact': {
          const session = await this.resolveSession(agentId, adapter.channelId, conversationIdOf(command))
          if (!session) {
            await adapter.sendMessage(command.chatId, t('common.channel_no_active_session'), replyOpts)
            return
          }
          const abortController = new AbortController()
          const responseOptions = streamResponseOptionsFor(command)
          adapter.sendTypingIndicator(command.chatId, responseOptions).catch(() => {})
          const typingInterval = setInterval(
            () => adapter.sendTypingIndicator(command.chatId, responseOptions).catch(() => {}),
            TYPING_INTERVAL_MS
          )
          try {
            const response = await this.collectStreamResponse(
              session,
              [{ type: 'text', text: '/compact' }],
              abortController,
              adapter,
              command.chatId,
              responseOptions,
              onAdmitted
            )
            // The `ChannelAdapterListener` registered inside `collectStreamResponse` already
            // delivered any non-empty output; only send an explicit fallback when compact
            // produced no text, so we don't double-send.
            if (!response) {
              await adapter.sendMessage(command.chatId, t('common.channel_session_compacted'), replyOpts)
            }
          } finally {
            clearInterval(typingInterval)
          }
          break
        }
        case 'help': {
          onAdmitted()
          const agent = agentService.getAgent(agentId)
          const name = agent?.name ?? 'Cherry Studio'
          const description = agent?.description ?? ''
          const commands = await this.helpCommandsForChat(agentId, adapter.channelId, conversationIdOf(command))
          const helpText = [
            `*${name}*`,
            description ? `_${description}_` : '',
            '',
            t('common.channel_available_commands'),
            ...commands.map((cmd) => `/${cmd.name} - ${cmd.description}`)
          ]
            .filter(Boolean)
            .join('\n')
          await adapter.sendMessage(command.chatId, helpText, replyOpts)
          break
        }
        case 'whoami': {
          onAdmitted()
          await adapter.sendMessage(
            command.chatId,
            [
              `Current chat ID: \`${command.chatId}\``,
              '',
              'Add this value to `allowed_chat_ids` (or `allowed_channel_ids` for Discord) in settings to receive notifications.'
            ].join('\n'),
            replyOpts
          )
          break
        }
        case 'stop': {
          onAdmitted()
          void adapter.dismissToolProgress(command.chatId).catch(() => {})
          const sid = this.peekSessionId(agentId, adapter.channelId, conversationIdOf(command))
          if (!sid || !this.abortSession(sid)) {
            await adapter.sendMessage(command.chatId, '当前没有正在执行的任务。', {
              ...replyOpts,
              parseMode: 'plain'
            })
          } else {
            await adapter.sendMessage(command.chatId, '✋ 已发送终止信号。', { ...replyOpts, parseMode: 'plain' })
          }
          break
        }
        case 'reboot': {
          onAdmitted()
          if (typeof adapter.dismissToolProgress === 'function') {
            void adapter.dismissToolProgress(command.chatId).catch(() => {})
          }
          try {
            const dataDir = application.getPath ? application.getPath('feature.agents.data') : null
            if (dataDir) {
              const rebootNotifyPath = path.join(dataDir, 'reboot-notify.json')
              await fs.writeFile(
                rebootNotifyPath,
                JSON.stringify({ channelId: adapter.channelId, chatId: command.chatId, at: Date.now() }),
                'utf-8'
              )
            }
          } catch (err) {
            logger.warn('Failed to save reboot notify file', { err })
          }

          try {
            await adapter.sendMessage(command.chatId, '🍒 正在重启樱桃服务', {
              ...replyOpts,
              parseMode: 'plain'
            })
          } catch (err) {
            logger.error('Failed to send rebooting message to channel', { err })
          }

          setTimeout(() => {
            try {
              application.relaunch()
            } catch (err) {
              logger.error('Failed to relaunch application', { err })
            }
          }, 800)
          break
        }
        case 'status': {
          onAdmitted()
          const agent = agentService.getAgent(agentId)
          const agentName = agent?.name || 'Cherry Agent'
          const agentType = agent?.type || 'unknown'
          const currentMode = agent?.configuration?.permission_mode || 'default'
          const modelStr = String(agent?.model || '默认模型')
          const modeMeta: Record<string, { emoji: string; label: string }> = {
            bypassPermissions: { emoji: '🚀', label: '完全放行 (Bypass)' },
            auto: { emoji: '🪐', label: '智能批准 (Auto)' },
            default: { emoji: '🔒', label: '逐次确认 (Ask)' }
          }
          const modeInfo = modeMeta[String(currentMode)] || { emoji: '', label: String(currentMode) }
          const fmtTok = (n: number): string | null => {
            if (!Number.isFinite(n) || n < 0) return null
            if (n >= 1e6) {
              const m = (n / 1e6).toFixed(1)
              return m.endsWith('.0') ? `${Number.parseInt(m, 10)}M` : `${m}M`
            }
            if (n >= 1e3) {
              const k = (n / 1e3).toFixed(1)
              return k.endsWith('.0') ? `${Number.parseInt(k, 10)}k` : `${k}k`
            }
            return String(Math.round(n))
          }
          let contextLine: string | null = null
          try {
            const { AGENT_SESSION_CONTEXT_USAGE_CACHE_KEY } = await import('@shared/ai/agentSessionContextUsage')
            const sessionId = this.peekSessionId(agentId, adapter.channelId, conversationIdOf(command))
            if (sessionId) {
              try {
                application.get('AgentSessionRuntimeService').refreshContextUsageOnDemand(sessionId)
              } catch {
                /* no live connection */
              }
              await new Promise((r) => setTimeout(r, 350))
              const usage = application
                .get('CacheService')
                .getShared(AGENT_SESSION_CONTEXT_USAGE_CACHE_KEY(sessionId)) as
                | { totalTokens?: number; maxTokens?: number; percentage?: number }
                | null
                | undefined
              if (usage) {
                const used = Math.round(Number(usage.totalTokens) || 0)
                // Prefer the model's declared contextWindow (e.g. 1M) over CLI auto-compact
                // budget (usage.maxTokens), matching what users configure.
                let max = 0
                try {
                  const { modelService } = await import('@data/services/ModelService')
                  const models = modelService.list({ enabled: true })
                  const hit =
                    models.find((m) => `${m.providerId}::${m.id}` === modelStr) ||
                    models.find((m) => modelStr.endsWith(`::${m.id}`) || modelStr.endsWith(m.id))
                  max = Math.round(Number(hit?.contextWindow) || 0)
                } catch {
                  /* ignore */
                }
                if (max <= 0) max = Math.round(Number(usage.maxTokens) || 0)
                if (max <= 0) max = 256000
                const pct = max > 0 ? (used / max) * 100 : 0
                const usedLabel = fmtTok(used)
                const maxLabel = fmtTok(max)
                if (usedLabel && maxLabel && max > 0) {
                  contextLine = `• <b>上下文</b>: 🧠 <code>${usedLabel} / ${maxLabel} (${pct.toFixed(1)}%)</code>`
                } else if (usedLabel) {
                  contextLine = `• <b>上下文</b>: 🧠 <code>${usedLabel} tokens</code>`
                }
              }
            }
          } catch {
            /* ignore context lookup */
          }
          const modelShort = modelStr.includes('::') ? modelStr.split('::').pop()! : modelStr
          const statusLines = [
            `📊 <b>Cherry Studio 智能体状态</b>`,
            '',
            `• <b>智能体</b>: ${escHtml(agentName)}`,
            `• <b>架构</b>: <code>${escHtml(String(agentType))}</code>`,
            `• <b>模型</b>: <code>${escHtml(modelShort)}</code>`,
            `• <b>权限</b>: ${modeInfo.emoji} <code>${escHtml(modeInfo.label)}</code>`
          ]
          if (contextLine) statusLines.push(contextLine)
          if (adapter.channelType === 'telegram') {
            const richOn = isTelegramRichTablesEnabled(adapter.channelId)
            statusLines.push(`• <b>表格</b>: ${richOn ? '🟢 富文本 HTML 表' : '⚪ 列表 HTML（默认）'}`)
          }
          await adapter.sendMessage(command.chatId, statusLines.join('\n'), {
            ...replyOpts,
            parseMode: 'html'
          })
          break
        }
        case 'rich': {
          onAdmitted()
          if (adapter.channelType !== 'telegram') {
            await adapter.sendMessage(command.chatId, '📐 /rich 仅用于 Telegram 通道。', {
              ...replyOpts,
              parseMode: 'plain'
            })
            break
          }
          const raw = (command.args || '').trim().toLowerCase()
          const cur = isTelegramRichTablesEnabled(adapter.channelId)
          let next = cur
          let mode: 'status' | 'toggle' | 'set' = 'status'
          if (!raw || raw === 'toggle' || raw === 'switch') {
            next = !cur
            mode = 'toggle'
          } else if (raw === 'on' || raw === '1' || raw === 'true' || raw === '开' || raw === '开启') {
            next = true
            mode = 'set'
          } else if (raw === 'off' || raw === '0' || raw === 'false' || raw === '关' || raw === '关闭') {
            next = false
            mode = 'set'
          } else if (raw === 'status' || raw === 'show' || raw === '状态') {
            mode = 'status'
          } else {
            await adapter.sendMessage(
              command.chatId,
              '用法：<code>/rich</code> 切换 · <code>/rich on</code> · <code>/rich off</code> · <code>/rich status</code>',
              { ...replyOpts, parseMode: 'html' }
            )
            break
          }
          if (mode !== 'status') {
            setTelegramRichTablesEnabled(adapter.channelId, next)
          }
          const on = mode === 'status' ? cur : next
          const label = on ? '🟢 <b>开</b> — 表格走 Telegram 富文本' : '⚪ <b>关</b>（默认）— 表格走列表 HTML'
          const verb = mode === 'status' ? '当前' : mode === 'toggle' ? '已切换为' : '已设为'
          await adapter.sendMessage(command.chatId, `📐 <b>表格富文本</b> ${verb}\n\n${label}`, {
            ...replyOpts,
            parseMode: 'html'
          })
          break
        }
        case 'mode': {
          onAdmitted()
          const agent = agentService.getAgent(agentId)
          const current = agent?.configuration?.permission_mode ?? 'default'
          const rows: Array<Array<{ text: string; callback_data: string }>> = []
          rows.push([
            {
              text: current === 'bypassPermissions' ? '✅ 🚀 完全放行模式' : '🚀 完全放行模式',
              callback_data: 'perm:bypassPermissions'
            }
          ])
          rows.push([
            {
              text: current === 'auto' ? '✅ 🪐 智能批准模式' : '🪐 智能批准模式',
              callback_data: 'perm:auto'
            }
          ])
          rows.push([
            {
              text: current === 'default' ? '✅ 🔒 逐次确认模式' : '🔒 逐次确认模式',
              callback_data: 'perm:default'
            }
          ])
          await adapter.sendMessage(
            command.chatId,
            `🎮 <b>切换权限模式</b>\n当前：<code>${escHtml(String(current))}</code>`,
            {
              ...replyOpts,
              parseMode: 'html',
              replyMarkup: { inline_keyboard: rows }
            }
          )
          break
        }
        case 'model': {
          onAdmitted()
          const { modelService } = await import('@data/services/ModelService')
          const agent = agentService.getAgent(agentId)
          const currentModelId = agent?.model
          const models = modelService
            .list({ enabled: true })
            .filter((m) => {
              // Chat-only picker: non-conversational models (embedding / rerank / image generation)
              // can never answer a turn, so they must not appear as a base-model choice.
              const caps = m.capabilities ?? []
              return !(
                caps.includes(MODEL_CAPABILITY.EMBEDDING) ||
                caps.includes(MODEL_CAPABILITY.RERANK) ||
                caps.includes(MODEL_CAPABILITY.IMAGE_GENERATION) ||
                m.imageGeneration !== undefined
              )
            })
            .slice(0, MODEL_PICK_LIMIT)
          if (models.length === 0) {
            await adapter.sendMessage(command.chatId, '未找到已启用模型。', { ...replyOpts, parseMode: 'plain' })
            break
          }
          const buttons = models.map((m) => {
            // `Model.id` is ALREADY the canonical `providerId::modelId` unique id — re-prefixing it
            // with `m.providerId` produced a malformed double-prefixed id that the switch handler
            // stored verbatim, so the picker could never actually change the base model.
            // Telegram callback_data is capped at 64 bytes, so we store a short token → full id/name
            // instead of embedding the UniqueModelId (UUID providers truncate, e.g. `…::ge`).
            const id = m.id
            const isCurrent = id === currentModelId
            const displayName = m.name || id
            const label = `${isCurrent ? '✅ ' : ''}${displayName}`.slice(0, 30)
            const token = rememberModelPick(id, displayName)
            return { text: label, callback_data: `mdl:${token}` }
          })
          const rows: Array<Array<{ text: string; callback_data: string }>> = []
          for (let i = 0; i < buttons.length; i += 2) {
            rows.push(buttons.slice(i, i + 2))
          }
          await adapter.sendMessage(command.chatId, '🧠 <b>选择底座模型</b>', {
            ...replyOpts,
            parseMode: 'html',
            replyMarkup: { inline_keyboard: rows }
          })
          break
        }
        case 'switch': {
          onAdmitted()
          const { agents } = agentService.listAgents({ limit: 30 })
          if (agents.length === 0) {
            await adapter.sendMessage(command.chatId, '没有可用智能体。', { ...replyOpts, parseMode: 'plain' })
            break
          }
          const buttons = agents.map((a) => ({
            text: `${a.id === agentId ? '✅ ' : ''}${(a.name || a.id).slice(0, 40)}`,
            callback_data: `sw:${a.id}`.slice(0, 64)
          }))
          const rows: Array<Array<{ text: string; callback_data: string }>> = []
          for (let i = 0; i < buttons.length; i += 2) {
            rows.push(buttons.slice(i, i + 2))
          }
          await adapter.sendMessage(command.chatId, '🤖 <b>切换执行后端（智能体）</b>', {
            ...replyOpts,
            parseMode: 'html',
            replyMarkup: { inline_keyboard: rows }
          })
          break
        }
        case 'rename': {
          onAdmitted()
          const newName = (command.args || '').trim()
          if (!newName) {
            await adapter.sendMessage(command.chatId, '用法：/rename 新名称', { ...replyOpts, parseMode: 'plain' })
            break
          }
          agentService.updateAgent(agentId, { name: newName.slice(0, 80) })
          await adapter.sendMessage(command.chatId, `✏️ 已命名为：${newName.slice(0, 80)}`, {
            ...replyOpts,
            parseMode: 'plain'
          })
          break
        }
      }
    } catch (error) {
      logger.error('Error handling command', {
        agentId,
        command: command.command,
        error: error instanceof Error ? error.message : String(error)
      })
      adapter
        .sendMessage(command.chatId, t('common.channel_command_processing_error'), {
          ...responseOptionsFor(command)
        })
        .catch((sendErr) => {
          logger.debug('Failed to send error notification to channel', {
            chatId: command.chatId,
            error: sendErr instanceof Error ? sendErr.message : String(sendErr)
          })
        })
    } finally {
      onAdmitted()
    }
  }

  /** Telegram inline-keyboard callbacks (perm / mdl / sw / busy / approval cards). */
  async handleCallbackQuery(adapter: ChannelAdapter, cb: ChannelCallbackQueryEvent): Promise<void> {
    const { data, chatId } = cb
    try {
      if (data.startsWith('perm:')) {
        const targetPerm = data.slice(5) as 'bypassPermissions' | 'auto' | 'default' | 'acceptEdits'
        const agent = agentService.getAgent(adapter.agentId)
        if (agent) {
          const currentConfig = agent.configuration || {}
          agentService.updateAgent(adapter.agentId, {
            configuration: { ...currentConfig, permission_mode: targetPerm }
          })
          await cb.answerCallbackQuery({ text: `已切换至 [${targetPerm}]` })
          await cb.editReplyMarkup({
            inline_keyboard: [[{ text: `✅ 已切换: ${targetPerm}`, callback_data: 'noop' }]]
          })
        } else {
          await cb.answerCallbackQuery({ text: '智能体不存在' })
        }
        return
      }

      if (data.startsWith('mdl:')) {
        const tokenOrId = data.slice(4)
        const remembered = modelPickTokens.get(tokenOrId)
        // Prefer the short-token map; fall back to a legacy embedded UniqueModelId for
        // keyboards that were rendered before the token fix (only if still ≤64 and intact).
        const modelId = remembered?.id ?? (tokenOrId.includes('::') ? tokenOrId : '')
        const displayName = remembered?.name ?? modelId
        if (!modelId.includes('::')) {
          await cb.answerCallbackQuery({ text: '无效模型' })
          return
        }
        if (remembered) modelPickTokens.delete(tokenOrId)
        agentService.updateAgent(adapter.agentId, {
          model: modelId as UniqueModelId
        })
        await cb.answerCallbackQuery({ text: '模型已切换' })
        await cb.editReplyMarkup({
          inline_keyboard: [[{ text: `✅ ${displayName.slice(0, 40)}`, callback_data: 'noop' }]]
        })
        return
      }

      if (data.startsWith('sw:')) {
        const targetAgentId = data.slice(3)
        const target = agentService.getAgent(targetAgentId)
        if (!target) {
          await cb.answerCallbackQuery({ text: '目标智能体不存在' })
          return
        }
        channelService.updateChannel(adapter.channelId, { agentId: targetAgentId })
        // Soft-heal permission mode for Pi (plan mode is not offered over channels)
        const mode = target.configuration?.permission_mode
        if (target.type === 'pi' && mode === 'plan') {
          agentService.updateAgent(targetAgentId, {
            configuration: { ...target.configuration, permission_mode: 'auto' }
          })
        }
        await cb.answerCallbackQuery({ text: `已切换至 ${target.name || targetAgentId}` })
        await cb.editReplyMarkup({
          inline_keyboard: [[{ text: `✅ ${target.name || targetAgentId}`, callback_data: 'noop' }]]
        })
        // Notify on the still-live adapter before reconnect tears it down.
        await adapter
          .sendMessage(chatId, `🤖 渠道已绑定智能体 <b>${escHtml(target.name || targetAgentId)}</b>`, {
            parseMode: 'html'
          })
          .catch(() => {})
        void application
          .get('ChannelManager')
          .reconcileChannel(adapter.channelId)
          .catch((err: unknown) => logger.warn('Channel switch sync failed', { err, channelId: adapter.channelId }))
        return
      }

      if (data.startsWith('busy:')) {
        await this.handleBusyCallback(adapter, cb, data)
        return
      }

      // Approval cards: asku / tapr — dispatched through ToolApprovalRegistry.
      if (data.startsWith('asku:') || data.startsWith('tapr:')) {
        const { toolApprovalRegistry } = await import('@main/ai/toolApproval/ToolApprovalRegistry')
        if (data.startsWith('tapr:ok:')) {
          const approvalId = data.slice('tapr:ok:'.length)
          toolApprovalRegistry.dispatch(approvalId, { approved: true })
          await cb.answerCallbackQuery({ text: '✅ 已允许' })
          await cb.editReplyMarkup({ inline_keyboard: [[{ text: '✅ 已允许', callback_data: 'noop' }]] })
          return
        }
        if (data.startsWith('tapr:no:')) {
          const approvalId = data.slice('tapr:no:'.length)
          toolApprovalRegistry.dispatch(approvalId, { approved: false, reason: '用户通过 Telegram 拒绝了该工具调用。' })
          await cb.answerCallbackQuery({ text: '❌ 已拒绝' })
          await cb.editReplyMarkup({ inline_keyboard: [[{ text: '❌ 已拒绝', callback_data: 'noop' }]] })
          return
        }
        if (data.startsWith('asku:')) {
          // asku:approvalId:optionIndex — MVP single-question
          const rest = data.slice('asku:'.length)
          const colon = rest.lastIndexOf(':')
          const approvalId = rest.slice(0, colon)
          const oi = Number(rest.slice(colon + 1))
          const pending = askUserPending.get(approvalId)
          if (!pending) {
            await cb.answerCallbackQuery({ text: '题目已过期' })
            return
          }
          const q = pending.input.questions[pending.qIndex]
          const opt = q?.options?.[oi]
          if (!q || !opt) {
            await cb.answerCallbackQuery({ text: '无效选项' })
            return
          }
          pending.answers[q.header || q.question || `q${pending.qIndex}`] = {
            selected: [opt.label],
            freeText: undefined
          }
          pending.qIndex += 1
          if (pending.qIndex >= pending.input.questions.length) {
            askUserPending.delete(approvalId)
            toolApprovalRegistry.dispatch(approvalId, {
              approved: true,
              updatedInput: { ...pending.input, answers: pending.answers }
            })
            await cb.answerCallbackQuery({ text: '✅ 已提交' })
            await cb.editReplyMarkup({ inline_keyboard: [[{ text: '✅ 已提交答案', callback_data: 'noop' }]] })
          } else {
            await cb.answerCallbackQuery({
              text: `已选，下一题 (${pending.qIndex + 1}/${pending.input.questions.length})`
            })
            // Next question is re-sent by listener only on first show; for multi-q send next card here.
            const nq = pending.input.questions[pending.qIndex]
            const circles = ['①', '②', '③', '④']
            const options = Array.isArray(nq.options) ? nq.options : []
            let cardText = `💬 <b>请选择</b> <i>(${pending.qIndex + 1}/${pending.input.questions.length})</i>\n\n${escHtml(nq.question || nq.header || '请选择')}`
            const rows: Array<Array<{ text: string; callback_data: string }>> = []
            for (let i = 0; i < options.length && i < 4; i++) {
              const label = String(options[i].label || `选项${i + 1}`).slice(0, 60)
              cardText += `\n\n<b>${circles[i]}</b> ${escHtml(label)}`
              rows.push([
                {
                  text: `${circles[i]} ${label}`.slice(0, 64),
                  callback_data: `asku:${approvalId}:${i}`
                }
              ])
            }
            await adapter.sendMessage(chatId, cardText, {
              parseMode: 'html',
              replyMarkup: { inline_keyboard: rows }
            })
            await cb.editReplyMarkup({ inline_keyboard: [[{ text: '✅ 本题已答', callback_data: 'noop' }]] })
          }
          return
        }
      }

      if (data === 'noop') {
        await cb.answerCallbackQuery()
        return
      }

      await cb.answerCallbackQuery({ text: '未知操作' })
    } catch (err) {
      logger.error('Callback query error', { err, data, chatId })
      await cb.answerCallbackQuery({ text: '处理失败' }).catch(() => {})
    }
  }

  /** Evict oldest session tracker entries when the map exceeds the size limit. */
  private evictSessionTracker(): void {
    if (this.sessionTracker.size <= SESSION_TRACKER_MAX_SIZE) return
    const excess = this.sessionTracker.size - SESSION_TRACKER_MAX_SIZE
    const iter = this.sessionTracker.keys()
    for (let i = 0; i < excess; i++) {
      const { value } = iter.next()
      if (value) this.sessionTracker.delete(value)
    }
  }

  /** Clear session tracking for an agent (used when agent is deleted/updated) */
  clearSessionTracker(agentId: string): void {
    // Abort any in-flight stream owned by a tracked session of this agent
    // before dropping the tracker entries — otherwise the stream keeps
    // running on a deleted agent and `sendMessage` to a now-detached
    // channel will throw.
    const sessionIdsToAbort: string[] = []
    for (const [key, sessionId] of this.sessionTracker.entries()) {
      if (key.startsWith(`${agentId}:`)) {
        sessionIdsToAbort.push(sessionId)
        this.sessionTracker.delete(key)
      }
    }
    for (const sessionId of sessionIdsToAbort) {
      this.abortSessionStream(sessionId, 'agent-cleared')
    }
    for (const [key, batch] of this.pendingBatches.entries()) {
      if (key.startsWith(`${agentId}:`)) {
        clearTimeout(batch.timer)
        this.pendingBatches.delete(key)
        batch.cancelled = true
        batch.admit()
        batch.release()
        // Settle the discarded batch's callers so their .catch handlers fire
        // instead of leaving handleIncoming promises hanging forever.
        batch.resolvers.forEach((r) => r.reject(new Error('Agent removed; batch discarded')))
      }
    }
    for (const key of this.chatQueues.keys()) {
      if (key.startsWith(`${agentId}:`)) {
        this.chatQueues.delete(key)
      }
    }
  }

  /** Register a busy offer and send the Telegram confirmation card for a message arriving mid-turn. */
  private offerBusyCard(adapter: ChannelAdapter, sessionId: string, message: ChannelMessageEvent): void {
    const offerId = randomUUID().replace(/-/g, '').slice(0, 16)
    const queueIndex =
      [...busyOffers.values()].filter((o) => o.activeSessionId === sessionId && !o.cancelled).length + 1
    const tagged = message as BusyOffer['message']
    tagged._cherryBusyOfferId = offerId
    const offer: BusyOffer = { activeSessionId: sessionId, message: tagged, cancelled: false, queueIndex }
    busyOffers.set(offerId, offer)
    offer.autoTimer = setTimeout(() => {
      offer.autoTimer = undefined
      void this.autoSteerBusyOffer(adapter, offerId).catch((err) => logger.debug('Busy auto-steer failed', { err }))
    }, BUSY_AUTO_STEER_MS)
    void adapter
      .sendMessage(message.chatId, buildBusyCardText(queueIndex, message), {
        ...responseOptionsFor(message),
        parseMode: 'plain',
        replyMarkup: buildBusyCardKeyboard(offerId),
        onSent: (id) => {
          offer.cardMessageId = id
        }
      })
      .catch((err) => logger.debug('Failed to send busy confirmation card', { err }))
  }

  /** Steer into the live turn; on success drop the queued copy. Shared by tap and auto-steer. */
  private steerBusyOffer(offer: BusyOffer): boolean {
    const text = offer.message.text
    const runtimeService = application.get('AgentSessionRuntimeService')
    const accepted = text ? Boolean(runtimeService.trySteer?.(offer.activeSessionId, text)) : false
    if (accepted) {
      offer.cancelled = true
      offer.message._cherryBusyCancelled = true
    }
    return accepted
  }

  /** Timeout path: nobody tapped, so default to 引导. Race-safe: takeBusyOffer is the single claim. */
  private async autoSteerBusyOffer(adapter: ChannelAdapter, offerId: string): Promise<void> {
    const offer = takeBusyOffer(offerId)
    if (!offer) return
    const result = this.steerBusyOffer(offer)
      ? t('common.channel_busy.result_auto_steered')
      : t('common.channel_busy.result_steer_unsupported')
    if (offer.cardMessageId !== undefined && adapter.editMessageText) {
      await adapter.editMessageText(
        offer.message.chatId,
        offer.cardMessageId,
        buildBusyResultText(offer.queueIndex, offer.message, result)
      )
    }
  }

  /** Cancel all pending busy-card auto-steer timers (app shutdown). */
  disposeBusyOffers(): void {
    clearAllBusyOffers()
  }

  /** busy:<steer|send|cancel>:<offerId> (legacy: busy:interrupt / busy:queue). */
  private async handleBusyCallback(
    adapter: ChannelAdapter,
    cb: ChannelCallbackQueryEvent,
    data: string
  ): Promise<void> {
    const [, rawAction, offerId] = data.split(':')
    const action = rawAction === 'interrupt' ? 'send' : rawAction
    const known = action === 'steer' || action === 'send' || action === 'cancel'
    const offer = offerId && known ? takeBusyOffer(offerId) : undefined
    if (!offer) {
      // Stale: already handled, already started running (turn finished first), or app restarted.
      await cb.answerCallbackQuery({ text: t('common.channel_busy.expired') })
      await cb.editReplyMarkup({ inline_keyboard: [] })
      return
    }

    const finish = async (result: string): Promise<void> => {
      await cb.answerCallbackQuery({ text: result })
      const text = buildBusyResultText(offer.queueIndex, offer.message, result)
      if (cb.editMessageText) {
        await cb.editMessageText(text)
      } else {
        await cb.editReplyMarkup({ inline_keyboard: [[{ text: result.slice(0, 60), callback_data: 'noop' }]] })
      }
    }

    if (action === 'steer') {
      // Absorbed into the live turn's tool loop, or (runtime can't steer / turn ended) stays queued.
      await finish(
        this.steerBusyOffer(offer)
          ? t('common.channel_busy.result_steered')
          : t('common.channel_busy.result_steer_unsupported')
      )
      return
    }
    if (action === 'send') {
      void adapter.dismissToolProgress(cb.chatId).catch(() => {})
      await finish(t('common.channel_busy.result_sent'))
      // Aborting releases the chat queue; this (still queued) message runs next.
      this.abortSession(offer.activeSessionId)
      return
    }
    if (action === 'cancel') {
      offer.cancelled = true
      offer.message._cherryBusyCancelled = true
      await finish(t('common.channel_busy.result_cancelled'))
      return
    }
    await cb.answerCallbackQuery()
  }

  /** Abort an active stream for the given session. Returns true if a stream was in flight. */
  abortSession(sessionId: string): boolean {
    const hasLocal = this.activeAbortControllers.has(sessionId)
    const topicId = buildAgentSessionTopicId(sessionId)
    const streamManager = application.get('AiStreamManager')
    const hasStream = streamManager.hasLiveStream(topicId)
    if (!hasLocal && !hasStream) return false
    this.abortSessionStream(sessionId, 'channel-session-aborted')
    return true
  }

  /**
   * Stop the upstream agent-session turn for a session. The local `AbortController`
   * is never passed to the running stream — it only flips a listener's `isAlive()`,
   * which (because the manager prunes dead listeners before firing their terminal
   * callback) would strand the completion sentinel. So abort through the manager,
   * which settles the turn as `paused` and lets the still-alive sentinel resolve.
   */
  private abortSessionStream(sessionId: string, reason: string): void {
    application.get('AiStreamManager').abort(buildAgentSessionTopicId(sessionId), reason)
  }

  /**
   * The command list shown by `/help`: the channel control commands merged with the bound session's
   * live SDK catalog (custom commands included). Control commands win on name collision and come
   * first; session-only commands follow. Read-only — never creates a session, so `/help` on a fresh
   * chat just lists the control commands.
   */
  private async helpCommandsForChat(
    agentId: string,
    channelId: string,
    conversationId: string
  ): Promise<Array<{ name: string; description: string }>> {
    const merged: Array<{ name: string; description: string }> = SLASH_COMMANDS.map((cmd) => ({
      name: cmd.name,
      description: cmd.description
    }))
    const sessionId = this.peekSessionId(agentId, channelId, conversationId)
    if (!sessionId) return merged

    const sessionCommands =
      application.get('CacheService').getShared(AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY(sessionId)) ?? []
    const controlNames = new Set(merged.map((cmd) => cmd.name))
    for (const cmd of sessionCommands) {
      if (controlNames.has(cmd.name)) continue
      merged.push({ name: cmd.name, description: cmd.description })
    }
    return merged
  }

  /** Read-only lookup of the session currently bound to a conversation — tracker first, then the persisted
   *  conversation binding. Mirrors {@link doResolveSession}'s ownership guard (`session.agentId === agentId`)
   *  so a stale/reassigned channel link can't surface another agent's commands; returns null when no
   *  session is bound to this agent yet (unlike {@link resolveSession}, never creates one). */
  private peekSessionId(agentId: string, channelId: string, conversationId: string): string | null {
    const trackerKey = conversationKey(agentId, channelId, conversationId)
    const trackedId = this.sessionTracker.get(trackerKey)
    if (trackedId) {
      const session = this.findSessionOwnedByAgent(trackedId, agentId)
      if (session) return session.id
    }

    const persistedId = channelService.getActiveSessionId(channelId, conversationId)
    if (persistedId) {
      const session = this.findSessionOwnedByAgent(persistedId, agentId)
      if (session) return session.id
    }
    return null
  }

  private async resolveSession(
    agentId: string,
    channelId: string,
    conversationId: string
  ): Promise<AgentSessionEntity | null> {
    const trackerKey = conversationKey(agentId, channelId, conversationId)

    // Coalesce concurrent resolutions for the same conversation to avoid duplicate sessions
    const pending = this.pendingResolutions.get(trackerKey)
    if (pending) return pending

    const resolution = this.doResolveSession(agentId, channelId, conversationId, trackerKey)
    this.pendingResolutions.set(trackerKey, resolution)
    try {
      return await resolution
    } finally {
      this.pendingResolutions.delete(trackerKey)
    }
  }

  private async doResolveSession(
    agentId: string,
    channelId: string,
    conversationId: string,
    trackerKey: string
  ): Promise<AgentSessionEntity | null> {
    const channelRow = channelService.getChannel(channelId)

    // Check tracker first
    const trackedId = this.sessionTracker.get(trackerKey)
    if (trackedId) {
      const session = this.findSessionOwnedByAgent(trackedId, agentId)
      if (session) {
        return session
      }
      this.sessionTracker.delete(trackerKey)
    }

    const persistedId = channelService.getActiveSessionId(channelId, conversationId)
    if (persistedId) {
      const existingSession = this.findSessionOwnedByAgent(persistedId, agentId)
      if (existingSession) {
        this.sessionTracker.set(trackerKey, existingSession.id)
        this.evictSessionTracker()
        return existingSession
      }
    }

    // No existing session found — create a new one
    logger.info('No existing session for channel conversation, creating new session', {
      agentId,
      channelId,
      conversationId,
      trackerKey
    })

    const newSession = this.createSessionForConversation(agentId, channelId, conversationId, channelRow ?? undefined)
    this.sessionTracker.set(trackerKey, newSession.id)
    this.evictSessionTracker()
    return newSession
  }

  private createSessionForConversation(
    agentId: string,
    channelId: string,
    conversationId: string,
    channel?: AgentChannelEntity
  ): AgentSessionEntity {
    const channelRow = channel ?? channelService.getChannel(channelId)
    if (!channelRow) {
      throw new Error(`Channel not found: ${channelId}`)
    }
    const sessionId = randomUUID()
    application.get('DbService').withWriteTx((tx) => {
      agentSessionService.createTx(tx, sessionId, {
        agentId,
        name: 'Channel session',
        workspace: channelRow.workspace
      })
      channelService.activateSessionTx(tx, {
        channelId,
        conversationId,
        sessionId
      })
    })
    agentSessionService.notifyReadModelChange([sessionId], 'membership')
    return agentSessionService.getById(sessionId)
  }

  private findSessionOwnedByAgent(sessionId: string, agentId: string): AgentSessionEntity | null {
    try {
      const session = agentSessionService.getById(sessionId)
      return session?.agentId === agentId ? session : null
    } catch {
      return null
    }
  }

  private async notifySessionResolutionError(adapter: ChannelAdapter, message: ChannelMessageEvent): Promise<void> {
    await adapter
      .sendMessage(message.chatId, t('common.channel_session_resolution_error'), responseOptionsFor(message))
      .catch((err) => {
        logger.debug('Failed to send session-error notification to channel', {
          chatId: message.chatId,
          error: err instanceof Error ? err.message : String(err)
        })
      })
  }

  private async collectStreamResponse(
    session: AgentSessionEntity,
    userParts: CherryMessagePart[],
    abortController: AbortController,
    adapter: ChannelAdapter,
    chatId: string,
    responseOptions?: SendMessageOptions,
    onAdmitted?: () => void,
    onStarted?: () => void
  ): Promise<string> {
    if (!session.agentId) {
      throw new Error(`Cannot stream on orphan session ${session.id} — its agent was deleted`)
    }

    let resolveExecution!: (text: string) => void
    let rejectExecution!: (err: unknown) => void
    const executionDone = new Promise<string>((resolve, reject) => {
      resolveExecution = resolve
      rejectExecution = reject
    })
    let sentinelText = ''
    const sentinel: StreamListener = {
      id: `channel-completion:${chatId}`,
      // Accumulate chunk text so non-message-sourced runs (claude/pi drivers that never
      // produce a `finalMessage` projection) still resolve a non-empty response.
      onChunk(chunk) {
        if (chunk.type === 'text-delta' && chunk.delta) sentinelText += chunk.delta
      },
      onDone(result) {
        // Mid-topic done (steer roll): the turn continues on a new execution — keep waiting.
        if (result.isTopicDone === false) return
        const projected = (
          result.finalMessage?.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('') ?? ''
        ).trim()
        resolveExecution(projected || sentinelText.trim())
      },
      onPaused(result) {
        resolveExecution(
          (
            result.finalMessage?.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('') ?? ''
          ).trim()
        )
      },
      onError(result) {
        rejectExecution(new Error(result.error.message ?? 'Execution failed'))
      },
      isAlive: () => !abortController.signal.aborted
    }

    try {
      const started = await startAgentSessionRun({
        sessionId: session.id,
        userParts,
        listeners: [
          sentinel,
          new ChannelAdapterListener(adapter, chatId, false, responseOptions, session.workspace?.path, undefined, {
            cursorToolBubbles: true
          })
        ],
        headless: true,
        requireIdle: { expectedAgentId: session.agentId }
      })
      // No durable channel queue exists; fail visibly rather than retaining an in-memory waiter.
      // Add durable admission only if channels require guaranteed busy-session delivery.
      if (started.mode === 'not-started') throw new AgentSessionRunNotStartedError(started.reason)
      onStarted?.()
    } finally {
      // The write-quiesce admission point: the turn's rows are written and it entered the AI
      // in-flight set (or the run threw) — either way the drain stops waiting on this batch.
      onAdmitted?.()
    }

    return executionDone
  }

  private async persistImages(images: ImageAttachment[]): Promise<FileUIPart[]> {
    const parts: FileUIPart[] = []
    for (const image of images) {
      const ext = mime.getExtension(image.media_type) || 'png'
      parts.push(await this.persistAttachment(`${randomUUID()}.${ext}`, image.media_type, image.data))
    }
    return parts
  }

  private async persistFiles(files: FileAttachment[]): Promise<FileUIPart[]> {
    const parts: FileUIPart[] = []
    for (const file of files) parts.push(await this.persistAttachment(file.filename, file.media_type, file.data))
    return parts
  }

  private async persistAttachment(filename: string, mediaType: string, base64: string): Promise<FileUIPart> {
    const bytes = Buffer.from(base64, 'base64')
    const safeName = filename
      .replace(/[/\\:*?"<>|]/g, '_')
      .split('')
      .map((character) => (character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127 ? '_' : character))
      .join('')
    const ext = path.extname(safeName).slice(1).toLowerCase() || null
    const manager = application.get('FileManager')
    const entry = await manager.createInternalEntry({
      source: 'bytes',
      data: bytes,
      name: path.basename(safeName, path.extname(safeName)) || 'attachment',
      ext,
      cleanupPolicy: 'delete_when_unreferenced'
    })
    return withCherryMeta(
      { type: 'file', url: manager.getUrl(entry.id), mediaType, filename },
      {
        fileEntryId: entry.id,
        remoteAttachment: { sha256: createHash('sha256').update(bytes).digest('hex'), byteLength: bytes.length }
      }
    )
  }
}

export const channelMessageHandler = new ChannelMessageHandler()
