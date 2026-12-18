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
  ChatCardLike,
  ChatEmojiInput,
  ChatFetchMessagesOptions,
  ChatFetchMessagesResult,
  ChatFormattedNode,
  ChatFormattedRoot,
  ChatInstanceLike,
  ChatMessage,
  ChatPostableMessage,
  ChatRawMessageResult,
  ChatReactionEvent,
  ChatSerializedMessage,
  ChatThreadInfo,
  ChatTypingOptions,
  ChatWebhookOptions,
  CredentialResolver,
  ZumpoAttachmentType,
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
  /**
   * Zumpo API key (`sk_...`) or a sync/async resolver invoked on every outbound
   * API call without caching. Defaults to reading `process.env.ZUMPO_API_KEY`
   * dynamically on each call.
   */
  readonly apiKey?: CredentialResolver<string>;
  /**
   * Webhook signing secret, rotation array of active secrets, or a sync/async
   * resolver invoked on every `handleWebhook()` call without caching. Defaults
   * to reading `process.env.ZUMPO_WEBHOOK_SECRET` dynamically on each call.
   */
  readonly webhookSecret?: CredentialResolver<string | readonly string[]>;
  /** Bot display name for Chat SDK. Defaults to `'zumpo-bot'`. */
  readonly userName?: string;
  /** API base URL override. Defaults to `https://api.zumpo.io/v1`. */
  readonly baseUrl?: string;
  /** Max automatic retries for transient 429/5xx/network errors. Passed to `ZumpoClient`. */
  readonly maxRetries?: number;
  /** Per-attempt request timeout in milliseconds. Passed to `ZumpoClient`. */
  readonly timeoutMs?: number;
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

const ATTACHMENT_TYPES: ReadonlySet<string> = new Set<ZumpoAttachmentType>([
  'image',
  'file',
  'video',
  'audio',
]);

const BLOCK_MDAST_TYPES: ReadonlySet<string> = new Set([
  'root',
  'blockquote',
  'list',
]);

function normalizeAttachmentType(raw: string | undefined): ZumpoAttachmentType {
  if (raw && ATTACHMENT_TYPES.has(raw)) {
    return raw as ZumpoAttachmentType;
  }
  return 'file';
}

function renderMdastNode(node: unknown): string {
  if (typeof node === 'string') return node;
  if (!isRecord(node)) return '';
  const type = typeof node.type === 'string' ? node.type : '';
  if (type === 'break') return '\n';
  if (
    (type === 'text' || type === 'inlineCode' || type === 'code' || type === 'html') &&
    typeof node.value === 'string'
  ) {
    return node.value;
  }
  if (Array.isArray(node.children)) {
    const rendered = node.children.map((child) => renderMdastNode(child)).filter((part) => part.length > 0);
    if (BLOCK_MDAST_TYPES.has(type)) {
      return rendered.join('\n\n');
    }
    if (type === 'listItem') {
      return rendered.join('\n');
    }
    const joined = rendered.join('');
    if (type === 'link' && joined === '' && typeof node.url === 'string') {
      return node.url;
    }
    return joined;
  }
  if (typeof node.value === 'string') return node.value;
  return '';
}

function renderCardFallback(card: ChatCardLike): string {
  const parts: string[] = [];
  if (typeof card.title === 'string' && card.title.length > 0) parts.push(card.title);
  if (typeof card.subtitle === 'string' && card.subtitle.length > 0) parts.push(card.subtitle);
  if (Array.isArray(card.children)) {
    for (const child of card.children) {
      if (typeof child === 'string' && child.length > 0) {
        parts.push(child);
      } else if (isRecord(child)) {
        const content = readString(child, 'content', 'text', 'label', 'title');
        if (content) parts.push(content);
        else if (Array.isArray(child.children)) {
          const nested = renderCardFallback(child as unknown as ChatCardLike);
          if (nested.length > 0) parts.push(nested);
        }
      }
    }
  }
  return parts.join('\n');
}

function extractText(message: ChatPostableMessage): string {
  if (typeof message === 'string') return message;
  if ('text' in message && typeof message.text === 'string') return message.text;
  if ('markdown' in message && typeof message.markdown === 'string') return message.markdown;
  if ('raw' in message && typeof message.raw === 'string') return message.raw;
  if ('ast' in message && message.ast !== undefined) return renderMdastNode(message.ast);
  if ('fallbackText' in message && typeof message.fallbackText === 'string') {
    return message.fallbackText;
  }
  if ('card' in message && message.card !== undefined) {
    return renderCardFallback(message.card);
  }
  if ('type' in message && typeof message.type === 'string') {
    return renderCardFallback(message);
  }
  return '';
}

function resolveEmoji(emoji: ChatEmojiInput): string {
  return typeof emoji === 'string' ? emoji : emoji.name;
}

class WebhookSecretConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WebhookSecretConfigError';
  }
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
    const type = normalizeAttachmentType(readString(item, 'type'));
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
    rawEmoji: emoji,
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
  private readonly apiKeySource: CredentialResolver<string> | undefined;
  private readonly webhookSecretSource:
    | CredentialResolver<string | readonly string[]>
    | undefined;
  private readonly baseUrl: string | undefined;
  private readonly maxRetries: number | undefined;
  private readonly timeoutMs: number | undefined;
  private readonly fetchImpl: FetchLike | undefined;
  private readonly signatureFormat: 'auto' | 'zumpo' | 'zernio';
  private readonly toleranceSeconds: number | undefined;
  private readonly onComment: ZumpoAdapterOptions['onComment'];
  private chat: ChatInstanceLike | undefined;

  constructor(options: ZumpoAdapterOptions = {}) {
    this.userName = options.userName ?? 'zumpo-bot';
    // Credentials are stored as raw sources and resolved on EVERY call so
    // rotating secrets in env, Secrets Manager, Vault, or Vercel Connect takes
    // effect immediately without stale token caching.
    this.apiKeySource = options.apiKey;
    this.webhookSecretSource = options.webhookSecret;
    this.baseUrl = options.baseUrl;
    this.maxRetries = options.maxRetries;
    this.timeoutMs = options.timeoutMs;
    this.fetchImpl = options.fetch;
    this.signatureFormat = options.signatureFormat ?? 'auto';
    this.toleranceSeconds = options.toleranceSeconds;
    this.onComment = options.onComment;
  }

  private async resolveApiKey(): Promise<string> {
    let raw: unknown;
    if (this.apiKeySource === undefined) {
      raw =
        typeof process !== 'undefined' && process.env
          ? process.env.ZUMPO_API_KEY
          : undefined;
    } else if (typeof this.apiKeySource === 'function') {
      raw = await this.apiKeySource();
    } else {
      raw = this.apiKeySource;
    }

    if (typeof raw !== 'string' || raw.trim() === '') {
      throw new Error(
        'Zumpo API key is missing or empty. Provide a non-empty apiKey or set ZUMPO_API_KEY.',
      );
    }
    return raw.trim();
  }

  private async createClient(): Promise<ZumpoClient> {
    const apiKey = await this.resolveApiKey();
    return new ZumpoClient({
      apiKey,
      ...(this.baseUrl !== undefined ? { baseUrl: this.baseUrl } : {}),
      ...(this.maxRetries !== undefined ? { maxRetries: this.maxRetries } : {}),
      ...(this.timeoutMs !== undefined ? { timeoutMs: this.timeoutMs } : {}),
      ...(this.fetchImpl !== undefined ? { fetch: this.fetchImpl } : {}),
    });
  }

  private async resolveWebhookSecrets(): Promise<string[]> {
    let raw: unknown;
    if (this.webhookSecretSource === undefined) {
      raw =
        typeof process !== 'undefined' && process.env
          ? process.env.ZUMPO_WEBHOOK_SECRET
          : undefined;
    } else if (typeof this.webhookSecretSource === 'function') {
      raw = await this.webhookSecretSource();
    } else {
      raw = this.webhookSecretSource;
    }

    if (raw === undefined || raw === null) {
      throw new WebhookSecretConfigError(
        'Zumpo webhook secret is missing or empty. Provide a non-empty webhookSecret or set ZUMPO_WEBHOOK_SECRET.',
      );
    }

    const candidates = Array.isArray(raw) ? raw : [raw];
    const secrets: string[] = [];
    for (const candidate of candidates) {
      if (typeof candidate !== 'string') {
        throw new WebhookSecretConfigError(
          'Zumpo webhook secret must resolve to a non-empty string or array of strings.',
        );
      }
      const trimmed = candidate.trim();
      if (trimmed !== '') {
        secrets.push(trimmed);
      }
    }

    if (secrets.length === 0) {
      throw new WebhookSecretConfigError(
        'Zumpo webhook secret is missing or empty. Provide a non-empty webhookSecret or set ZUMPO_WEBHOOK_SECRET.',
      );
    }
    return secrets;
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

  isDM(_threadId?: string): boolean {
    return true;
  }

  renderFormatted(content: ChatFormattedNode | string): string {
    if (typeof content === 'string') return content;
    return renderMdastNode(content);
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
    const parsedDate = new Date(raw.timestamp);
    const dateSent = Number.isNaN(parsedDate.getTime()) ? new Date() : parsedDate;
    const edited = raw.edited === true;
    const formatted: ChatFormattedRoot =
      raw.text.length > 0
        ? {
            type: 'root',
            children: [
              {
                type: 'paragraph',
                children: [{ type: 'text', value: raw.text }],
              },
            ],
          }
        : { type: 'root', children: [] };
    const attachments: ZumpoMessageAttachment[] = (raw.attachments ?? []).map((att) => ({
      type: normalizeAttachmentType(att.type),
      ...(att.url !== undefined ? { url: att.url } : {}),
      ...(att.mimeType !== undefined ? { mimeType: att.mimeType } : {}),
      ...(att.name !== undefined ? { name: att.name } : {}),
    }));

    return {
      id: raw.id,
      threadId,
      text: raw.text,
      formatted,
      author,
      metadata: {
        dateSent,
        edited,
      },
      attachments,
      links: [],
      subject: Promise.resolve(null),
      raw,
      toJSON(): ChatSerializedMessage {
        return {
          _type: 'chat:Message',
          id: raw.id,
          threadId,
          text: raw.text,
          formatted,
          raw,
          author: {
            userId: author.userId,
            userName: author.userName,
            fullName: author.fullName,
            isBot: author.isBot,
            isMe: author.isMe,
          },
          metadata: {
            dateSent: dateSent.toISOString(),
            edited,
          },
          attachments: attachments.map((att) => ({
            type: att.type,
            ...(att.url !== undefined ? { url: att.url } : {}),
            ...(att.name !== undefined ? { name: att.name } : {}),
            ...(att.mimeType !== undefined ? { mimeType: att.mimeType } : {}),
          })),
        };
      },
    };
  }

  async handleWebhook(request: Request, options?: ChatWebhookOptions): Promise<Response> {
    let secrets: string[];
    try {
      secrets = await this.resolveWebhookSecrets();
    } catch (err) {
      if (err instanceof WebhookSecretConfigError) {
        return new Response(
          JSON.stringify({
            error: 'webhook_secret_not_configured',
            message: err.message,
          }),
          { status: 500, headers: { 'content-type': 'application/json' } },
        );
      }
      // Never echo resolver error messages in HTTP responses: callers may wrap
      // secret values or vault paths inside thrown errors.
      return new Response(
        JSON.stringify({
          error: 'webhook_secret_resolution_failed',
          message: 'Failed to resolve Zumpo webhook secret.',
        }),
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
        let verified: ReturnType<typeof constructWebhookEvent> | undefined;
        let lastError: unknown;
        for (const secret of secrets) {
          try {
            verified = constructWebhookEvent({
              rawBody,
              headers,
              secret,
              ...(this.toleranceSeconds !== undefined
                ? { toleranceSeconds: this.toleranceSeconds }
                : {}),
            });
            break;
          } catch (err) {
            lastError = err;
          }
        }
        if (verified === undefined) {
          throw lastError ?? new ZumpoSignatureError('Invalid X-Zumpo-Signature header.');
        }
        eventType = verified.type;
        payload = verified.data;
      } else if (
        this.signatureFormat === 'zernio' ||
        (this.signatureFormat === 'auto' && hasZernioSig)
      ) {
        const sig = headers['x-zernio-signature'] ?? '';
        const matched = secrets.some((secret) => verifyHexHmac(secret, rawBody, sig));
        if (!matched) {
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
    const client = await this.createClient();
    const raw = await client.inbox.sendInboxMessage<Record<string, unknown>>({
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
    const client = await this.createClient();
    const raw = await client.inbox.sendInboxMessage<Record<string, unknown>>({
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
    const client = await this.createClient();
    const raw = await client.inbox.sendInboxMessage<Record<string, unknown>>({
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
    const client = await this.createClient();
    return client.inbox.sendPrivateReplyToComment<ZumpoPrivateReplyResult>({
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
    const client = await this.createClient();
    return client.inbox.replyToInboxPost<Record<string, unknown>>({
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
    const client = await this.createClient();
    const raw = await client.inbox.editInboxMessage<Record<string, unknown>>({
      path: { conversationId, messageId },
      body: { accountId, text },
    });
    return { id: messageId, threadId, raw };
  }

  async deleteMessage(threadId: string, messageId: string): Promise<void> {
    const { accountId, conversationId } = this.decodeThreadId(threadId);
    const client = await this.createClient();
    await client.inbox.deleteInboxMessage({
      path: { conversationId, messageId },
      query: { accountId },
    });
  }

  async addReaction(
    threadId: string,
    messageId: string,
    emoji: ChatEmojiInput,
  ): Promise<void> {
    const { accountId, conversationId } = this.decodeThreadId(threadId);
    const client = await this.createClient();
    await client.inbox.addMessageReaction({
      path: { conversationId, messageId },
      body: { accountId, emoji: resolveEmoji(emoji) },
    });
  }

  async removeReaction(
    threadId: string,
    messageId: string,
    _emoji?: ChatEmojiInput,
  ): Promise<void> {
    const { accountId, conversationId } = this.decodeThreadId(threadId);
    const client = await this.createClient();
    await client.inbox.removeMessageReaction({
      path: { conversationId, messageId },
      query: { accountId },
    });
  }

  async startTyping(
    threadId: string,
    _status?: string,
    _options?: ChatTypingOptions,
  ): Promise<void> {
    const { accountId, conversationId } = this.decodeThreadId(threadId);
    const client = await this.createClient();
    await client.inbox.sendTypingIndicator({
      path: { conversationId },
      body: { accountId },
    });
  }

  async fetchThread(threadId: string): Promise<ChatThreadInfo> {
    const { accountId, conversationId, platform } = this.decodeThreadId(threadId);
    const client = await this.createClient();
    const raw = await client.inbox.getInboxConversation<Record<string, unknown>>({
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
    const client = await this.createClient();
    const raw = await client.inbox.getInboxConversationMessages<{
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
