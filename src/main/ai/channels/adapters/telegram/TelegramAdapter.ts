import fs from 'node:fs/promises'
import path from 'node:path'

import { type ApiCallFn, Bot, GrammyError, HttpError, InputFile, type Transformer } from 'grammy'

import { application } from '@application'
import {
  downloadFileAsBase64,
  downloadImageAsBase64,
  type FileAttachment,
  type ImageAttachment,
  MAX_FILE_SIZE_BYTES
} from '@main/utils/downloadAsBase64'

import {
  ChannelAdapter,
  type ChannelAdapterConfig,
  type ChannelCommandEvent,
  type SendMessageOptions,
  type ToolProgressEvent
} from '../../ChannelAdapter'
import { splitMessage } from '../../utils'
import { planTelegramSend, type TelegramSendPiece } from './markdownTg'
import { isTelegramRichTablesEnabled } from './telegramRichTables'
import { TelegramToolBubbleController } from './TelegramToolBubble'

type SendRichPayload = {
  chat_id: string
  rich_message: { html: string }
  link_preview_options?: { is_disabled: boolean }
  reply_parameters?: { message_id: number }
  reply_markup?: unknown
}

type SendRichMessageFn = (payload: SendRichPayload) => Promise<{ message_id?: number } | undefined>

/**
 * grammY `api.sendRichMessage(chat_id, rich_message, other)` — 和 `sendMessage(chat_id, text, other)` 一样是位置参数。
 * 整包 payload 当第一个参数传进去，Telegram 会回 400 `rich message must be non-empty`。
 * `api.raw.sendRichMessage(payload)` 才是 HTTP 1:1。
 */
function getSendRichMessage(bot: Bot): SendRichMessageFn | null {
  const api = bot.api as unknown as {
    sendRichMessage?: (
      chat_id: string | number,
      rich_message: { html: string },
      other?: Record<string, unknown>
    ) => Promise<{ message_id?: number } | undefined>
    raw?: { sendRichMessage?: SendRichMessageFn }
  }
  if (typeof api.sendRichMessage === 'function') {
    return ({ chat_id, rich_message, ...other }) => api.sendRichMessage!(chat_id, rich_message, other)
  }
  if (typeof api.raw?.sendRichMessage === 'function') {
    return (payload) => api.raw!.sendRichMessage!(payload)
  }
  return null
}

const TELEGRAM_MAX_LENGTH = 4096
/** 链接保持可点，但不展开预览卡片（卡片会把推送顶部变成整页预览）。 */
const NO_LINK_PREVIEW = { link_preview_options: { is_disabled: true } } as const
/** Bot API soft limit for sendPhoto; larger images fall back to sendDocument. */
const TELEGRAM_PHOTO_MAX_BYTES = 10 * 1024 * 1024
/** MIME types Telegram accepts as photos (GIF → document / animation). */
const TELEGRAM_PHOTO_MIME = new Set(['image/jpeg', 'image/png', 'image/webp'])
const TELEGRAM_LONG_POLL_TIMEOUT_SECONDS = 30
const TELEGRAM_GET_UPDATES_TIMEOUT_MS = 45_000
/** Startup `getMe` probe budget. Bypasses grammY's unbounded `init()` retry loop. */
export const TELEGRAM_PROBE_TIMEOUT_MS = 10_000
/** Consecutive getUpdates transport failures before the channel is reported offline (grammY retries every 3s). */
const TELEGRAM_POLL_FAILURES_BEFORE_OFFLINE = 2
/** A 409 Conflict (another poller with the same token) is retried this many times before giving up. */
const TELEGRAM_MAX_CONFLICT_RETRIES = 5
type GrammyAbortSignal = NonNullable<Parameters<ApiCallFn>[2]>

/** Bound only `getUpdates` so a suspended long poll cannot hang for grammY's 500s default (#21412). */
const withGetUpdatesTimeout: Transformer = async (prev, method, payload, signal) => {
  if (method !== 'getUpdates') return prev(method, payload, signal)

  const controller = new AbortController()
  const abort = () => controller.abort((signal as unknown as { reason?: unknown } | undefined)?.reason)
  if (signal?.aborted) abort()
  else signal?.addEventListener('abort', abort, { once: true })
  const timeout = setTimeout(() => controller.abort(), TELEGRAM_GET_UPDATES_TIMEOUT_MS)

  try {
    return await prev(method, payload, controller.signal as unknown as GrammyAbortSignal)
  } finally {
    clearTimeout(timeout)
    signal?.removeEventListener('abort', abort)
  }
}

/** Describe a grammY error including the wrapped network cause (e.g. ECONNRESET / ETIMEDOUT). */
export function describeTelegramError(err: unknown): string {
  if (!(err instanceof Error)) return String(err)
  if (err instanceof HttpError) {
    const inner = err.error as
      | { code?: string; message?: string; cause?: { code?: string; message?: string } }
      | undefined
    const detail = [inner?.code, inner?.message, inner?.cause?.code, inner?.cause?.message].filter(Boolean).join(' / ')
    return detail ? `${err.message} (${detail})` : err.message
  }
  return err.message
}

/** The startup `getMe` probe did not answer within {@link TELEGRAM_PROBE_TIMEOUT_MS}. */
export class TelegramProbeTimeoutError extends Error {
  constructor() {
    super(`Telegram getMe probe timed out after ${TELEGRAM_PROBE_TIMEOUT_MS}ms`)
    this.name = 'TelegramProbeTimeoutError'
  }
}

/** The adapter was disconnected while a startup step was in flight; must stop silently. */
class TelegramStoppedError extends Error {
  constructor() {
    super('Telegram adapter stopped')
    this.name = 'TelegramStoppedError'
  }
}

/** Network-level (transport) failure, as opposed to a Telegram API rejection like 401. */
export function isTelegramNetworkError(err: unknown): boolean {
  return err instanceof HttpError || err instanceof TelegramProbeTimeoutError
}

/** Telegram rejected the bot itself (bad/revoked token): retrying can never succeed. */
export function isTelegramFatalError(err: unknown): boolean {
  return err instanceof GrammyError && (err.error_code === 401 || err.error_code === 404)
}

function isTelegramConflictError(err: unknown): boolean {
  return err instanceof GrammyError && err.error_code === 409
}

class TelegramAdapter extends ChannelAdapter {
  private bot: Bot | null = null
  private readonly botToken: string
  private readonly allowedChatIds: string[]
  private readonly toolBubbles = new Map<string, TelegramToolBubbleController>()

  // Long-polling reconnect with backoff. grammY rethrows fatal polling errors (401/409) out of
  // `bot.start()`; without this a recoverable 409/Conflict left the bot permanently down.
  // Mirrors the WebSocket adapters (Slack/Discord/QQ).
  private shouldStop = false
  private reconnectAttempts = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private stabilityTimer: ReturnType<typeof setTimeout> | null = null
  private pollingBot: Bot | null = null
  private pollingPromise: Promise<void> | null = null
  private resumePromise: Promise<void> | null = null
  private pollingGeneration = 0
  private readonly reconnectDelays = [1000, 2000, 5000, 10000, 30000, 60000]
  private readonly maxReconnectAttempts = 50
  private readonly slowReconnectDelayMs = 5 * 60_000
  /** Owned by the adapter lifetime (connect → disconnect); aborts in-flight startup probes. */
  private lifecycleAbort: AbortController | null = null
  private conflictAttempts = 0
  private pollFailures = 0
  private pollingOffline = false
  // Long polling has no "ready" event (a fatal 409 surfaces *after* `markConnected`), so
  // resetting the backoff budget on connect would let a persistent failure loop forever and
  // never hit the cap. Instead reset only after the bot has polled cleanly for this window —
  // so transient failures spread over the adapter's lifetime don't monotonically exhaust it.
  private readonly stabilityResetMs = 60_000

  constructor(config: ChannelAdapterConfig<'telegram'>) {
    super(config)
    const { bot_token, allowed_chat_ids } = config.channelConfig
    this.botToken = bot_token
    this.allowedChatIds = allowed_chat_ids ?? []
    this.notifyChatIds = [...this.allowedChatIds]
  }

  protected override async checkReady(): Promise<boolean> {
    return !!this.botToken
  }

  protected override async performConnect(_signal: AbortSignal): Promise<void> {
    if (!this.botToken) {
      throw new Error('Telegram bot token is required')
    }
    this.clearReconnectTimer()
    this.lifecycleAbort?.abort()
    this.lifecycleAbort = new AbortController()
    this.shouldStop = false
    this.reconnectAttempts = 0
    this.conflictAttempts = 0
    try {
      await this.startBot()
    } catch (err) {
      if (err instanceof TelegramStoppedError || this.shouldStop) return
      // A transient network failure at startup must not permanently drop the channel:
      // keep the adapter registered and retry with backoff until the network returns.
      if (!isTelegramNetworkError(err)) {
        this.markDisconnected(describeTelegramError(err))
        throw err
      }
      this.handleTransportFailure(err, 'Telegram initial connect failed')
    }
  }

  /**
   * Central failure policy for startup/reconnect/polling errors:
   * - disconnected by the user → silent
   * - 401/404 (bad token) → report and stop retrying
   * - 409 Conflict → limited retries
   * - everything else (network, timeouts, 5xx, …) → backoff reconnect (fast, then slow forever)
   */
  private handleTransportFailure(err: unknown, context: string): void {
    if (this.shouldStop || err instanceof TelegramStoppedError) return
    const msg = describeTelegramError(err)
    if (isTelegramFatalError(err)) {
      this.clearReconnectTimer()
      this.markDisconnected(`${msg} (not retrying)`)
      this.log.error(`${context}: ${msg}; not retrying (check the bot token)`)
      return
    }
    if (isTelegramConflictError(err)) {
      this.conflictAttempts++
      if (this.conflictAttempts > TELEGRAM_MAX_CONFLICT_RETRIES) {
        this.clearReconnectTimer()
        this.markDisconnected(`${msg} (gave up after ${TELEGRAM_MAX_CONFLICT_RETRIES} retries)`)
        this.log.error(`${context}: ${msg}; another instance keeps polling this bot, giving up`)
        return
      }
    }
    this.markDisconnected(msg)
    this.log.warn(`${context}, will retry: ${msg}`)
    this.scheduleReconnect()
  }

  /**
   * Fetch bot info with a bounded, cancellable `getMe` instead of `bot.init()`, whose grammY
   * retry loop never rejects on network errors (and in <1.46 slept seconds-as-ms).
   */
  private async probeBot(bot: Bot): Promise<void> {
    const lifecycle = this.lifecycleAbort
    if (this.shouldStop || !lifecycle || lifecycle.signal.aborted) throw new TelegramStoppedError()
    const controller = new AbortController()
    let timedOut = false
    const onAbort = () => controller.abort()
    lifecycle.signal.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, TELEGRAM_PROBE_TIMEOUT_MS)
    try {
      const me = await bot.api.getMe(controller.signal as unknown as GrammyAbortSignal)
      bot.botInfo = me
    } catch (err) {
      if (lifecycle.signal.aborted || this.shouldStop) throw new TelegramStoppedError()
      if (timedOut) throw new TelegramProbeTimeoutError()
      throw err
    } finally {
      clearTimeout(timer)
      lifecycle.signal.removeEventListener('abort', onAbort)
    }
  }

  /** True when `bot` is no longer the adapter's live bot (disconnected or replaced). */
  private isDiscardedBot(bot: Bot): boolean {
    return this.shouldStop || this.bot !== bot
  }

  /**
   * Tracks getUpdates transport health. grammY retries failed polls internally every 3s and
   * never surfaces network errors, so without this the channel would stay "connected" for the
   * whole outage. Reports offline after a few consecutive failures and online on the next success.
   */
  private readonly pollingHealth: Transformer = async (prev, method, payload, signal) => {
    if (method !== 'getUpdates') return prev(method, payload, signal)
    try {
      const result = await prev(method, payload, signal)
      this.pollFailures = 0
      if (this.pollingOffline && !this.shouldStop) {
        this.pollingOffline = false
        this.markConnected()
        this.log.info('Telegram polling recovered')
      }
      return result
    } catch (err) {
      const cancelled = (signal as unknown as { aborted?: boolean } | undefined)?.aborted
      if (!cancelled && !this.shouldStop && err instanceof HttpError) {
        this.pollFailures++
        if (this.pollFailures >= TELEGRAM_POLL_FAILURES_BEFORE_OFFLINE && !this.pollingOffline) {
          this.pollingOffline = true
          const msg = describeTelegramError(err)
          this.markDisconnected(msg)
          this.log.warn(`Telegram polling offline (grammY keeps retrying): ${msg}`)
        }
      }
      throw err
    }
  }

  private async startBot(existingBot?: Bot): Promise<void> {
    if (existingBot) {
      this.bot = existingBot
      this.startPolling(existingBot, false)
      return
    }

    const bot = new Bot(this.botToken)
    this.bot = bot
    bot.api.config.use(withGetUpdatesTimeout)
    bot.api.config.use(this.pollingHealth)

    // Auth middleware — must be first
    bot.use(async (ctx, next) => {
      const chatId = ctx.chat?.id?.toString()
      if (this.allowedChatIds.length > 0 && (!chatId || !this.allowedChatIds.includes(chatId))) {
        this.log.debug('Dropping message from unauthorized chat', { chatId })
        return
      }
      await next()
    })

    const emitCommand = (
      ctx: { chat: { id: number }; from?: { id: number; first_name?: string }; match?: string | RegExpMatchArray },
      command: ChannelCommandEvent['command'],
      withArgs = false
    ) => {
      const args = withArgs ? String(ctx.match ?? '').trim() : undefined
      this.emit('command', {
        chatId: ctx.chat.id.toString(),
        userId: ctx.from?.id?.toString() ?? '',
        userName: ctx.from?.first_name ?? '',
        command,
        ...(args ? { args } : {}),
        messageId: String((ctx as { message?: { message_id?: number } }).message?.message_id ?? '')
      })
    }

    // Command handlers (Cherry-Lite extended menu; no /whoami /help)
    bot.command('new', (ctx) => emitCommand(ctx, 'new'))
    bot.command('stop', (ctx) => emitCommand(ctx, 'stop'))
    bot.command('model', (ctx) => emitCommand(ctx, 'model'))
    bot.command('switch', (ctx) => emitCommand(ctx, 'switch'))
    bot.command('mode', (ctx) => emitCommand(ctx, 'mode'))
    bot.command('status', (ctx) => emitCommand(ctx, 'status'))
    bot.command('rename', (ctx) => emitCommand(ctx, 'rename', true))
    bot.command('compact', (ctx) => emitCommand(ctx, 'compact'))
    bot.command('rich', (ctx) => emitCommand(ctx, 'rich', true))
    bot.command('reboot', (ctx) => emitCommand(ctx, 'reboot'))
    bot.command('restart', (ctx) => emitCommand(ctx, 'reboot'))

    bot.on('callback_query:data', async (ctx) => {
      const data = ctx.callbackQuery?.data
      if (!data) return
      const chatId = ctx.chat?.id?.toString() || ctx.callbackQuery.message?.chat?.id?.toString()
      if (!chatId) return
      this.emit('callback_query', {
        chatId,
        userId: ctx.from?.id?.toString() ?? '',
        userName: ctx.from?.first_name ?? '',
        data,
        messageId: ctx.callbackQuery.message?.message_id,
        answerCallbackQuery: async (opts) => {
          await ctx.answerCallbackQuery(opts?.text ? { text: opts.text } : undefined).catch(() => {})
        },
        editReplyMarkup: async (keyboard) => {
          await ctx.editMessageReplyMarkup({ reply_markup: keyboard as never }).catch(() => {})
        },
        editMessageText: async (text) => {
          await ctx.editMessageText(text, { reply_markup: { inline_keyboard: [] } }).catch(() => {})
        }
      })
    })

    // Text message handler
    bot.on('message:text', (ctx) => {
      this.ackInbound(ctx)
      this.emit('message', {
        chatId: ctx.chat.id.toString(),
        userId: ctx.from?.id?.toString() ?? '',
        userName: ctx.from?.first_name ?? '',
        text: ctx.message.text,
        messageId: String(ctx.message.message_id)
      })
    })

    // Photo message handler — download the largest resolution and emit with caption
    bot.on('message:photo', async (ctx) => {
      this.ackInbound(ctx)
      const photos = ctx.message.photo
      if (!photos || photos.length === 0) return

      // Last element is the highest resolution
      const largest = photos[photos.length - 1]
      const images = await this.downloadTelegramFile(largest.file_id)
      const text = ctx.message.caption?.trim() ?? ''

      if (!text && images.length === 0) return

      this.emit('message', {
        chatId: ctx.chat.id.toString(),
        userId: ctx.from?.id?.toString() ?? '',
        userName: ctx.from?.first_name ?? '',
        text,
        messageId: String(ctx.message.message_id),
        ...(images.length > 0 ? { images } : {})
      })
    })

    // Document/file handler — download and emit as file attachment
    bot.on('message:document', async (ctx) => {
      this.ackInbound(ctx)
      const doc = ctx.message.document
      if (!doc) return

      // Skip files that are too large
      if (doc.file_size && doc.file_size > MAX_FILE_SIZE_BYTES) {
        this.log.warn('Document too large, skipping', { filename: doc.file_name, size: doc.file_size })
        return
      }

      const files = await this.downloadTelegramDocument(doc.file_id, doc.file_name ?? 'document', doc.mime_type)
      const text = ctx.message.caption?.trim() ?? ''

      if (!text && files.length === 0) return

      this.emit('message', {
        chatId: ctx.chat.id.toString(),
        userId: ctx.from?.id?.toString() ?? '',
        userName: ctx.from?.first_name ?? '',
        text,
        messageId: String(ctx.message.message_id),
        ...(files.length > 0 ? { files } : {})
      })
    })

    // Bounded probe before polling: fails fast (≤10s) on network errors so the caller retries.
    await this.probeBot(bot)
    if (this.isDiscardedBot(bot)) {
      // Disconnected (or replaced) while probing: never start a zombie poller.
      void bot.stop().catch(() => {})
      throw new TelegramStoppedError()
    }

    // Register bot commands with Telegram (best effort; must not block the channel)
    void bot.api
      .setMyCommands([
        { command: 'new', description: '🆕 开启全新会话' },
        { command: 'stop', description: '✋ 终止当前任务' },
        { command: 'model', description: '🧠 切换底座模型' },
        { command: 'switch', description: '🤖 切换执行后端' },
        { command: 'mode', description: '🎮 切换权限模式' },
        { command: 'status', description: '📊 查看当前状态' },
        { command: 'rename', description: '✏️ 命名当前会话' },
        { command: 'compact', description: '🗜️ 压缩会话记忆' },
        { command: 'rich', description: '📐 切换表格样式' },
        { command: 'reboot', description: '🧿 重启樱桃服务' }
      ])
      .catch((err) => this.log.warn(`setMyCommands failed: ${describeTelegramError(err)}`))

    // Error handler — err is a BotError wrapping the original cause in err.error
    bot.catch((err) => {
      const cause = err.error
      const msg = cause instanceof Error ? cause.message : String(cause)
      this.log.error(`Bot error: ${msg}`)
    })

    this.startPolling(bot, true)
  }

  private startPolling(bot: Bot, notifyReboot: boolean): void {
    if (this.isDiscardedBot(bot)) return
    const generation = ++this.pollingGeneration
    this.pollFailures = 0
    this.pollingOffline = false
    this.pollingBot = bot
    // `bot.start()` only resolves when the bot stops; a fatal polling error (e.g. 409 Conflict)
    // rejects — schedule a backoff reconnect. Connected is reported only after grammY's onStart.
    this.pollingPromise = bot
      .start({
        timeout: TELEGRAM_LONG_POLL_TIMEOUT_SECONDS,
        onStart: () => {
          if (this.isStalePolling(bot, generation)) return
          this.markConnected()
          this.log.info('Telegram bot polling started')
          // Check for pending reboot notification and send online confirmation
          if (notifyReboot) void this.checkAndSendRebootOnlineNotification()
          this.startStabilityTimer(bot, generation)
        }
      })
      .catch((err) => {
        if (this.isStalePolling(bot, generation)) return
        this.pollingBot = null
        this.clearStabilityTimer()
        this.handleTransportFailure(err, 'Telegram polling stopped')
      })
  }

  private isStalePolling(bot: Bot, generation: number): boolean {
    return this.shouldStop || this.bot !== bot || this.pollingBot !== bot || this.pollingGeneration !== generation
  }

  /** Reset the reconnect budget once this connection has stayed up for the stability window. */
  private startStabilityTimer(bot: Bot, generation: number): void {
    this.clearStabilityTimer()
    this.stabilityTimer = setTimeout(() => {
      this.stabilityTimer = null
      if (!this.isStalePolling(bot, generation)) {
        this.reconnectAttempts = 0
        this.conflictAttempts = 0
      }
    }, this.stabilityResetMs)
  }

  override handleSystemResume(): void {
    if (this.shouldStop || !this.pollingBot || this.resumePromise) return

    const bot = this.pollingBot
    const resume = this.restartPollingAfterResume(bot)
    this.resumePromise = resume
    void resume.finally(() => {
      if (this.resumePromise === resume) this.resumePromise = null
    })
  }

  private async restartPollingAfterResume(bot: Bot): Promise<void> {
    const polling = this.pollingPromise
    this.pollingGeneration++
    this.pollingBot = null
    this.clearReconnectTimer()
    this.clearStabilityTimer()
    this.markDisconnected('System resumed; restarting Telegram polling')
    try {
      await bot.stop()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.log.warn(`Failed to stop stale Telegram poll after system resume: ${msg}`)
    }
    // grammY stop() does not wait for middleware or the old polling loop to finish.
    await polling
    if (this.shouldStop || this.bot !== bot) return
    await this.startBot(bot)
  }

  private async checkAndSendRebootOnlineNotification(): Promise<void> {
    try {
      const rebootNotifyPath = path.join(application.getPath('feature.agents.data'), 'reboot-notify.json')
      const raw = await fs.readFile(rebootNotifyPath, 'utf-8').catch(() => null)
      if (!raw) return
      await fs.unlink(rebootNotifyPath).catch(() => {})
      const data = JSON.parse(raw) as { channelId?: string; chatId?: string; at?: number }
      if (!data.chatId || (data.channelId && data.channelId !== this.channelId)) return
      // Only notify if within 5 minutes of the reboot trigger
      if (typeof data.at === 'number' && Date.now() - data.at <= 300_000) {
        await this.sendMessage(data.chatId, '🍒 樱桃服务重启成功', { parseMode: 'plain' })
      }
    } catch (error) {
      this.log.warn('Failed to handle reboot online notification', {
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }

  private clearStabilityTimer(): void {
    if (this.stabilityTimer) {
      clearTimeout(this.stabilityTimer)
      this.stabilityTimer = null
    }
  }

  private scheduleReconnect(): void {
    if (this.shouldStop || this.reconnectTimer) return

    // After the fast backoff budget is spent, keep probing slowly so the channel recovers
    // on its own once the network comes back (instead of staying down until app restart).
    const exhausted = this.reconnectAttempts >= this.maxReconnectAttempts
    if (exhausted && this.reconnectAttempts === this.maxReconnectAttempts) {
      this.log.error('Telegram max reconnect attempts reached; switching to slow retry')
    }

    const delay = exhausted
      ? this.slowReconnectDelayMs
      : this.reconnectDelays[Math.min(this.reconnectAttempts, this.reconnectDelays.length - 1)]
    this.reconnectAttempts++
    this.log.info(`Telegram reconnecting in ${delay}ms (attempt ${this.reconnectAttempts})`)

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.shouldStop) return
      this.startBot().catch((err) => this.handleTransportFailure(err, 'Telegram reconnect failed'))
    }, delay)
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  protected override async performDisconnect(): Promise<void> {
    this.shouldStop = true
    this.pollingGeneration++
    this.pollingBot = null
    this.clearReconnectTimer()
    this.clearStabilityTimer()
    this.lifecycleAbort?.abort()
    this.lifecycleAbort = null
    for (const bubble of this.toolBubbles.values()) {
      void bubble.dismiss(true).catch(() => {})
    }
    this.toolBubbles.clear()
    if (this.bot) {
      await this.bot.stop()
      this.bot = null
      this.log.info('Telegram bot stopped')
    }
  }

  private async downloadTelegramFile(fileId: string): Promise<ImageAttachment[]> {
    if (!this.bot) return []
    try {
      const file = await this.bot.api.getFile(fileId)
      if (!file.file_path) return []
      const url = `https://api.telegram.org/file/bot${this.botToken}/${file.file_path}`
      const attachment = await downloadImageAsBase64(url)
      return attachment ? [attachment] : []
    } catch (error) {
      this.log.warn('Failed to download Telegram file', {
        fileId,
        error: error instanceof Error ? error.message : String(error)
      })
      return []
    }
  }

  private async downloadTelegramDocument(
    fileId: string,
    filename: string,
    mimeType?: string
  ): Promise<FileAttachment[]> {
    if (!this.bot) return []
    try {
      const file = await this.bot.api.getFile(fileId)
      if (!file.file_path) return []
      const url = `https://api.telegram.org/file/bot${this.botToken}/${file.file_path}`
      const attachment = await downloadFileAsBase64(url, filename)
      if (!attachment) return []
      // Override media_type with Telegram's reported mime_type if available
      if (mimeType) attachment.media_type = mimeType
      return [attachment]
    } catch (error) {
      this.log.warn('Failed to download Telegram document', {
        fileId,
        filename,
        error: error instanceof Error ? error.message : String(error)
      })
      return []
    }
  }

  async editMessageText(chatId: string, messageId: number | string, text: string): Promise<void> {
    if (!this.bot) throw new Error('Bot is not connected')
    await this.bot.api.editMessageText(chatId, Number(messageId), text, { reply_markup: { inline_keyboard: [] } })
  }

  async sendMessage(chatId: string, text: string, opts?: SendMessageOptions): Promise<void> {
    if (!this.bot) {
      throw new Error('Bot is not connected')
    }

    const isPlain = (opts?.parseMode as string) === 'plain'
    if (isPlain) {
      const plainChunks = splitMessage(text, TELEGRAM_MAX_LENGTH)
      for (let i = 0; i < plainChunks.length; i++) {
        const plain = plainChunks[i]
        const replyParams =
          typeof opts?.replyToMessageId === 'number' && i === 0
            ? { reply_parameters: { message_id: opts.replyToMessageId } }
            : {}
        const markupParams = i === plainChunks.length - 1 && opts?.replyMarkup ? { reply_markup: opts.replyMarkup } : {}
        const sent = await this.bot.api.sendMessage(chatId, plain, {
          ...NO_LINK_PREVIEW,
          ...replyParams,
          ...markupParams
        })
        if (i === plainChunks.length - 1 && sent?.message_id !== undefined) opts?.onSent?.(sent.message_id)
      }
      return
    }

    // High-fidelity Telegram HTML rendering (ports markdown-tg with table-to-list, code blocks, br handling)
    // Markdown 按「转换后」可见长度切段（见 planTelegramSend），每段自带纯文本降级内容
    const isRawHtml = opts?.parseMode === 'html' || opts?.parseMode === 'HTML'
    const richTables = !isRawHtml && isTelegramRichTablesEnabled(this.channelId)
    const chunks = planTelegramSend(text, { rawHtml: isRawHtml, richTables })

    for (let i = 0; i < chunks.length; i++) {
      const piece = chunks[i]
      const replyParams =
        typeof opts?.replyToMessageId === 'number' && i === 0
          ? { reply_parameters: { message_id: opts.replyToMessageId } }
          : typeof opts?.replyToMessageId === 'string' && /^\d+$/.test(opts.replyToMessageId) && i === 0
            ? { reply_parameters: { message_id: Number(opts.replyToMessageId) } }
            : {}
      const isLast = i === chunks.length - 1
      const markupParams = isLast && opts?.replyMarkup ? { reply_markup: opts.replyMarkup } : {}

      if (piece.via === 'rich') {
        const sentRich = await this.trySendRichMessage(chatId, piece.html, { ...replyParams, ...markupParams })
        if (!sentRich) {
          this.log.warn('sendRichMessage failed, falling back to list HTML', { chatId })
          const fallback = planTelegramSend(piece.plain)
          for (let j = 0; j < fallback.length; j++) {
            const fbReply = i === 0 && j === 0 ? replyParams : {}
            const fbMarkup = isLast && j === fallback.length - 1 ? markupParams : {}
            await this.sendHtmlOrPlain(chatId, fallback[j], fbReply, fbMarkup)
          }
        }
      } else {
        await this.sendHtmlOrPlain(chatId, piece, replyParams, markupParams)
      }

      // Small delay between chunks to avoid rate limiting
      if (i < chunks.length - 1) {
        await new Promise((resolve) => setTimeout(resolve, 350))
      }
    }
  }

  private async trySendRichMessage(chatId: string, html: string, extra: Record<string, unknown>): Promise<boolean> {
    if (!this.bot) return false
    const sendRich = getSendRichMessage(this.bot)
    if (!sendRich) return false
    let lastError: unknown
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await sendRich({
          chat_id: chatId,
          rich_message: { html },
          ...NO_LINK_PREVIEW,
          ...extra
        })
        return true
      } catch (error) {
        lastError = error
        this.log.warn(`Telegram sendRichMessage attempt ${attempt} failed`, {
          chatId,
          error: error instanceof Error ? error.message : String(error)
        })
        if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 300))
      }
    }
    this.log.warn('Telegram sendRichMessage all retries failed', {
      chatId,
      error: lastError instanceof Error ? lastError.message : String(lastError)
    })
    return false
  }

  private async sendHtmlOrPlain(
    chatId: string,
    piece: TelegramSendPiece,
    replyParams: Record<string, unknown>,
    markupParams: Record<string, unknown>
  ): Promise<void> {
    if (!this.bot) throw new Error('Bot is not connected')
    let sent = false
    let lastError: unknown

    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await this.bot.api.sendMessage(chatId, piece.html, {
          parse_mode: 'HTML',
          ...NO_LINK_PREVIEW,
          ...replyParams,
          ...markupParams
        })
        sent = true
        break
      } catch (error) {
        lastError = error
        const isParseError =
          error instanceof GrammyError &&
          error.error_code === 400 &&
          /can('t| not) parse entities|unmatched end tag|unsupported start tag/i.test(error.description ?? '')

        if (isParseError) {
          break
        }

        if (attempt < 3) {
          this.log.warn(`Telegram HTML sendMessage attempt ${attempt} failed, retrying...`, {
            chatId,
            error: error instanceof Error ? error.message : String(error)
          })
          await new Promise((resolve) => setTimeout(resolve, attempt * 500))
        }
      }
    }

    if (!sent) {
      this.log.warn('HTML send failed after attempts, falling back to plain text', {
        chatId,
        error: lastError instanceof Error ? lastError.message : String(lastError)
      })
      const plainChunks = splitMessage(piece.plain, TELEGRAM_MAX_LENGTH)
      for (const plain of plainChunks) {
        await this.bot.api.sendMessage(chatId, plain, { ...NO_LINK_PREVIEW, ...replyParams })
      }
    }
  }

  /** Inbound ack: reaction eyes + typing (best-effort). */
  private ackInbound(ctx: { chat?: { id: number }; message?: { message_id: number } }): void {
    try {
      const chatId = ctx.chat?.id
      const messageId = ctx.message?.message_id
      if (chatId == null || messageId == null || !this.bot) return
      this.bot.api.setMessageReaction(chatId, messageId, [{ type: 'emoji', emoji: '👀' }]).catch(() => {})
      this.bot.api.sendChatAction(chatId, 'typing').catch(() => {})
    } catch {
      /* ignore */
    }
  }

  override async sendFile(chatId: string, file: FileAttachment): Promise<void> {
    if (!this.bot) {
      throw new Error('Bot is not connected')
    }
    const buffer = Buffer.from(file.data, 'base64')
    await this.bot.api.sendDocument(chatId, new InputFile(buffer, file.filename))
    this.log.info('Sent file', { chatId, filename: file.filename, size: file.size })
  }

  /**
   * Prefer sendPhoto for album UX. Fall back to sendDocument when the MIME is
   * not photo-friendly (e.g. GIF) or the payload exceeds the ~10MB photo limit.
   */
  override async sendImage(chatId: string, file: FileAttachment): Promise<void> {
    if (!this.bot) {
      throw new Error('Bot is not connected')
    }
    const buffer = Buffer.from(file.data, 'base64')
    const mime = file.media_type.toLowerCase()
    const usePhoto = TELEGRAM_PHOTO_MIME.has(mime) && buffer.length <= TELEGRAM_PHOTO_MAX_BYTES
    if (usePhoto) {
      await this.bot.api.sendPhoto(chatId, new InputFile(buffer, file.filename))
      this.log.info('Sent photo', { chatId, filename: file.filename, size: file.size })
      return
    }
    await this.bot.api.sendDocument(chatId, new InputFile(buffer, file.filename))
    this.log.info('Sent image as document (fallback)', {
      chatId,
      filename: file.filename,
      size: file.size,
      mime
    })
  }

  override async onTextUpdate(chatId: string, fullText: string): Promise<void> {
    if (!this.bot) return
    // Telegram's sendMessageDraft edits the message in-place. The bot library
    // handles its own throttle internally.
    await this.bot.api.sendMessageDraft(Number(chatId), 0, fullText)
  }

  async sendTypingIndicator(chatId: string): Promise<void> {
    if (!this.bot) {
      throw new Error('Bot is not connected')
    }

    await this.bot.api.sendChatAction(chatId, 'typing')
  }

  private getBubbleController(chatId: string): TelegramToolBubbleController | null {
    if (!this.bot) return null
    let controller = this.toolBubbles.get(chatId)
    if (!controller) {
      controller = new TelegramToolBubbleController(
        chatId,
        {
          sendMessage: async (text: string) => {
            const msg = await this.bot!.api.sendMessage(chatId, text)
            return msg.message_id
          },
          editMessageText: async (messageId: number, text: string) => {
            await this.bot!.api.editMessageText(chatId, messageId, text)
          },
          deleteMessage: async (messageId: number) => {
            await this.bot!.api.deleteMessage(chatId, messageId)
          }
        },
        this.log
      )
      this.toolBubbles.set(chatId, controller)
    }
    return controller
  }

  override async onToolProgress(chatId: string, event: ToolProgressEvent): Promise<void> {
    const bubble = this.getBubbleController(chatId)
    if (!bubble) return
    if (event.kind === 'start') {
      bubble.onStart(event.toolCallId, event.toolName, event.input, event.description)
    } else if (event.kind === 'done') {
      bubble.onDone(event.toolCallId)
    }
  }

  override async dismissToolProgress(chatId: string): Promise<void> {
    const bubble = this.toolBubbles.get(chatId)
    if (!bubble) return
    await bubble.dismiss(false)
  }
}

export function createTelegramAdapter(config: ChannelAdapterConfig<'telegram'>) {
  return new TelegramAdapter({
    ...config
  })
}
