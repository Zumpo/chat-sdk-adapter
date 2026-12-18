# @zumpo/chat-sdk-adapter

Official [Zumpo](https://docs.zumpo.io/chat-sdk-adapter) adapter for [Chat SDK](https://chat-sdk.dev). Build chatbots across **Instagram, Facebook, Twitter/X, Telegram, WhatsApp, Bluesky, Reddit, LinkedIn, and Threads** through a single API key and webhook.

- **Documentation:** [docs.zumpo.io/chat-sdk-adapter](https://docs.zumpo.io/chat-sdk-adapter)
- **Next.js Starter Example:** [github.com/Zumpo/manychat-alternative-nextjs](https://github.com/Zumpo/manychat-alternative-nextjs)

## Installation

```bash
npm install @zumpo/chat-sdk-adapter chat @chat-adapter/state-memory
```

## Quick Start

```ts
import { Chat } from 'chat';
import { createMemoryState } from '@chat-adapter/state-memory';
import { createZumpoAdapter } from '@zumpo/chat-sdk-adapter';

export const zumpo = createZumpoAdapter({
  // Reads ZUMPO_API_KEY and ZUMPO_WEBHOOK_SECRET from env dynamically on every call by default.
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

## Dynamic Credentials & Secret Rotation

Both `apiKey` and `webhookSecret` accept either static values or sync/async resolver functions (`CredentialResolver<T>`). Resolvers are invoked on **every** outbound API call and **every** incoming `handleWebhook()` call with **zero caching**, so rotating credentials in Vercel Connect, AWS Secrets Manager, or HashiCorp Vault takes effect immediately:

```ts
import { createZumpoAdapter } from '@zumpo/chat-sdk-adapter';

export const zumpo = createZumpoAdapter({
  // Resolved freshly on every outbound API request (never cached).
  apiKey: async () => await getSecretFromVault('ZUMPO_API_KEY'),

  // Resolved freshly on every incoming webhook (supports string or string[] for zero-downtime rotation).
  webhookSecret: async () => await getActiveWebhookSecrets('ZUMPO_WEBHOOK_SECRET'),
});
```

- **Fail-closed validation:** Missing, empty, or whitespace-only credentials always fail closed without echoing secret values in errors or HTTP responses.
- **Zero-downtime webhook rotation:** Return a `string[]` (e.g., `[newSecret, previousSecret]`) during a rotation window to accept both signatures across `x-zumpo-signature` and `x-zernio-signature`, then drop the old secret to revoke it immediately.
- **Environment variable defaults:** When `apiKey` or `webhookSecret` is omitted, `process.env.ZUMPO_API_KEY` and `process.env.ZUMPO_WEBHOOK_SECRET` are read dynamically per call.

## Next.js Webhook Route

```ts
// app/api/webhooks/zumpo/route.ts
import { bot } from '@/lib/bot';

export async function POST(request: Request) {
  return bot.webhooks.zumpo(request);
}
```

See the full runnable starter app at [Zumpo/manychat-alternative-nextjs](https://github.com/Zumpo/manychat-alternative-nextjs).

## Rich Inbound Metadata & Events

- **Ad referral attribution (`raw.metadata?.referral`)**: Preserves Click-to-WhatsApp (`ctwa_clid`, `source_id`, `source_type`, `source_url`, `headline`, `body`, `media_type`, `image_url`, `video_url`, `thumbnail_url`) and Instagram/Messenger ad referral fields (`ad_id`, `ref`, `source`, `type`, `ads_context_data`).
- **Interactive replies & WhatsApp Flows (`raw.metadata`)**: Extracts `interactiveType` (`'button_reply' | 'list_reply' | 'nfm_reply'`), `interactiveId`, `quickReplyPayload`, `postbackPayload`, `postbackTitle`, `callbackData`, `buttonPayload`, `flowResponseJson`, safely JSON-parsed `flowResponseData`, and `quotedMessageId`.
- **Sender profile (`raw.sender`)**: Preserves `username`, `picture`, `phoneNumber`, and `instagramProfile` (`isFollower`, `isFollowing`, `followerCount`, `isVerified`) across both canonical Zumpo (`x-zumpo-signature`) and Zernio (`x-zernio-signature`) webhook envelopes.
- **Reactions (`reaction.received`)**: Dispatches inbound reactions to `chat.processReaction(...)` when registered.
- **Comments (`comment.received`)**: Parses inbound comments with `metadata.kind = 'comment'`, `metadata.postId`, `metadata.commentId`, and `metadata.parentCommentId`, invoking `onComment` if configured or falling back to `chat.processMessage(...)`.

## Rich Outbound Helpers

- `adapter.reply(threadId, replyToMessageId, message)` — Send a quoted reply (`replyTo`).
- `adapter.sendWithReplyMarkup(threadId, message, replyMarkup, extra?)` — Send interactive inline or reply keyboards (`inline_keyboard` / `reply_keyboard`).
- `adapter.sendPrivateReplyToComment(postId, commentId, accountId, message, options?)` — Send a private DM reply (with optional buttons or quick replies) to an Instagram or Facebook comment.
- `adapter.replyToComment(postId, accountId, message, commentId?)` — Post a public reply to a comment.

## Pricing

Zumpo's first 2 connected accounts are free permanently; live X publishing is billed separately. See [docs.zumpo.io/chat-sdk-adapter](https://docs.zumpo.io/chat-sdk-adapter) for full setup and plan details.
