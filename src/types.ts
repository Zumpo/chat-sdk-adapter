/**
 * A static credential value or a sync/async resolver function invoked on every
 * operation without caching.
 */
export type CredentialResolver<T = string> = T | (() => T | Promise<T>);

export interface ZumpoThreadId {
  readonly platform: string;
  readonly accountId: string;
  readonly conversationId: string;
}

export type ZumpoAttachmentType = 'image' | 'file' | 'video' | 'audio';

export interface ZumpoMessageAttachment {
  type: ZumpoAttachmentType;
  url?: string;
  mimeType?: string;
  name?: string;
}

export interface ZumpoReferral {
  readonly ctwa_clid?: string;
  readonly source_id?: string;
  readonly source_type?: string;
  readonly source_url?: string;
  readonly headline?: string;
  readonly body?: string;
  readonly media_type?: string;
  readonly image_url?: string;
  readonly video_url?: string;
  readonly thumbnail_url?: string;
  readonly ad_id?: string;
  readonly ref?: string;
  readonly source?: string;
  readonly type?: string;
  readonly ads_context_data?: Record<string, unknown>;
  readonly [key: string]: unknown;
}

export interface ZumpoInstagramProfile {
  readonly isFollower?: boolean;
  readonly isFollowing?: boolean;
  readonly followerCount?: number;
  readonly isVerified?: boolean;
}

export interface ZumpoMessageSender {
  readonly id: string;
  readonly name?: string;
  readonly username?: string;
  readonly picture?: string;
  readonly phoneNumber?: string;
  readonly instagramProfile?: ZumpoInstagramProfile;
}

export type ZumpoInteractiveType = 'button_reply' | 'list_reply' | 'nfm_reply';

export interface ZumpoWebhookMetadata {
  readonly kind?: 'message' | 'comment';
  readonly postId?: string;
  readonly commentId?: string;
  readonly parentCommentId?: string;
  readonly interactiveType?: ZumpoInteractiveType;
  readonly interactiveId?: string;
  readonly quickReplyPayload?: string;
  readonly postbackPayload?: string;
  readonly postbackTitle?: string;
  readonly callbackData?: string;
  readonly buttonPayload?: string;
  readonly flowResponseJson?: string;
  readonly flowResponseData?: Record<string, unknown>;
  readonly quotedMessageId?: string;
  readonly referral?: ZumpoReferral;
  readonly [key: string]: unknown;
}

export interface ZumpoKeyboardButton {
  readonly text: string;
  readonly callbackData?: string;
  readonly url?: string;
}

export interface ZumpoReplyMarkup {
  readonly type: 'inline_keyboard' | 'reply_keyboard';
  readonly keyboard: readonly (readonly ZumpoKeyboardButton[])[];
  readonly oneTime?: boolean;
}

export interface ZumpoSendMessageExtra {
  readonly replyTo?: string;
}

export interface ZumpoPrivateReplyButton {
  readonly type: 'url' | 'postback' | 'phone';
  readonly title: string;
  readonly payload?: string;
  readonly phone?: string;
  readonly url?: string;
}

export interface ZumpoPrivateReplyQuickReply {
  readonly title: string;
  readonly payload: string;
  readonly imageUrl?: string;
}

export interface ZumpoPrivateReplyOptions {
  readonly buttons?: readonly ZumpoPrivateReplyButton[];
  readonly quickReplies?: readonly ZumpoPrivateReplyQuickReply[];
}

export interface ZumpoPrivateReplyResult {
  readonly commentId: string;
  readonly messageId: string;
  readonly platform: 'instagram' | 'facebook';
  readonly status: string;
}

export interface ZumpoRawMessage {
  readonly id: string;
  readonly platform: string;
  readonly accountId: string;
  readonly conversationId: string;
  readonly text: string;
  readonly senderId: string;
  readonly senderName?: string;
  readonly sender?: ZumpoMessageSender;
  readonly timestamp: string;
  readonly isMe?: boolean;
  readonly edited?: boolean;
  readonly attachments?: readonly ZumpoMessageAttachment[];
  readonly metadata?: ZumpoWebhookMetadata;
}

export interface ChatAuthor {
  userId: string;
  userName: string;
  fullName: string;
  isBot: boolean | 'unknown';
  isMe: boolean;
}

export interface ChatFormattedTextNode {
  type: 'text';
  value: string;
}

export interface ChatFormattedParagraphNode {
  type: 'paragraph';
  children: ChatFormattedTextNode[];
}

export interface ChatFormattedRoot {
  type: 'root';
  children: ChatFormattedParagraphNode[];
}

export interface ChatFormattedNode {
  readonly type?: string;
  readonly value?: string;
  readonly url?: string;
  readonly children?: readonly unknown[];
}

export interface ChatCardLike {
  readonly type: string;
  readonly title?: string;
  readonly subtitle?: string;
  readonly children?: readonly unknown[];
}

export interface ChatLinkPreview {
  url: string;
  title?: string;
  description?: string;
  imageUrl?: string;
  siteName?: string;
}

export interface ChatSerializedMessage {
  _type: 'chat:Message';
  id: string;
  threadId: string;
  text: string;
  formatted: ChatFormattedRoot;
  raw: unknown;
  author: {
    userId: string;
    userName: string;
    fullName: string;
    isBot: boolean | 'unknown';
    isMe: boolean;
  };
  metadata: {
    dateSent: string;
    edited: boolean;
    editedAt?: string;
  };
  attachments: Array<{
    type: ZumpoAttachmentType;
    url?: string;
    name?: string;
    mimeType?: string;
  }>;
}

export interface ChatMessage<TRaw = ZumpoRawMessage> {
  readonly id: string;
  readonly threadId: string;
  text: string;
  formatted: ChatFormattedRoot;
  author: ChatAuthor;
  metadata: {
    dateSent: Date;
    edited: boolean;
  };
  attachments: ZumpoMessageAttachment[];
  links: ChatLinkPreview[];
  readonly subject: Promise<null>;
  raw: TRaw;
  toJSON(): ChatSerializedMessage;
}

export type ChatPostableMessage =
  | string
  | {
      readonly raw?: string;
      readonly markdown?: string;
      readonly text?: string;
    }
  | {
      readonly ast: ChatFormattedNode;
    }
  | {
      readonly card: ChatCardLike;
      readonly fallbackText?: string;
    }
  | ChatCardLike;

export interface ChatEmojiValue {
  readonly name: string;
  toJSON(): string;
  toString(): string;
}

export type ChatEmojiInput = string | ChatEmojiValue;

export interface ChatTypingOptions {
  readonly initiatorUserId?: string;
  readonly messageId?: string;
}

export interface ChatRawMessageResult<TRaw = unknown> {
  id: string;
  threadId: string;
  raw: TRaw;
}

export interface ChatWebhookOptions {
  readonly waitUntil?: (task: Promise<unknown>) => void;
}

export interface ChatFetchMessagesOptions {
  readonly limit?: number;
  readonly cursor?: string;
  readonly direction?: 'forward' | 'backward';
}

export interface ChatFetchMessagesResult<TRaw = ZumpoRawMessage> {
  messages: ChatMessage<TRaw>[];
  nextCursor?: string;
}

export interface ChatThreadInfo {
  id: string;
  channelId: string;
  channelName?: string;
  isDM: boolean;
  metadata: Record<string, unknown>;
}

export interface ChatReactionEvent {
  readonly adapter?: unknown;
  readonly threadId: string;
  readonly messageId: string;
  readonly emoji: ChatEmojiInput;
  readonly rawEmoji: string;
  readonly added: boolean;
  readonly user: ChatAuthor;
  readonly raw: unknown;
}

export interface ChatInstanceLike {
  processMessage(
    adapter: unknown,
    threadId: string,
    message: ChatMessage<ZumpoRawMessage> | (() => Promise<ChatMessage<ZumpoRawMessage>>),
    options?: ChatWebhookOptions,
  ): void | Promise<void>;
  processReaction?(
    event: ChatReactionEvent,
    options?: ChatWebhookOptions,
  ): void | Promise<void>;
}
