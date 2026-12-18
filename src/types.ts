export interface ZumpoThreadId {
  readonly platform: string;
  readonly accountId: string;
  readonly conversationId: string;
}

export interface ZumpoMessageAttachment {
  readonly type: string;
  readonly url?: string;
  readonly mimeType?: string;
  readonly name?: string;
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
  readonly userId: string;
  readonly userName: string;
  readonly fullName: string;
  readonly isBot: boolean;
  readonly isMe: boolean;
}

export interface ChatMessage<TRaw = ZumpoRawMessage> {
  readonly id: string;
  readonly threadId: string;
  readonly text: string;
  readonly formatted: string;
  readonly author: ChatAuthor;
  readonly metadata: {
    readonly dateSent: Date;
    readonly edited: boolean;
  };
  readonly attachments: readonly ZumpoMessageAttachment[];
  readonly raw: TRaw;
}

export type ChatPostableMessage =
  | string
  | {
      readonly raw?: string;
      readonly markdown?: string;
      readonly text?: string;
    };

export interface ChatRawMessageResult<TRaw = unknown> {
  readonly id: string;
  readonly threadId: string;
  readonly raw: TRaw;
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
  readonly messages: ChatMessage<TRaw>[];
  readonly nextCursor?: string;
}

export interface ChatThreadInfo {
  readonly id: string;
  readonly channelId: string;
  readonly channelName?: string;
  readonly isDM: boolean;
  readonly metadata: Record<string, unknown>;
}

export interface ChatReactionEvent {
  readonly adapter: unknown;
  readonly threadId: string;
  readonly messageId: string;
  readonly emoji: string;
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
