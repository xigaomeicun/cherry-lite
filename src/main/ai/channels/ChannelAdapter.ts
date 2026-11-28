import { EventEmitter } from 'events'

import { loggerService } from '@logger'
import type { FileAttachment, ImageAttachment } from '@main/utils/downloadAsBase64'
import type { AgentChannelEntity, AgentChannelType } from '@shared/data/api/schemas/agentChannels'

import type { ChannelLogEntry, ChannelLogLevel, ChannelStatusEvent } from './types'

export type ChannelMessageEvent = {
  chatId: string
  /** Stable external conversation identity. Defaults to chatId for platforms without threads. */
  conversationId?: string
  userId: string
  userName: string
  text: string
  /**
   * Platform message id of the inbound message, carried so the reply can target it (e.g. QQ
   * passive reply, Telegram reply-to). Bound to the specific message being answered rather than
   * looked up from mutable per-chat state at send time. Adapters that don't need it omit it.
   */
  messageId?: string
  /** Keep a response to this message inside its platform thread when supported. */
  replyInThread?: boolean
  /** Pre-downloaded base64 images attached to the message. */
  images?: ImageAttachment[]
  /** Pre-downloaded base64 files attached to the message. */
  files?: FileAttachment[]
}

export type ChannelCommandEvent = {
  chatId: string
  /** Stable external conversation identity. Defaults to chatId for platforms without threads. */
  conversationId?: string
  userId: string
  userName: string
  command:
    | 'new'
    | 'compact'
    | 'help'
    | 'whoami'
    | 'stop'
    | 'model'
    | 'switch'
    | 'mode'
    | 'status'
    | 'rename'
    | 'rich'
    | 'reboot'
  args?: string
  /** Platform message id of the command message, so the reply can target it. See `ChannelMessageEvent.messageId`. */
  messageId?: string
  /** Keep a response to this command inside its platform thread when supported. */
  replyInThread?: boolean
}

/** Telegram-style inline keyboard (also usable as opaque markup for other platforms). */
export type ChannelInlineKeyboard = {
  inline_keyboard: Array<Array<{ text: string; callback_data: string }>>
}

export type ChannelCallbackQueryEvent = {
  chatId: string
  userId: string
  userName: string
  data: string
  messageId?: number
  answerCallbackQuery: (opts?: { text?: string }) => Promise<void>
  editReplyMarkup: (keyboard: ChannelInlineKeyboard) => Promise<void>
  /** Replace the card's text (plain) and remove its inline keyboard, when the platform supports it. */
  editMessageText?: (text: string) => Promise<void>
}

export type SendMessageOptions = {
  parseMode?: 'MarkdownV2' | 'HTML' | 'html' | 'plain' | null
  /** Inbound message id to reply against. String for QQ (passive `msg_id`); number for Telegram. */
  replyToMessageId?: string | number
  /** Keep the reply inside the inbound message's thread when the platform supports it. */
  replyInThread?: boolean
  /** Telegram inline keyboard / equivalent. */
  replyMarkup?: ChannelInlineKeyboard
  /** Called with the platform message id of the (last) sent chunk, when the adapter can report it. */
  onSent?: (messageId: number | string) => void
}

export type ToolProgressEvent =
  | {
      kind: 'start'
      toolCallId: string
      toolName: string
      input?: unknown
      /** Preformatted bubble line; when set, adapters show it as-is instead of deriving one from `input`. */
      description?: string
    }
  | { kind: 'done'; toolCallId: string; ok: boolean }

export type ChannelStreamOutcome = { status: 'success' | 'paused' }
export type ChannelStreamErrorOptions = { suppressDelivery: boolean }

/** Channel type → its config payload, projected from the `AgentChannelEntity` discriminated union. */
type ChannelConfigByType = {
  [T in AgentChannelType]: Extract<AgentChannelEntity, { type: T }>['config']
}

/** The config payload for a specific channel type. Indexing keeps `ChannelAdapterConfig` covariant in `T`. */
export type ChannelConfigForType<T extends AgentChannelType = AgentChannelType> = ChannelConfigByType[T]

export type ChannelAdapterConfig<T extends AgentChannelType = AgentChannelType> = {
  channelId: string
  channelType: T
  agentId: string
  channelConfig: ChannelConfigForType<T>
}

/**
 * Base class for all channel adapters.
 *
 * Unified connect lifecycle:
 *   connect()
 *     ├─ checkReady() → true  → await performConnect(signal)    [blocking]
 *     └─ checkReady() → false → performConnect(signal) in background [non-blocking]
 *
 *   disconnect()
 *     ├─ aborts any in-progress performConnect via AbortSignal
 *     └─ calls performDisconnect()
 *
 * Subclasses implement three hooks:
 *   - checkReady()         — can we connect right now? (e.g. credentials cached)
 *   - performConnect(signal) — do the actual connection (login, QR flow, WebSocket, etc.)
 *   - performDisconnect()  — tear down connection resources
 */
export abstract class ChannelAdapter extends EventEmitter {
  readonly channelId: string
  readonly channelType: AgentChannelType
  readonly agentId: string
  /**
   * Chat IDs that this adapter can send notifications/task results to.
   * Initialized from allowed_chat_ids config + DB activeChatIds.
   */
  notifyChatIds: string[] = []

  private connectAbort: AbortController | null = null
  private _connected = false

  /**
   * Dual-destination logger: writes to the file logger AND emits to the UI log panel.
   * Subclasses should use `this.log.*` instead of a module-level `logger.*` so that
   * gateway-level details are visible in the channel log modal.
   */
  protected readonly log: Record<ChannelLogLevel, (message: string, meta?: Record<string, unknown>) => void>

  constructor(protected readonly config: ChannelAdapterConfig) {
    super()
    this.channelId = config.channelId
    this.channelType = config.channelType
    this.agentId = config.agentId

    const fileLogger = loggerService.withContext(`Channel:${config.channelType}`)
    const baseMeta = { agentId: config.agentId, channelId: config.channelId }

    this.log = (['debug', 'info', 'warn', 'error'] as const).reduce(
      (acc, level) => {
        acc[level] = (message: string, meta?: Record<string, unknown>) => {
          fileLogger[level](message, { ...baseMeta, ...meta })
          // Append error detail from meta so the UI log shows the reason
          const errorDetail = meta?.error ? `: ${typeof meta.error === 'string' ? meta.error : String(meta.error)}` : ''
          this.emitLog(level, `${message}${errorDetail}`)
        }
        return acc
      },
      {} as Record<ChannelLogLevel, (message: string, meta?: Record<string, unknown>) => void>
    )
  }

  /** Whether the adapter has completed performConnect successfully and not since disconnected. */
  get connected(): boolean {
    return this._connected
  }

  /** Whether this instance still owns a stream subscription, including recoverable transport loss. */
  isStreamListenerAlive(): boolean {
    return this.connected
  }

  /**
   * Mark the adapter as disconnected when the underlying connection drops unexpectedly.
   * Subclasses should call this from error handlers (e.g. WebSocket close, polling failure).
   */
  protected markDisconnected(error?: string): void {
    this._connected = false
    this.emitStatusChange(false, error)
  }

  /**
   * Mark the adapter as connected after a successful reconnection.
   * Subclasses with auto-reconnect logic should call this when the connection is re-established.
   */
  protected markConnected(): void {
    this._connected = true
    this.emitStatusChange(true)
  }

  /** Emit a log event for this channel. */
  protected emitLog(level: ChannelLogLevel, message: string): void {
    this.emit('log', { timestamp: Date.now(), level, message, channelId: this.channelId })
  }

  private emitStatusChange(connected: boolean, error?: string): void {
    const event: ChannelStatusEvent = { channelId: this.channelId, connected }
    if (error) event.error = error
    this.emit('statusChange', event)
  }

  /**
   * Connect the adapter. If checkReady() returns true, awaits performConnect.
   * Otherwise, runs performConnect in the background so connect() returns immediately.
   *
   * The base class does NOT set connected state. Subclasses must call
   * markConnected() / markDisconnected() themselves.
   */
  async connect(): Promise<void> {
    this.connectAbort = new AbortController()
    const signal = this.connectAbort.signal

    const ready = await this.checkReady()
    if (ready) {
      await this.performConnect(signal)
    } else {
      this.performConnect(signal).catch((err) => {
        if (!signal.aborted) {
          this.markDisconnected(err instanceof Error ? err.message : String(err))
        }
      })
    }
  }

  /**
   * Disconnect the adapter. Aborts any in-progress connect, then calls performDisconnect.
   */
  async disconnect(): Promise<void> {
    this.abortConnect()
    this._connected = false
    await this.performDisconnect()
  }

  /** Abort in-progress connection work before the owning runtime reconciles a newer target. */
  abortConnect(): void {
    this.connectAbort?.abort()
    this.connectAbort = null
  }

  /** Allow adapters to recover transports invalidated while the system was suspended. */
  handleSystemResume(): void {}

  /**
   * Check if the adapter has everything it needs to connect immediately.
   * Return true if credentials/config are available (e.g. cached token exists).
   * Return false to trigger background connect (e.g. needs QR scan).
   * Default: true (most adapters connect immediately or fail fast).
   */
  protected async checkReady(): Promise<boolean> {
    return true
  }

  /**
   * Perform the actual connection. May include login, QR scan, WebSocket setup, etc.
   * Must respect the AbortSignal — check signal.aborted periodically and abort early.
   */
  protected abstract performConnect(signal: AbortSignal): Promise<void>

  /**
   * Tear down the connection. Release resources, stop polling, close sockets.
   */
  protected abstract performDisconnect(): Promise<void>

  abstract sendMessage(chatId: string, text: string, opts?: SendMessageOptions): Promise<void>
  abstract sendTypingIndicator(chatId: string, opts?: SendMessageOptions): Promise<void>

  /**
   * Replace a previously sent message's text (plain) and drop its inline keyboard.
   * Optional: adapters that can't edit leave it undefined.
   */
  editMessageText?(chatId: string, messageId: number | string, text: string): Promise<void>

  /**
   * Send a file to a chat. Non-abstract so adapters can adopt outbound file
   * forwarding incrementally — the default rejects with a clear reason for
   * adapters whose platform upload isn't wired yet.
   */
  // oxlint-disable-next-line no-unused-vars
  async sendFile(_chatId: string, _file: FileAttachment): Promise<void> {
    throw new Error(`Channel type "${this.channelType}" does not support sending files`)
  }

  /**
   * Send an image to a chat (album/photo UX when the platform supports it).
   * Default falls back to sendFile so adapters without a dedicated photo API
   * still receive the bytes.
   */
  async sendImage(chatId: string, file: FileAttachment): Promise<void> {
    return this.sendFile(chatId, file)
  }

  /**
   * Called with live text updates during streaming. The adapter decides
   * internally when/how to flush to the platform (throttle, mutex, etc.).
   * Adapters that cannot stream leave it undefined so callers skip preview work.
   * @param fullText - The full cumulative response text so far.
   */
  onTextUpdate?(chatId: string, fullText: string, opts?: SendMessageOptions): Promise<void>

  /** Release an inbound response superseded by batching without sending a reply. */
  // oxlint-disable-next-line no-unused-vars
  discardResponse(_chatId: string, _opts?: SendMessageOptions): void {}

  /**
   * Called when the stream is complete. The adapter should finalize the
   * streaming UI (close streaming card, send final message, etc.).
   * @returns true if the adapter handled the final delivery (e.g. updated the card).
   *          false means the caller should fall back to sendMessage().
   */
  /* oxlint-disable no-unused-vars */
  async onStreamComplete(
    _chatId: string,
    _finalText: string,
    _opts?: SendMessageOptions,
    _outcome?: ChannelStreamOutcome
  ): Promise<boolean> {
    return false
  }

  /**
   * Called when the stream errors out. The adapter can update the streaming
   * UI to show an error state. Return true when error delivery is handled.
   */
  async onStreamError(
    _chatId: string,
    _error: string,
    _opts?: SendMessageOptions,
    _options?: ChannelStreamErrorOptions
  ): Promise<boolean> {
    return false
  }

  /**
   * Called when an agent tool starts or finishes execution.
   * Platforms that support ephemeral status indicators (e.g. Telegram tool bubbles)
   * can override this to reflect live progress.
   */
  // oxlint-disable-next-line no-unused-vars
  async onToolProgress(_chatId: string, _event: ToolProgressEvent, _opts?: SendMessageOptions): Promise<void> {
    // Default no-op.
  }

  /**
   * Called when a turn completes, aborts, or pauses, dismissing any ephemeral tool indicators.
   */
  // oxlint-disable-next-line no-unused-vars
  async dismissToolProgress(_chatId: string, _opts?: SendMessageOptions): Promise<void> {
    // Default no-op.
  }

  /* oxlint-enable no-unused-vars */

  // Typed event emitter overrides
  override emit(event: 'message', data: ChannelMessageEvent): boolean
  override emit(event: 'command', data: ChannelCommandEvent): boolean
  override emit(event: 'callback_query', data: ChannelCallbackQueryEvent): boolean
  override emit(event: 'qr', url: string): boolean
  override emit(event: 'credentials', data: { appId: string; appSecret: string }): boolean
  override emit(event: 'log', data: ChannelLogEntry): boolean
  override emit(event: 'statusChange', data: ChannelStatusEvent): boolean
  override emit(event: string, ...args: unknown[]): boolean {
    return super.emit(event, ...args)
  }

  override on(event: 'message', listener: (data: ChannelMessageEvent) => void): this
  override on(event: 'command', listener: (data: ChannelCommandEvent) => void): this
  override on(event: 'callback_query', listener: (data: ChannelCallbackQueryEvent) => void): this
  override on(event: 'qr', listener: (url: string) => void): this
  override on(event: 'credentials', listener: (data: { appId: string; appSecret: string }) => void): this
  override on(event: 'log', listener: (data: ChannelLogEntry) => void): this
  override on(event: 'statusChange', listener: (data: ChannelStatusEvent) => void): this
  override on(event: string, listener: (...args: any[]) => void): this {
    return super.on(event, listener)
  }
}
