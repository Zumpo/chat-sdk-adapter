# @zumpo/chat-sdk-adapter

Official [Zumpo](https://zumpo.io/alternatives/manychat) vendor adapter for [Vercel Chat SDK](https://chat-sdk.dev). Build unified bots, customer support agents, and comment-to-DM automations across **Instagram, Facebook Messenger, WhatsApp Cloud API, Telegram, X/Twitter, Bluesky, Reddit, LinkedIn, and Threads** using a single API key and webhook endpoint.

- **Homepage:** [zumpo.io/alternatives/manychat](https://zumpo.io/alternatives/manychat)
- **Full Next.js Starter:** [Zumpo/manychat-alternative-nextjs](https://github.com/Zumpo/manychat-alternative-nextjs)
- **Documentation:** [docs.zumpo.io](https://docs.zumpo.io)
- **Chat SDK Directory:** [chat-sdk.dev/adapters](https://chat-sdk.dev/adapters)

## Supported Channels

| Channel | Inbound DMs | Outbound Replies | Reactions | Comment-to-DM / Public Reply | Ad Referral & Interactive Metadata |
| --- | --- | --- | --- | --- | --- |
| Instagram | Yes | Yes | Yes | Yes (`sendPrivateReplyToComment`, `replyToComment`) | `ad_id`, `ref`, `instagramProfile` |
| Facebook Messenger | Yes | Yes | Yes | Yes (`sendPrivateReplyToComment`, `replyToComment`) | `ad_id`, `ref`, postbacks, quick replies |
| WhatsApp Cloud API | Yes | Yes | Yes | - | `ctwa_clid`, `nfm_reply` (WhatsApp Flows), `button_reply`, `list_reply`, `quotedMessageId` |
| Telegram | Yes | Yes | Yes | - | `inline_keyboard`, `reply_keyboard`, `callbackData` |
| X / Twitter | Yes | Yes | - | - | DM threads |
| Bluesky / Reddit / LinkedIn / Threads | Yes | Yes | - | Yes (`replyToComment`) | Unified thread IDs |

## Installation

```bash
npm install @zumpo/chat-sdk-adapter chat @chat-adapter/state-memory
```

Requires Node.js >= 22. `chat` (>= 4.0.0) is a peer dependency.

## Configuration

Set your Zumpo API key (`sk_...`) and webhook signing secret from the [Zumpo dashboard](https://zumpo.io):

```bash
ZUMPO_API_KEY=sk_your_api_key
ZUMPO_WEBHOOK_SECRET=whsec_your_webhook_secret
```

> **Free tier:** Your first 2 connected accounts are free permanently (no credit card required). Live X (Twitter) publishing is billed separately.

## Quick Start

```ts
import { Chat } from 'chat';
import { createMemoryState } from '@chat-adapter/state-memory';
import { createZumpoAdapter } from '@zumpo/chat-sdk-adapter';

export const zumpo = createZumpoAdapter({
  // Reads ZUMPO_API_KEY and ZUMPO_WEBHOOK_SECRET from env by default.
  onComment: async (comment, adapter) => {
    const { postId, commentId } = comment.raw.metadata ?? {};
    if (postId && commentId) {
      await adapter.sendPrivateReplyToComment(
        postId,
        commentId,
        comment.raw.accountId,
        'Thanks for commenting! Check your DMs.',
      );
    }
  },
});

export const bot = new Chat({
  userName: 'support-bot',
  adapters: { zumpo },
  state: createMemoryState(),
});

bot.onNewMessage(/.*/, async (thread, message) => {
  const { referral, interactiveType, flowResponseData, quotedMessageId } =
    message.raw.metadata ?? {};

  if (referral?.ctwa_clid) {
    // Click-to-WhatsApp ad attribution
    console.log('CTWA click:', referral.ctwa_clid, referral.headline);
  }

  if (interactiveType === 'nfm_reply' && flowResponseData) {
    // WhatsApp Flow submission JSON safely parsed into flowResponseData
    console.log('Flow submission:', flowResponseData);
  }

  if (quotedMessageId) {
    await zumpo.reply(thread.id, message.id, 'Got your reply!');
    return;
  }

  await thread.post(`Received on ${message.raw.platform}: ${message.text}`);
});
```

### Next.js App Router Webhook Route

```ts
// app/api/webhooks/zumpo/route.ts
import { bot } from '@/lib/bot';

export async function POST(request: Request) {
  return bot.webhooks.zumpo(request);
}
```

## Webhook Security

`handleWebhook(request, options)` verifies HMAC-SHA256 webhook signatures fail-closed (returning HTTP `401` on invalid or missing signatures and HTTP `500` if `webhookSecret` is not configured). Canonical `x-zumpo-signature` + `x-zumpo-timestamp` deliveries enforce a configurable replay window (default 300 seconds), and `x-zernio-signature` envelopes are supported automatically when `signatureFormat` is `'auto'`.

## Rich Inbound Metadata & Events

- **Ad referral attribution (`raw.metadata?.referral`)**: Preserves Click-to-WhatsApp (`ctwa_clid`, `source_id`, `source_type`, `source_url`, `headline`, `body`, `media_type`, `image_url`, `video_url`, `thumbnail_url`) and Instagram/Messenger ad referral fields (`ad_id`, `ref`, `source`, `type`, `ads_context_data`).
- **Interactive replies & WhatsApp Flows (`raw.metadata`)**: Extracts `interactiveType` (`'button_reply' | 'list_reply' | 'nfm_reply'`), `interactiveId`, `quickReplyPayload`, `postbackPayload`, `postbackTitle`, `callbackData`, `buttonPayload`, `flowResponseJson`, safely JSON-parsed `flowResponseData`, and `quotedMessageId`.
- **Sender profile (`raw.sender`)**: Preserves `username`, `picture`, `phoneNumber`, and `instagramProfile` (`isFollower`, `isFollowing`, `followerCount`, `isVerified`).
- **Reactions (`reaction.received`)**: Dispatches inbound reactions to `chat.processReaction(...)` when registered.
- **Comments (`comment.received`)**: Parses inbound comments with `metadata.kind = 'comment'`, `metadata.postId`, `metadata.commentId`, and `metadata.parentCommentId`, invoking `onComment` if configured or falling back to `chat.processMessage(...)`.

## Adapter Methods & Outbound Helpers

- `adapter.postMessage(threadId, message)` - Send a message to a conversation thread.
- `adapter.reply(threadId, replyToMessageId, message)` - Send a quoted reply (`replyTo`).
- `adapter.sendWithReplyMarkup(threadId, message, replyMarkup, extra?)` - Send interactive inline or reply keyboards (`inline_keyboard` / `reply_keyboard`).
- `adapter.sendPrivateReplyToComment(postId, commentId, accountId, message, options?)` - Send a private DM reply (with optional buttons or quick replies) to an Instagram or Facebook comment.
- `adapter.replyToComment(postId, accountId, message, commentId?)` - Post a public reply to a comment.
- `adapter.editMessage(threadId, messageId, message)` - Edit a sent message.
- `adapter.deleteMessage(threadId, messageId)` - Delete a sent message.
- `adapter.addReaction(threadId, messageId, emoji)` / `adapter.removeReaction(threadId, messageId)` - Add or remove message reactions.
- `adapter.startTyping(threadId)` - Send a typing indicator.
- `adapter.fetchThread(threadId)` / `adapter.fetchMessages(threadId, options?)` - Fetch thread metadata and paginated conversation history.

## Development

```bash
pnpm install
pnpm run typecheck
pnpm run build
pnpm test
```

## License

MIT
