import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  ZumpoClient,
  ZumpoSignatureError,
  constructWebhookEvent,
  type FetchLike,
  type OperationRequestBodies,
} from '@zumpo/sdk';
import type {
  ChatAuthor,
  ChatFetchMessagesOptions,
  ChatFetchMessagesResult,
  ChatInstanceLike,
  ChatMessage,
  ChatPostableMessage,
  ChatRawMessageResult,
  ChatReactionEvent,
  ChatThreadInfo,
  ChatWebhookOptions,
  ZumpoInstagramProfile,
  ZumpoInteractiveType,
  ZumpoMessageAttachment,
  ZumpoMessageSender,
  ZumpoPrivateReplyOptions,
  ZumpoPrivateReplyResult,
  ZumpoRawMessage,
  ZumpoReferral,
  ZumpoReplyMarkup,
  ZumpoSendMessageExtra,
  ZumpoThreadId,
  ZumpoWebhookMetadata,
} from './types.js';

export interface ZumpoAdapterOptions {
  /** Zumpo API key (`sk_...`). Defaults to `process.env.ZUMPO_API_KEY`. */
  readonly apiKey?: string;
  /** Webhook signing secret. Defaults to `process.env.ZUMPO_WEBHOOK_SECRET`. */
  readonly webhookSecret?: string;
  /** Bot display name for Chat SDK. Defaults to `'zumpo-bot'`. */
  readonly userName?: string;
  /** API base URL override. Defaults to `https://api.zumpo.io/v1`. */
  readonly baseUrl?: string;
  /** Mode override (`live` | `test`). */
  readonly mode?: 'live' | 'test';
  /** Accepted webhook signature format. Defaults to `'auto'` (`x-zumpo-signature` or `x-zernio-signature`). */
  readonly signatureFormat?: 'auto' | 'zumpo' | 'zernio';
  /** Replay tolerance window in seconds for canonical `x-zumpo-timestamp`. Defaults to 300s. */
  readonly toleranceSeconds?: number;
  /** Custom fetch implementation for tests or edge runtimes. */
  readonly fetch?: FetchLike;
  /**
   * Optional handler invoked for `comment.received` webhooks instead of routing
   * them to `chat.processMessage`.
   */
  readonly onComment?: (
    comment: ChatMessage<ZumpoRawMessage>,
    adapter: ZumpoChatAdapter,
  ) => void | Promise<void>;
}

const THREAD_PREFIX = 'zumpo';

const INTERACTIVE_TYPES: ReadonlySet<string> = new Set<ZumpoInteractiveType>([
  'button_reply',
  'list_reply',
  'nfm_reply',
]);

function extractText(message: ChatPostableMessage): string {
  if (typeof message === 'string') return message;
  return message.text ?? message.markdown ?? message.raw ?? '';
}

function headersToRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

function verifyHexHmac(secret: string, rawBody: string, givenHex: string): boolean {
  if (!/^[0-9a-f]{64}$/i.test(givenHex)) return false;
  const expected = Buffer.from(
    createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex'),
    'hex',
  );
  const given = Buffer.from(givenHex.toLowerCase(), 'hex');
  return expected.length === given.length && timingSafeEqual(expected, given);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(record: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === 'string' && val.length > 0) return val;
  }
  return undefined;
}

function readBoolean(record: Record<string, unknown>, ...keys: string[]): boolean | undefined {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === 'boolean') return val;
  }
  return undefined;
}

function readNumber(record: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === 'number' && Number.isFinite(val)) return val;
  }
  return undefined;
}

function parseAttachments(raw: unknown): ZumpoMessageAttachment[] {
  if (!Array.isArray(raw)) return [];
  const out: ZumpoMessageAttachment[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const type = readString(item, 'type') ?? 'file';
    const url = readString(item, 'url');
    const mimeType = readString(item, 'mimeType', 'mime_type');
    const name = readString(item, 'name', 'filename');
    out.push({
      type,
      ...(url ? { url } : {}),
      ...(mimeType ? { mimeType } : {}),
      ...(name ? { name } : {}),
    });
  }
  return out;
}

function parseInstagramProfile(raw: unknown): ZumpoInstagramProfile | undefined {
  if (!isRecord(raw)) return undefined;
  const isFollower = readBoolean(raw, 'isFollower', 'is_follower');
  const isFollowing = readBoolean(raw, 'isFollowing', 'is_following');
  const followerCount = readNumber(raw, 'followerCount', 'follower_count');
  const isVerified = readBoolean(raw, 'isVerified', 'is_verified');
  if (
    isFollower === undefined &&
    isFollowing === undefined &&
    followerCount === undefined &&
    isVerified === undefined
  ) {
    return undefined;
  }
  return {
    ...(isFollower !== undefined ? { isFollower } : {}),
    ...(isFollowing !== undefined ? { isFollowing } : {}),
    ...(followerCount !== undefined ? { followerCount } : {}),
    ...(isVerified !== undefined ? { isVerified } : {}),
  };
}

function parseSender(
  senderRec: Record<string, unknown>,
  fallbackId: string,
  fallbackName?: string,
): ZumpoMessageSender {
  const id = readString(senderRec, 'id', 'platformId') ?? fallbackId;
  const name = readString(senderRec, 'name', 'displayName') ?? fallbackName;
  const username = readString(senderRec, 'username');
  const picture = readString(senderRec, 'picture', 'profilePicture', 'avatarUrl');
  const phoneNumber = readString(senderRec, 'phoneNumber', 'phone_number', 'phone');
  const instagramProfile = parseInstagramProfile(
    senderRec.instagramProfile ?? senderRec.instagram_profile,
  );
  return {
    id,
    ...(name ? { name } : {}),
    ...(username ? { username } : {}),
    ...(picture ? { picture } : {}),
    ...(phoneNumber ? { phoneNumber } : {}),
    ...(instagramProfile ? { instagramProfile } : {}),
  };
}

function parseReferral(raw: unknown): ZumpoReferral | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value !== undefined && value !== null) {
      out[key] = value;
    }
  }
  if (typeof out.ctwa_clid !== 'string') {
    const camel = readString(raw, 'ctwaClid');
    if (camel) out.ctwa_clid = camel;
  }
  if ('ads_context_data' in out && !isRecord(out.ads_context_data)) {
    delete out.ads_context_data;
  }
  return Object.keys(out).length > 0 ? (out as ZumpoReferral) : undefined;
}

function parseInteractiveType(value: unknown): ZumpoInteractiveType | undefined {
  if (typeof value === 'string' && INTERACTIVE_TYPES.has(value)) {
    return value as ZumpoInteractiveType;
  }
  return undefined;
}

function parseFlowResponseData(jsonStr: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(jsonStr);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function parseWebhookMetadata(
  payload: Record<string, unknown>,
  msg: Record<string, unknown>,
): ZumpoWebhookMetadata | undefined {
  const payloadMeta = isRecord(payload.metadata) ? payload.metadata : undefined;
  const msgMeta = msg !== payload && isRecord(msg.metadata) ? msg.metadata : undefined;
  const merged: Record<string, unknown> = {
    ...(payloadMeta ?? {}),
    ...(msgMeta ?? {}),
  };

  const interactiveSource = isRecord(merged.interactive)
    ? merged.interactive
    : isRecord(msg.interactive)
      ? msg.interactive
      : isRecord(payload.interactive)
        ? payload.interactive
        : undefined;

  let interactiveType = parseInteractiveType(merged.interactiveType);
  let interactiveId = readString(merged, 'interactiveId');
  let flowResponseJson = readString(merged, 'flowResponseJson');

  if (interactiveSource) {
    interactiveType ??= parseInteractiveType(interactiveSource.type);
    if (interactiveType === 'button_reply' && isRecord(interactiveSource.button_reply)) {
      interactiveId ??= readString(interactiveSource.button_reply, 'id');
    } else if (interactiveType === 'list_reply' && isRecord(interactiveSource.list_reply)) {
      interactiveId ??= readString(interactiveSource.list_reply, 'id');
    } else if (interactiveType === 'nfm_reply' && isRecord(interactiveSource.nfm_reply)) {
      flowResponseJson ??= readString(interactiveSource.nfm_reply, 'response_json', 'responseJson');
    }
  }

  const quickReplyPayload = readString(merged, 'quickReplyPayload');
  const postbackPayload = readString(merged, 'postbackPayload');
  const postbackTitle = readString(merged, 'postbackTitle');
  const callbackData = readString(merged, 'callbackData');
  const buttonPayload = readString(merged, 'buttonPayload');
  const quotedMessageId =
    readString(merged, 'quotedMessageId') ??
    readString(msg, 'quotedMessageId') ??
    readString(payload, 'quotedMessageId');
  const referral = parseReferral(merged.referral ?? msg.referral ?? payload.referral);

  let flowResponseData: Record<string, unknown> | undefined = isRecord(merged.flowResponseData)
    ? merged.flowResponseData
    : undefined;
  if (flowResponseData === undefined && flowResponseJson !== undefined) {
    flowResponseData = parseFlowResponseData(flowResponseJson);
  }

  const out: Record<string, unknown> = { ...merged };
  if (interactiveType !== undefined) out.interactiveType = interactiveType;
  else delete out.interactiveType;

  if (interactiveId !== undefined) out.interactiveId = interactiveId;
  if (quickReplyPayload !== undefined) out.quickReplyPayload = quickReplyPayload;
  if (postbackPayload !== undefined) out.postbackPayload = postbackPayload;
  if (postbackTitle !== undefined) out.postbackTitle = postbackTitle;
  if (callbackData !== undefined) out.callbackData = callbackData;
  if (buttonPayload !== undefined) out.buttonPayload = buttonPayload;
  if (flowResponseJson !== undefined) out.flowResponseJson = flowResponseJson;
  if (flowResponseData !== undefined) out.flowResponseData = flowResponseData;
  else delete out.flowResponseData;
  if (quotedMessageId !== undefined) out.quotedMessageId = quotedMessageId;
  if (referral !== undefined) out.referral = referral;
  else delete out.referral;

  return Object.keys(out).length > 0 ? (out as ZumpoWebhookMetadata) : undefined;
}

function extractRawMessage(
  payload: Record<string, unknown>,
  options?: { readonly edited?: boolean },
): ZumpoRawMessage | null {
  const conv = isRecord(payload.conversation) ? payload.conversation : {};
  const acc = isRecord(payload.account) ? payload.account : {};
  const msg = isRecord(payload.message) ? payload.message : payload;
  const payloadSender = isRecord(payload.sender) ? payload.sender : undefined;
  const msgSender = msg !== payload && isRecord(msg.sender) ? msg.sender : undefined;
  const senderRec: Record<string, unknown> = {
    ...(payloadSender ?? {}),
    ...(msgSender ?? {}),
  };

  const accountId =
    readString(acc, 'id', '_id', 'accountId') ??
    readString(msg, 'accountId') ??
    readString(payload, 'accountId');
  const conversationId =
    readString(conv, 'id', '_id', 'platformConversationId') ??
    readString(msg, 'conversationId') ??
    readString(payload, 'conversationId');
  if (!accountId || !conversationId) return null;

  const platform =
    readString(acc, 'platform') ??
    readString(conv, 'platform') ??
    readString(msg, 'platform') ??
    readString(payload, 'platform') ??
    'unknown';
  const id =
    readString(msg, 'id', 'platformMessageId', 'providerMessageId') ??
    readString(payload, 'platformMessageId', 'id') ??
    `${conversationId}:${Date.now()}`;
  const text = readString(msg, 'text', 'message', 'content') ?? '';
  const fallbackSenderId =
    readString(msg, 'senderPlatformId', 'senderId') ??
    readString(payload, 'senderPlatformId', 'senderId') ??
    'unknown';
  const fallbackSenderName =
    readString(msg, 'senderDisplayName', 'senderName') ??
    readString(payload, 'senderDisplayName', 'senderName');
  const sender = parseSender(senderRec, fallbackSenderId, fallbackSenderName);
  const senderName = sender.name ?? sender.username;
  const timestamp =
    readString(msg, 'sentAt', 'timestamp', 'createdAt', 'occurredAt') ??
    readString(payload, 'occurredAt', 'timestamp', 'createdAt') ??
    new Date().toISOString();
  const attachments = parseAttachments(msg.attachments ?? payload.attachments);
  const metadata = parseWebhookMetadata(payload, msg);

  return {
    id,
    platform,
    accountId,
    conversationId,
    text,
    senderId: sender.id,
    ...(senderName ? { senderName } : {}),
    sender,
    timestamp,
    isMe: msg.direction === 'outgoing',
    ...(options?.edited ? { edited: true } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(metadata ? { metadata } : {}),
  };
}

function extractRawComment(payload: Record<string, unknown>): ZumpoRawMessage | null {
  const acc = isRecord(payload.account) ? payload.account : {};
  const commentRec = isRecord(payload.comment) ? payload.comment : payload;
  const postRec = isRecord(payload.post) ? payload.post : {};

  const accountId =
    readString(acc, 'id', '_id', 'accountId') ??
    readString(commentRec, 'accountId') ??
    readString(payload, 'accountId');
  const postId =
    readString(commentRec, 'postId', 'platformPostId') ??
    readString(postRec, 'id', 'platformPostId') ??
    readString(payload, 'postId', 'platformPostId');
  const commentId =
    readString(commentRec, 'id', 'commentId', 'platformCommentId') ??
    readString(payload, 'commentId', 'platformCommentId');

  if (!accountId || (!postId && !commentId)) return null;

  const platform =
    readString(acc, 'platform') ??
    readString(commentRec, 'platform') ??
    readString(payload, 'platform') ??
    'unknown';
  const parentCommentId =
    readString(commentRec, 'parentCommentId', 'parentId') ??
    readString(payload, 'parentCommentId', 'parentId');
  const conversationId =
    readString(payload, 'conversationId') ??
    (postId ? `comment:${postId}` : `comment:${commentId!}`);
  const id = commentId ?? `${postId}:${Date.now()}`;
  const text =
    readString(commentRec, 'text', 'message', 'content') ??
    readString(payload, 'text', 'message', 'content') ??
    '';

  const senderRec: Record<string, unknown> = {
    ...(isRecord(payload.author) ? payload.author : {}),
    ...(isRecord(payload.sender) ? payload.sender : {}),
    ...(commentRec !== payload && isRecord(commentRec.author) ? commentRec.author : {}),
    ...(commentRec !== payload && isRecord(commentRec.sender) ? commentRec.sender : {}),
  };
  const fallbackSenderId =
    readString(commentRec, 'senderPlatformId', 'senderId', 'authorId') ??
    readString(payload, 'senderPlatformId', 'senderId', 'authorId') ??
    'unknown';
  const fallbackSenderName =
    readString(commentRec, 'senderDisplayName', 'senderName', 'authorName') ??
    readString(payload, 'senderDisplayName', 'senderName', 'authorName');
  const sender = parseSender(senderRec, fallbackSenderId, fallbackSenderName);
  const senderName = sender.name ?? sender.username;

  const timestamp =
    readString(commentRec, 'createdAt', 'occurredAt', 'timestamp') ??
    readString(payload, 'occurredAt', 'timestamp', 'createdAt') ??
    new Date().toISOString();
  const baseMetadata = parseWebhookMetadata(payload, commentRec) ?? {};
  const metadata: ZumpoWebhookMetadata = {
    ...baseMetadata,
    kind: 'comment',
    ...(postId ? { postId } : {}),
    ...(commentId ? { commentId } : {}),
    ...(parentCommentId ? { parentCommentId } : {}),
  };

  return {
    id,
    platform,
    accountId,
    conversationId,
    text,
    senderId: sender.id,
    ...(senderName ? { senderName } : {}),
    sender,
    timestamp,
    isMe: false,
    metadata,
  };
}

function extractReactionEvent(
  adapter: ZumpoChatAdapter,
  payload: Record<string, unknown>,
): ChatReactionEvent | null {
  const reaction = isRecord(payload.reaction) ? payload.reaction : payload;
  const acc = isRecord(payload.account) ? payload.account : {};
  const conv = isRecord(payload.conversation) ? payload.conversation : {};

  const accountId =
    readString(acc, 'id', '_id', 'accountId') ?? readString(payload, 'accountId');
  const conversationId =
    readString(conv, 'id', '_id', 'platformConversationId') ??
    readString(reaction, 'conversationId') ??
    readString(payload, 'conversationId');
  const messageId =
    readString(reaction, 'platformMessageId', 'messageId', 'targetMessageId', 'id') ??
    readString(payload, 'platformMessageId', 'messageId');

  if (!accountId || !conversationId || !messageId) return null;

  const platform =
    readString(acc, 'platform') ??
    readString(conv, 'platform') ??
    readString(reaction, 'platform') ??
    readString(payload, 'platform') ??
    'unknown';
  const emoji = readString(reaction, 'emoji') ?? readString(payload, 'emoji') ?? '';
  const action = readString(reaction, 'action') ?? readString(payload, 'action');
  const added =
    typeof reaction.added === 'boolean'
      ? reaction.added
      : typeof payload.added === 'boolean'
        ? payload.added
        : action !== 'removed' && action !== 'remove';

  const senderRec: Record<string, unknown> = {
    ...(isRecord(payload.sender) ? payload.sender : {}),
    ...(reaction !== payload && isRecord(reaction.sender) ? reaction.sender : {}),
  };
  const fallbackSenderId =
    readString(reaction, 'senderPlatformId', 'senderId') ??
    readString(payload, 'senderPlatformId', 'senderId') ??
    'unknown';
  const sender = parseSender(senderRec, fallbackSenderId);
  const isMe = reaction.fromMe === true;
  const user: ChatAuthor = {
    userId: sender.id,
    userName: sender.username ?? sender.name ?? sender.id,
    fullName: sender.name ?? sender.username ?? sender.id,
    isBot: isMe,
    isMe,
  };

  return {
    adapter,
    threadId: adapter.encodeThreadId({ platform, accountId, conversationId }),
    messageId,
    emoji,
    added,
    user,
    raw: payload,
  };
}

function extractOutboundMessageId(raw: unknown, conversationId: string): string {
  if (isRecord(raw)) {
    const top = readString(raw, 'id', 'messageId', 'platformMessageId');
    if (top) return top;
    if (isRecord(raw.data)) {
      const nested = readString(raw.data, 'messageId', 'id', 'platformMessageId');
      if (nested) return nested;
    }
  }
  return `${conversationId}:${Date.now()}`;
}

export class ZumpoChatAdapter {
  readonly name = 'zumpo';
  readonly userName: string;
  private readonly client: ZumpoClient;
  private readonly webhookSecret: string;
  private readonly signatureFormat: 'auto' | 'zumpo' | 'zernio';
  private readonly toleranceSeconds: number | undefined;
  private readonly onComment: ZumpoAdapterOptions['onComment'];
  private chat: ChatInstanceLike | undefined;

  constructor(options: ZumpoAdapterOptions = {}) {
    const env = typeof process !== 'undefined' && process.env ? process.env : {};
    this.userName = options.userName ?? 'zumpo-bot';
    this.webhookSecret = (options.webhookSecret ?? env.ZUMPO_WEBHOOK_SECRET ?? '').trim();
    this.signatureFormat = options.signatureFormat ?? 'auto';
    this.toleranceSeconds = options.toleranceSeconds;
    this.onComment = options.onComment;
    this.client = new ZumpoClient({
      ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
      ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
      ...(options.mode !== undefined ? { mode: options.mode } : {}),
      ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
    });
  }

  async initialize(chat: ChatInstanceLike): Promise<void> {
    this.chat = chat;
  }

  encodeThreadId(data: ZumpoThreadId): string {
    return [
      THREAD_PREFIX,
      encodeURIComponent(data.platform),
      encodeURIComponent(data.accountId),
      encodeURIComponent(data.conversationId),
    ].join(':');
  }

  decodeThreadId(threadId: string): ZumpoThreadId {
    const parts = threadId.split(':');
    if (parts.length !== 4 || parts[0] !== THREAD_PREFIX) {
      throw new Error(`Invalid Zumpo thread ID: '${threadId}'.`);
    }
    const platform = decodeURIComponent(parts[1]!);
    const accountId = decodeURIComponent(parts[2]!);
    const conversationId = decodeURIComponent(parts[3]!);
    if (!platform || !accountId || !conversationId) {
      throw new Error(`Invalid Zumpo thread ID: '${threadId}'.`);
    }
    return { platform, accountId, conversationId };
  }

  channelIdFromThreadId(threadId: string): string {
    const decoded = this.decodeThreadId(threadId);
    return `${THREAD_PREFIX}:${encodeURIComponent(decoded.platform)}:${encodeURIComponent(decoded.accountId)}`;
  }

  isDM(): boolean {
    return true;
  }

  renderFormatted(content: string): string {
    return content;
  }

  parseMessage(raw: ZumpoRawMessage): ChatMessage<ZumpoRawMessage> {
    const threadId = this.encodeThreadId({
      platform: raw.platform,
      accountId: raw.accountId,
      conversationId: raw.conversationId,
    });
    const isMe = raw.isMe === true;
    const author: ChatAuthor = {
      userId: raw.senderId,
      userName: raw.sender?.username ?? raw.senderName ?? raw.senderId,
      fullName: raw.senderName ?? raw.sender?.name ?? raw.sender?.username ?? raw.senderId,
      isBot: isMe,
      isMe,
    };
    const dateSent = new Date(raw.timestamp);
    return {
      id: raw.id,
      threadId,
      text: raw.text,
      formatted: raw.text,
      author,
      metadata: {
        dateSent: Number.isNaN(dateSent.getTime()) ? new Date() : dateSent,
        edited: raw.edited === true,
      },
      attachments: raw.attachments ?? [],
      raw,
    };
  }

  async handleWebhook(request: Request, options?: ChatWebhookOptions): Promise<Response> {
    if (this.webhookSecret === '') {
      return new Response(
        JSON.stringify({ error: 'webhook_secret_not_configured' }),
        { status: 500, headers: { 'content-type': 'application/json' } },
      );
    }

    const rawBody = await request.text();
    const headers = headersToRecord(request.headers);

    let eventType: string;
    let payload: unknown;

    try {
      const hasZumpoSig = typeof headers['x-zumpo-signature'] === 'string';
      const hasZernioSig = typeof headers['x-zernio-signature'] === 'string';

      if (
        this.signatureFormat === 'zumpo' ||
        (this.signatureFormat === 'auto' && hasZumpoSig)
      ) {
        const verified = constructWebhookEvent({
          rawBody,
          headers,
          secret: this.webhookSecret,
          ...(this.toleranceSeconds !== undefined
            ? { toleranceSeconds: this.toleranceSeconds }
            : {}),
        });
        eventType = verified.type;
        payload = verified.data;
      } else if (
        this.signatureFormat === 'zernio' ||
        (this.signatureFormat === 'auto' && hasZernioSig)
      ) {
        const sig = headers['x-zernio-signature'] ?? '';
        if (!verifyHexHmac(this.webhookSecret, rawBody, sig)) {
          throw new ZumpoSignatureError('Invalid X-Zernio-Signature header.');
        }
        const parsed = JSON.parse(rawBody) as Record<string, unknown>;
        eventType =
          readString(parsed, 'event', 'type') ?? headers['x-zernio-event'] ?? 'unknown';
        payload = isRecord(parsed.data) ? parsed.data : parsed;
      } else {
        throw new ZumpoSignatureError('Missing webhook signature header.');
      }
    } catch {
      return new Response(JSON.stringify({ error: 'invalid_signature' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (eventType === 'message.received' || eventType === 'message.edited') {
      const rawMsg = isRecord(payload)
        ? extractRawMessage(payload, { edited: eventType === 'message.edited' })
        : null;
      if (rawMsg !== null && this.chat !== undefined) {
        const chatMsg = this.parseMessage(rawMsg);
        const task = Promise.resolve(
          this.chat.processMessage(this, chatMsg.threadId, chatMsg, options),
        );
        if (options?.waitUntil) options.waitUntil(task);
        else await task;
      }
    } else if (eventType === 'reaction.received') {
      const reactionEvent = isRecord(payload) ? extractReactionEvent(this, payload) : null;
      if (reactionEvent !== null && this.chat?.processReaction !== undefined) {
        const task = Promise.resolve(this.chat.processReaction(reactionEvent, options));
        if (options?.waitUntil) options.waitUntil(task);
        else await task;
      }
    } else if (eventType === 'comment.received') {
      const rawComment = isRecord(payload) ? extractRawComment(payload) : null;
      if (rawComment !== null) {
        const chatMsg = this.parseMessage(rawComment);
        if (this.onComment !== undefined) {
          const task = Promise.resolve(this.onComment(chatMsg, this));
          if (options?.waitUntil) options.waitUntil(task);
          else await task;
        } else if (this.chat !== undefined) {
          const task = Promise.resolve(
            this.chat.processMessage(this, chatMsg.threadId, chatMsg, options),
          );
          if (options?.waitUntil) options.waitUntil(task);
          else await task;
        }
      }
    }

    return new Response(JSON.stringify({ ok: true, event: eventType }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }

  async postMessage(
    threadId: string,
    message: ChatPostableMessage,
  ): Promise<ChatRawMessageResult> {
    const { accountId, conversationId } = this.decodeThreadId(threadId);
    const text = extractText(message);
    const raw = await this.client.inbox.sendInboxMessage<Record<string, unknown>>({
      path: { conversationId },
      body: { accountId, message: text },
    });
    const id = extractOutboundMessageId(raw, conversationId);
    return { id, threadId, raw };
  }

  async reply(
    threadId: string,
    replyToMessageId: string,
    message: ChatPostableMessage,
  ): Promise<ChatRawMessageResult> {
    const { accountId, conversationId } = this.decodeThreadId(threadId);
    const text = extractText(message);
    const raw = await this.client.inbox.sendInboxMessage<Record<string, unknown>>({
      path: { conversationId },
      body: {
        accountId,
        message: text,
        replyTo: replyToMessageId,
      },
    });
    const id = extractOutboundMessageId(raw, conversationId);
    return { id, threadId, raw };
  }

  async sendWithReplyMarkup(
    threadId: string,
    message: ChatPostableMessage,
    replyMarkup: ZumpoReplyMarkup,
    extra?: ZumpoSendMessageExtra,
  ): Promise<ChatRawMessageResult> {
    const { accountId, conversationId } = this.decodeThreadId(threadId);
    const text = extractText(message);
    const body: OperationRequestBodies['sendInboxMessage'] = {
      accountId,
      message: text,
      replyMarkup: {
        type: replyMarkup.type,
        keyboard: replyMarkup.keyboard.map((row) =>
          row.map((btn) => ({
            text: btn.text,
            ...(btn.callbackData !== undefined ? { callbackData: btn.callbackData } : {}),
            ...(btn.url !== undefined ? { url: btn.url } : {}),
          })),
        ),
        ...(replyMarkup.oneTime !== undefined ? { oneTime: replyMarkup.oneTime } : {}),
      },
      ...(extra?.replyTo !== undefined ? { replyTo: extra.replyTo } : {}),
    };
    const raw = await this.client.inbox.sendInboxMessage<Record<string, unknown>>({
      path: { conversationId },
      body,
    });
    const id = extractOutboundMessageId(raw, conversationId);
    return { id, threadId, raw };
  }

  async sendPrivateReplyToComment(
    postId: string,
    commentId: string,
    accountId: string,
    message: ChatPostableMessage,
    options?: ZumpoPrivateReplyOptions,
  ): Promise<ZumpoPrivateReplyResult> {
    const text = extractText(message);
    const body: OperationRequestBodies['sendPrivateReplyToComment'] = {
      accountId,
      message: text,
      ...(options?.buttons !== undefined
        ? {
            buttons: options.buttons.map((btn) => ({
              type: btn.type,
              title: btn.title,
              ...(btn.payload !== undefined ? { payload: btn.payload } : {}),
              ...(btn.phone !== undefined ? { phone: btn.phone } : {}),
              ...(btn.url !== undefined ? { url: btn.url } : {}),
            })),
          }
        : {}),
      ...(options?.quickReplies !== undefined
        ? {
            quickReplies: options.quickReplies.map((qr) => ({
              title: qr.title,
              payload: qr.payload,
              ...(qr.imageUrl !== undefined ? { imageUrl: qr.imageUrl } : {}),
            })),
          }
        : {}),
    };
    return this.client.inbox.sendPrivateReplyToComment<ZumpoPrivateReplyResult>({
      path: { postId, commentId },
      body,
    });
  }

  async replyToComment(
    postId: string,
    accountId: string,
    message: ChatPostableMessage,
    commentId?: string,
  ): Promise<Record<string, unknown>> {
    const text = extractText(message);
    return this.client.inbox.replyToInboxPost<Record<string, unknown>>({
      path: { postId },
      body: {
        accountId,
        message: text,
        ...(commentId !== undefined ? { commentId } : {}),
      },
    });
  }

  async editMessage(
    threadId: string,
    messageId: string,
    message: ChatPostableMessage,
  ): Promise<ChatRawMessageResult> {
    const { accountId, conversationId } = this.decodeThreadId(threadId);
    const text = extractText(message);
    const raw = await this.client.inbox.editInboxMessage<Record<string, unknown>>({
      path: { conversationId, messageId },
      body: { accountId, text },
    });
    return { id: messageId, threadId, raw };
  }

  async deleteMessage(threadId: string, messageId: string): Promise<void> {
    const { accountId, conversationId } = this.decodeThreadId(threadId);
    await this.client.inbox.deleteInboxMessage({
      path: { conversationId, messageId },
      query: { accountId },
    });
  }

  async addReaction(threadId: string, messageId: string, emoji: string): Promise<void> {
    const { accountId, conversationId } = this.decodeThreadId(threadId);
    await this.client.inbox.addMessageReaction({
      path: { conversationId, messageId },
      body: { accountId, emoji },
    });
  }

  async removeReaction(threadId: string, messageId: string): Promise<void> {
    const { accountId, conversationId } = this.decodeThreadId(threadId);
    await this.client.inbox.removeMessageReaction({
      path: { conversationId, messageId },
      query: { accountId },
    });
  }

  async startTyping(threadId: string): Promise<void> {
    const { accountId, conversationId } = this.decodeThreadId(threadId);
    await this.client.inbox.sendTypingIndicator({
      path: { conversationId },
      body: { accountId },
    });
  }

  async fetchThread(threadId: string): Promise<ChatThreadInfo> {
    const { accountId, conversationId, platform } = this.decodeThreadId(threadId);
    const raw = await this.client.inbox.getInboxConversation<Record<string, unknown>>({
      path: { conversationId },
      query: { accountId },
    });
    return {
      id: threadId,
      channelId: this.channelIdFromThreadId(threadId),
      ...(isRecord(raw) && readString(raw, 'participantName', 'title')
        ? { channelName: readString(raw, 'participantName', 'title') }
        : {}),
      isDM: true,
      metadata: {
        platform,
        accountId,
        conversationId,
        raw,
      },
    };
  }

  async fetchMessages(
    threadId: string,
    options: ChatFetchMessagesOptions = {},
  ): Promise<ChatFetchMessagesResult<ZumpoRawMessage>> {
    const { accountId, conversationId, platform } = this.decodeThreadId(threadId);
    const raw = await this.client.inbox.getInboxConversationMessages<{
      data?: Record<string, unknown>[];
      messages?: Record<string, unknown>[];
      nextCursor?: string | null;
    }>({
      path: { conversationId },
      query: {
        accountId,
        ...(options.limit !== undefined ? { limit: options.limit } : {}),
        ...(options.cursor !== undefined ? { cursor: options.cursor } : {}),
      },
    });
    const rows = raw.data ?? raw.messages ?? [];
    const messages: ChatMessage<ZumpoRawMessage>[] = [];
    for (const row of rows) {
      const extracted = extractRawMessage({
        ...row,
        accountId,
        conversationId,
        platform,
      });
      if (extracted !== null) messages.push(this.parseMessage(extracted));
    }
    return {
      messages,
      ...(typeof raw.nextCursor === 'string' && raw.nextCursor !== ''
        ? { nextCursor: raw.nextCursor }
        : {}),
    };
  }
}

export function createZumpoAdapter(options?: ZumpoAdapterOptions): ZumpoChatAdapter {
  return new ZumpoChatAdapter(options);
}
