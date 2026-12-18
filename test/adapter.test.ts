import { createHmac } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { FetchLike } from '@zumpo/sdk';
import {
  createZumpoAdapter,
  type ChatEmojiValue,
  type ChatMessage,
  type ChatReactionEvent,
  type CredentialResolver,
  type ZumpoRawMessage,
} from '../src/index.js';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function signZumpo(secret: string, timestamp: number, body: string): string {
  return createHmac('sha256', secret).update(`${timestamp}.${body}`, 'utf8').digest('hex');
}

function signZernio(secret: string, body: string): string {
  return createHmac('sha256', secret).update(body, 'utf8').digest('hex');
}

describe('@zumpo/chat-sdk-adapter', () => {
  it('encodes and decodes thread IDs losslessly across special characters', () => {
    const adapter = createZumpoAdapter({
      apiKey: 'sk_test_' + 'a'.repeat(64),
      webhookSecret: 'whsec_test',
    });
    const encoded = adapter.encodeThreadId({
      platform: 'instagram',
      accountId: 'acc_1',
      conversationId: 'conv:123/abc',
    });
    expect(encoded).toBe('zumpo:instagram:acc_1:conv%3A123%2Fabc');
    expect(adapter.decodeThreadId(encoded)).toEqual({
      platform: 'instagram',
      accountId: 'acc_1',
      conversationId: 'conv:123/abc',
    });
    expect(adapter.channelIdFromThreadId(encoded)).toBe('zumpo:instagram:acc_1');
    expect(() => adapter.decodeThreadId('bad-id')).toThrow(/Invalid Zumpo thread ID/);
  });

  it('verifies canonical zumpo webhook signatures and dispatches message.received to Chat SDK', async () => {
    const secret = 'whsec_super_secret';
    const received: Array<{ threadId: string; message: ChatMessage<ZumpoRawMessage> }> = [];
    const adapter = createZumpoAdapter({
      apiKey: 'sk_test_' + 'a'.repeat(64),
      webhookSecret: secret,
    });
    await adapter.initialize({
      processMessage(_adapter, threadId, message) {
        if (typeof message !== 'function') {
          received.push({ threadId, message });
        }
      },
    });

    const payload = JSON.stringify({
      id: 'evt_1',
      type: 'message.received',
      createdAt: '2026-12-09T18:00:00.000Z',
      data: {
        platformMessageId: 'pm_99',
        text: 'Hi from Instagram DM!',
        sender: {
          id: 'ig_user_7',
          name: 'Ada',
          username: 'ada_ig',
          picture: 'https://cdn.example.test/ada.jpg',
          instagramProfile: {
            isFollower: true,
            isFollowing: false,
            followerCount: 12450,
            isVerified: true,
          },
        },
        conversation: { id: 'conv_42' },
        account: { id: 'acc_9', platform: 'instagram' },
        timestamp: '2026-12-09T18:00:00.000Z',
      },
    });
    const ts = Math.floor(Date.now() / 1000);
    const sig = signZumpo(secret, ts, payload);

    // Invalid signature -> 401 fail-closed.
    const badRes = await adapter.handleWebhook(
      new Request('https://bot.example.com/api/webhooks/zumpo', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-zumpo-timestamp': String(ts),
          'x-zumpo-signature': '0'.repeat(64),
        },
        body: payload,
      }),
    );
    expect(badRes.status).toBe(401);
    expect(received).toHaveLength(0);

    // Valid signature -> 200 and dispatched.
    const okRes = await adapter.handleWebhook(
      new Request('https://bot.example.com/api/webhooks/zumpo', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-zumpo-timestamp': String(ts),
          'x-zumpo-signature': sig,
        },
        body: payload,
      }),
    );
    expect(okRes.status).toBe(200);
    expect(received).toHaveLength(1);
    expect(received[0]!.threadId).toBe('zumpo:instagram:acc_9:conv_42');
    expect(received[0]!.message.text).toBe('Hi from Instagram DM!');
    expect(received[0]!.message.author.fullName).toBe('Ada');
    expect(received[0]!.message.author.userName).toBe('ada_ig');
    expect(received[0]!.message.raw.platform).toBe('instagram');
    expect(received[0]!.message.raw.sender).toEqual({
      id: 'ig_user_7',
      name: 'Ada',
      username: 'ada_ig',
      picture: 'https://cdn.example.test/ada.jpg',
      instagramProfile: {
        isFollower: true,
        isFollowing: false,
        followerCount: 12450,
        isVerified: true,
      },
    });
  });

  it('parses ctwa_clid referral, nfm_reply Flow JSON, quotedMessageId, and rich sender fields across Zernio and Zumpo envelopes', async () => {
    const secret = 'whsec_rich_meta';
    const received: ChatMessage<ZumpoRawMessage>[] = [];
    const adapter = createZumpoAdapter({
      apiKey: 'sk_test_' + 'a'.repeat(64),
      webhookSecret: secret,
    });
    await adapter.initialize({
      processMessage(_adapter, _threadId, message) {
        if (typeof message !== 'function') {
          received.push(message);
        }
      },
    });

    const flowJson = JSON.stringify({
      flow_token: 'ft_order_42',
      email: 'ada@example.test',
      quantity: 3,
    });

    // Zernio envelope with WhatsApp CTWA referral, nfm_reply, and quotedMessageId.
    const zernioBody = JSON.stringify({
      id: 'evt_z_1',
      event: 'message.received',
      timestamp: '2026-12-09T18:10:00.000Z',
      message: {
        id: 'msg_wa_1',
        conversationId: 'conv_wa_1',
        platform: 'whatsapp',
        platformMessageId: 'wamid.HBgM123',
        direction: 'incoming',
        text: 'Submitted form',
        attachments: [],
        sender: {
          id: '15550000001',
          name: 'Ada Lovelace',
          phoneNumber: '+15550000001',
        },
        sentAt: '2026-12-09T18:10:00.000Z',
        isRead: false,
        metadata: {
          interactiveType: 'nfm_reply',
          interactiveId: 'flow_checkout',
          flowResponseJson: flowJson,
          quotedMessageId: 'wamid.HBgM_prev',
          referral: {
            ctwa_clid: 'ARACTER-CTWA-CLICK-99',
            source_id: '120200000000000001',
            source_type: 'ad',
            source_url: 'https://fb.me/ad/123',
            headline: 'Winter Sale 40% Off',
            body: 'Chat with us on WhatsApp',
            media_type: 'image',
            image_url: 'https://cdn.example.test/ad.png',
            ad_id: 'ad_9001',
            ads_context_data: { ad_title: 'Winter Sale' },
          },
        },
      },
      conversation: { id: 'conv_wa_1', platform: 'whatsapp', status: 'active' },
      account: { id: 'acc_wa_1', platform: 'whatsapp', username: '15559999999' },
    });

    const zernioRes = await adapter.handleWebhook(
      new Request('https://bot.example.com/api/webhooks/zumpo', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-zernio-signature': signZernio(secret, zernioBody),
          'x-zernio-event': 'message.received',
        },
        body: zernioBody,
      }),
    );
    expect(zernioRes.status).toBe(200);
    expect(received).toHaveLength(1);
    const waMsg = received[0]!;
    expect(waMsg.threadId).toBe('zumpo:whatsapp:acc_wa_1:conv_wa_1');
    expect(waMsg.raw.sender).toEqual({
      id: '15550000001',
      name: 'Ada Lovelace',
      phoneNumber: '+15550000001',
    });
    expect(waMsg.raw.metadata?.interactiveType).toBe('nfm_reply');
    expect(waMsg.raw.metadata?.interactiveId).toBe('flow_checkout');
    expect(waMsg.raw.metadata?.flowResponseJson).toBe(flowJson);
    expect(waMsg.raw.metadata?.flowResponseData).toEqual({
      flow_token: 'ft_order_42',
      email: 'ada@example.test',
      quantity: 3,
    });
    expect(waMsg.raw.metadata?.quotedMessageId).toBe('wamid.HBgM_prev');
    expect(waMsg.raw.metadata?.referral).toEqual({
      ctwa_clid: 'ARACTER-CTWA-CLICK-99',
      source_id: '120200000000000001',
      source_type: 'ad',
      source_url: 'https://fb.me/ad/123',
      headline: 'Winter Sale 40% Off',
      body: 'Chat with us on WhatsApp',
      media_type: 'image',
      image_url: 'https://cdn.example.test/ad.png',
      ad_id: 'ad_9001',
      ads_context_data: { ad_title: 'Winter Sale' },
    });

    // Malformed flowResponseJson in message.edited should not throw and omits flowResponseData.
    const editedBody = JSON.stringify({
      id: 'evt_z_2',
      type: 'message.edited',
      createdAt: '2026-12-09T18:11:00.000Z',
      data: {
        message: {
          id: 'msg_wa_1',
          conversationId: 'conv_wa_1',
          platform: 'whatsapp',
          text: 'Edited text',
          sender: { id: '15550000001', phoneNumber: '+15550000001' },
          sentAt: '2026-12-09T18:10:00.000Z',
          metadata: {
            interactiveType: 'nfm_reply',
            flowResponseJson: '{not-valid-json',
            quickReplyPayload: 'QR_YES',
            callbackData: 'cb_1',
            postbackPayload: 'PB_START',
            postbackTitle: 'Get Started',
            buttonPayload: 'BTN_OK',
          },
        },
        conversation: { id: 'conv_wa_1' },
        account: { id: 'acc_wa_1', platform: 'whatsapp' },
      },
    });
    const ts = Math.floor(Date.now() / 1000);
    const editedRes = await adapter.handleWebhook(
      new Request('https://bot.example.com/api/webhooks/zumpo', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-zumpo-timestamp': String(ts),
          'x-zumpo-signature': signZumpo(secret, ts, editedBody),
        },
        body: editedBody,
      }),
    );
    expect(editedRes.status).toBe(200);
    expect(received).toHaveLength(2);
    const editedMsg = received[1]!;
    expect(editedMsg.metadata.edited).toBe(true);
    expect(editedMsg.raw.metadata?.flowResponseJson).toBe('{not-valid-json');
    expect(editedMsg.raw.metadata?.flowResponseData).toBeUndefined();
    expect(editedMsg.raw.metadata?.quickReplyPayload).toBe('QR_YES');
    expect(editedMsg.raw.metadata?.callbackData).toBe('cb_1');
    expect(editedMsg.raw.metadata?.postbackPayload).toBe('PB_START');
    expect(editedMsg.raw.metadata?.postbackTitle).toBe('Get Started');
    expect(editedMsg.raw.metadata?.buttonPayload).toBe('BTN_OK');
  });

  it('dispatches reaction.received webhooks to chat.processReaction when registered', async () => {
    const secret = 'whsec_reactions';
    const reactions: ChatReactionEvent[] = [];
    const adapter = createZumpoAdapter({
      apiKey: 'sk_test_' + 'a'.repeat(64),
      webhookSecret: secret,
    });
    await adapter.initialize({
      processMessage() {},
      processReaction(event) {
        reactions.push(event);
      },
    });

    const addedBody = JSON.stringify({
      id: 'evt_r_1',
      event: 'reaction.received',
      timestamp: '2026-12-09T18:20:00.000Z',
      reaction: {
        emoji: '\u{1F44D}',
        action: 'added',
        platformMessageId: 'wamid.target_1',
        sender: {
          id: '15550000002',
          name: 'Grace',
          phoneNumber: '+15550000002',
        },
        reactedAt: '2026-12-09T18:20:00.000Z',
      },
      conversation: { id: 'conv_wa_9', platform: 'whatsapp', status: 'active' },
      account: { id: 'acc_wa_9', platform: 'whatsapp', username: '15559999999' },
    });

    const res1 = await adapter.handleWebhook(
      new Request('https://bot.example.com/api/webhooks/zumpo', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-zernio-signature': signZernio(secret, addedBody),
        },
        body: addedBody,
      }),
    );
    expect(res1.status).toBe(200);

    const removedBody = JSON.stringify({
      id: 'evt_r_2',
      type: 'reaction.received',
      createdAt: '2026-12-09T18:21:00.000Z',
      data: {
        reaction: {
          emoji: '\u{1F44D}',
          action: 'removed',
          platformMessageId: 'wamid.target_1',
          sender: { id: '15550000002', name: 'Grace' },
          reactedAt: '2026-12-09T18:21:00.000Z',
        },
        conversation: { id: 'conv_wa_9', platform: 'whatsapp' },
        account: { id: 'acc_wa_9', platform: 'whatsapp' },
      },
    });
    const ts = Math.floor(Date.now() / 1000);
    const res2 = await adapter.handleWebhook(
      new Request('https://bot.example.com/api/webhooks/zumpo', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-zumpo-timestamp': String(ts),
          'x-zumpo-signature': signZumpo(secret, ts, removedBody),
        },
        body: removedBody,
      }),
    );
    expect(res2.status).toBe(200);

    expect(reactions).toHaveLength(2);
    expect(reactions[0]).toMatchObject({
      threadId: 'zumpo:whatsapp:acc_wa_9:conv_wa_9',
      messageId: 'wamid.target_1',
      emoji: '\u{1F44D}',
      added: true,
      user: {
        userId: '15550000002',
        userName: 'Grace',
        fullName: 'Grace',
        isBot: false,
        isMe: false,
      },
    });
    expect(reactions[1]).toMatchObject({
      threadId: 'zumpo:whatsapp:acc_wa_9:conv_wa_9',
      messageId: 'wamid.target_1',
      emoji: '\u{1F44D}',
      added: false,
    });
  });

  it('handles comment.received via processMessage by default or via onComment callback when provided', async () => {
    const secret = 'whsec_comments';
    const ts = Math.floor(Date.now() / 1000);
    const commentBody = JSON.stringify({
      id: 'evt_c_1',
      type: 'comment.received',
      createdAt: '2026-12-09T18:30:00.000Z',
      data: {
        accountId: 'acc_ig_1',
        profileId: 'prof_1',
        platform: 'instagram',
        platformAccountId: '17841400000000001',
        providerEventId: 'pe_1',
        platformCommentId: 'cmt_777',
        platformPostId: 'post_555',
        parentCommentId: 'cmt_100',
        senderPlatformId: 'ig_fan_1',
        senderDisplayName: 'Fan One',
        text: 'Link please!',
        occurredAt: '2026-12-09T18:30:00.000Z',
      },
    });
    const sig = signZumpo(secret, ts, commentBody);

    // 1. Without onComment -> dispatches to chat.processMessage.
    const fromProcessMessage: ChatMessage<ZumpoRawMessage>[] = [];
    const defaultAdapter = createZumpoAdapter({
      apiKey: 'sk_test_' + 'a'.repeat(64),
      webhookSecret: secret,
    });
    await defaultAdapter.initialize({
      processMessage(_adapter, _threadId, message) {
        if (typeof message !== 'function') fromProcessMessage.push(message);
      },
    });
    const res1 = await defaultAdapter.handleWebhook(
      new Request('https://bot.example.com/api/webhooks/zumpo', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-zumpo-timestamp': String(ts),
          'x-zumpo-signature': sig,
        },
        body: commentBody,
      }),
    );
    expect(res1.status).toBe(200);
    expect(fromProcessMessage).toHaveLength(1);
    expect(fromProcessMessage[0]!.text).toBe('Link please!');
    expect(fromProcessMessage[0]!.raw.metadata).toMatchObject({
      kind: 'comment',
      postId: 'post_555',
      commentId: 'cmt_777',
      parentCommentId: 'cmt_100',
    });

    // 2. With onComment -> invokes onComment and does not duplicate into processMessage.
    const fromCallback: ChatMessage<ZumpoRawMessage>[] = [];
    const leakedMessages: ChatMessage<ZumpoRawMessage>[] = [];
    const callbackAdapter = createZumpoAdapter({
      apiKey: 'sk_test_' + 'a'.repeat(64),
      webhookSecret: secret,
      onComment(comment) {
        fromCallback.push(comment);
      },
    });
    await callbackAdapter.initialize({
      processMessage(_adapter, _threadId, message) {
        if (typeof message !== 'function') leakedMessages.push(message);
      },
    });
    const res2 = await callbackAdapter.handleWebhook(
      new Request('https://bot.example.com/api/webhooks/zumpo', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-zumpo-timestamp': String(ts),
          'x-zumpo-signature': sig,
        },
        body: commentBody,
      }),
    );
    expect(res2.status).toBe(200);
    expect(leakedMessages).toHaveLength(0);
    expect(fromCallback).toHaveLength(1);
    expect(fromCallback[0]!.raw.metadata).toMatchObject({
      kind: 'comment',
      postId: 'post_555',
      commentId: 'cmt_777',
      parentCommentId: 'cmt_100',
    });
  });

  it('routes postMessage, reply, sendWithReplyMarkup, sendPrivateReplyToComment, replyToComment, editMessage, addReaction, startTyping, and deleteMessage to Zumpo inbox API', async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    const fetch: FetchLike = async (url, init) => {
      const urlStr = String(url);
      calls.push({
        url: urlStr,
        method: init?.method ?? 'GET',
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      });
      if (urlStr.endsWith('/private-reply')) {
        return new Response(
          JSON.stringify({
            commentId: 'cmt_777',
            messageId: 'dm_900',
            platform: 'instagram',
            status: 'sent',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ id: 'msg_out_1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const adapter = createZumpoAdapter({
      apiKey: 'sk_test_' + 'a'.repeat(64),
      webhookSecret: 'whsec_test',
      baseUrl: 'https://api.example.test/v1',
      fetch,
    });
    const threadId = adapter.encodeThreadId({
      platform: 'whatsapp',
      accountId: 'acc_5',
      conversationId: 'conv_7',
    });

    const posted = await adapter.postMessage(threadId, 'Hello!');
    expect(posted.id).toBe('msg_out_1');
    const replied = await adapter.reply(threadId, 'wamid.in_1', 'Quoted reply!');
    expect(replied.id).toBe('msg_out_1');
    const marked = await adapter.sendWithReplyMarkup(
      threadId,
      'Pick an option:',
      {
        type: 'inline_keyboard',
        keyboard: [
          [
            { text: 'Yes', callbackData: 'confirm:yes' },
            { text: 'Docs', url: 'https://docs.zumpo.io' },
          ],
        ],
      },
      { replyTo: 'wamid.in_2' },
    );
    expect(marked.id).toBe('msg_out_1');
    const privateReply = await adapter.sendPrivateReplyToComment(
      'post_555',
      'cmt_777',
      'acc_ig_1',
      'Check your inbox!',
      {
        buttons: [{ type: 'url', title: 'Shop now', url: 'https://shop.example.test' }],
      },
    );
    expect(privateReply).toEqual({
      commentId: 'cmt_777',
      messageId: 'dm_900',
      platform: 'instagram',
      status: 'sent',
    });
    await adapter.replyToComment('post_555', 'acc_ig_1', 'Thanks!', 'cmt_777');
    await adapter.editMessage(threadId, 'msg_out_1', 'Hello edited!');
    await adapter.addReaction(threadId, 'msg_out_1', '\u{1F44D}');
    await adapter.startTyping(threadId);
    await adapter.deleteMessage(threadId, 'msg_out_1');

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'POST https://api.example.test/v1/inbox/conversations/conv_7/messages',
      'POST https://api.example.test/v1/inbox/conversations/conv_7/messages',
      'POST https://api.example.test/v1/inbox/conversations/conv_7/messages',
      'POST https://api.example.test/v1/inbox/comments/post_555/cmt_777/private-reply',
      'POST https://api.example.test/v1/inbox/comments/post_555',
      'PATCH https://api.example.test/v1/inbox/conversations/conv_7/messages/msg_out_1',
      'POST https://api.example.test/v1/inbox/conversations/conv_7/messages/msg_out_1/reactions',
      'POST https://api.example.test/v1/inbox/conversations/conv_7/typing',
      'DELETE https://api.example.test/v1/inbox/conversations/conv_7/messages/msg_out_1?accountId=acc_5',
    ]);
    expect(calls[0]!.body).toEqual({ accountId: 'acc_5', message: 'Hello!' });
    expect(calls[1]!.body).toEqual({
      accountId: 'acc_5',
      message: 'Quoted reply!',
      replyTo: 'wamid.in_1',
    });
    expect(calls[2]!.body).toEqual({
      accountId: 'acc_5',
      message: 'Pick an option:',
      replyTo: 'wamid.in_2',
      replyMarkup: {
        type: 'inline_keyboard',
        keyboard: [
          [
            { text: 'Yes', callbackData: 'confirm:yes' },
            { text: 'Docs', url: 'https://docs.zumpo.io' },
          ],
        ],
      },
    });
    expect(calls[3]!.body).toEqual({
      accountId: 'acc_ig_1',
      message: 'Check your inbox!',
      buttons: [{ type: 'url', title: 'Shop now', url: 'https://shop.example.test' }],
    });
    expect(calls[4]!.body).toEqual({
      accountId: 'acc_ig_1',
      message: 'Thanks!',
      commentId: 'cmt_777',
    });
    expect(calls[5]!.body).toEqual({ accountId: 'acc_5', text: 'Hello edited!' });
    expect(calls[6]!.body).toEqual({ accountId: 'acc_5', emoji: '\u{1F44D}' });
    expect(calls[7]!.body).toEqual({ accountId: 'acc_5' });
  });

  it('resolves sync and async apiKey resolvers on every outbound call without caching', async () => {
    const seenAuth: string[] = [];
    const fetch: FetchLike = async (url, init) => {
      const headers = init?.headers ?? {};
      seenAuth.push(headers.authorization ?? headers.Authorization ?? '');
      const urlStr = String(url);
      if (urlStr.endsWith('/private-reply')) {
        return new Response(
          JSON.stringify({
            commentId: 'cmt_1',
            messageId: 'dm_1',
            platform: 'instagram',
            status: 'sent',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (urlStr.includes('/messages?')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'm_hist_1',
                text: 'Earlier message',
                senderId: 'u_1',
                timestamp: '2026-12-09T18:00:00.000Z',
              },
            ],
            nextCursor: 'cur_2',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ id: 'msg_dyn_1', participantName: 'Ada' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    // 1. Sync resolver: rotates between every call.
    let syncKey = 'sk_live_sync_v1';
    let syncResolverCalls = 0;
    const syncKeyResolver: CredentialResolver<string> = () => {
      syncResolverCalls += 1;
      return syncKey;
    };
    const syncAdapter = createZumpoAdapter({
      apiKey: syncKeyResolver,
      baseUrl: 'https://api.example.test/v1',
      fetch,
    });
    const threadId = syncAdapter.encodeThreadId({
      platform: 'instagram',
      accountId: 'acc_1',
      conversationId: 'conv_1',
    });

    await syncAdapter.postMessage(threadId, 'first');
    syncKey = 'sk_live_sync_v2';
    await syncAdapter.reply(threadId, 'msg_prev', 'second');
    syncKey = 'sk_live_sync_v3';
    await syncAdapter.editMessage(threadId, 'msg_dyn_1', 'third');
    syncKey = 'sk_live_sync_v4';
    await syncAdapter.addReaction(threadId, 'msg_dyn_1', '\u{1F44D}');
    syncKey = 'sk_live_sync_v5';
    await syncAdapter.removeReaction(threadId, 'msg_dyn_1', '\u{1F44D}');
    syncKey = 'sk_live_sync_v6';
    await syncAdapter.startTyping(threadId);
    syncKey = 'sk_live_sync_v7';
    await syncAdapter.fetchThread(threadId);
    syncKey = 'sk_live_sync_v8';
    await syncAdapter.fetchMessages(threadId, { limit: 10 });
    syncKey = 'sk_live_sync_v9';
    await syncAdapter.deleteMessage(threadId, 'msg_dyn_1');
    syncKey = 'sk_live_sync_v10';
    await syncAdapter.sendWithReplyMarkup(threadId, 'pick', {
      type: 'inline_keyboard',
      keyboard: [[{ text: 'OK', callbackData: 'ok' }]],
    });
    syncKey = 'sk_live_sync_v11';
    await syncAdapter.sendPrivateReplyToComment('post_1', 'cmt_1', 'acc_1', 'DM sent');
    syncKey = 'sk_live_sync_v12';
    await syncAdapter.replyToComment('post_1', 'acc_1', 'Public reply', 'cmt_1');

    expect(syncResolverCalls).toBe(12);
    expect(seenAuth).toEqual([
      'Bearer sk_live_sync_v1',
      'Bearer sk_live_sync_v2',
      'Bearer sk_live_sync_v3',
      'Bearer sk_live_sync_v4',
      'Bearer sk_live_sync_v5',
      'Bearer sk_live_sync_v6',
      'Bearer sk_live_sync_v7',
      'Bearer sk_live_sync_v8',
      'Bearer sk_live_sync_v9',
      'Bearer sk_live_sync_v10',
      'Bearer sk_live_sync_v11',
      'Bearer sk_live_sync_v12',
    ]);

    // 2. Async resolver: picks up Vault/Secrets Manager rotation immediately.
    seenAuth.length = 0;
    let asyncKey = 'sk_live_async_v1';
    let asyncResolverCalls = 0;
    const asyncAdapter = createZumpoAdapter({
      apiKey: async () => {
        asyncResolverCalls += 1;
        await Promise.resolve();
        return `  ${asyncKey}  `;
      },
      baseUrl: 'https://api.example.test/v1',
      fetch,
    });

    await asyncAdapter.postMessage(threadId, 'one');
    asyncKey = 'sk_live_async_v2';
    await asyncAdapter.postMessage(threadId, 'two');

    expect(asyncResolverCalls).toBe(2);
    expect(seenAuth).toEqual(['Bearer sk_live_async_v1', 'Bearer sk_live_async_v2']);

    // 3. Omitted apiKey falls back to process.env.ZUMPO_API_KEY dynamically on every call.
    seenAuth.length = 0;
    const prevEnvKey = process.env.ZUMPO_API_KEY;
    try {
      delete process.env.ZUMPO_API_KEY;
      const envAdapter = createZumpoAdapter({
        baseUrl: 'https://api.example.test/v1',
        fetch,
      });
      process.env.ZUMPO_API_KEY = 'sk_live_env_v1';
      await envAdapter.postMessage(threadId, 'env one');
      process.env.ZUMPO_API_KEY = 'sk_live_env_v2';
      await envAdapter.postMessage(threadId, 'env two');
      expect(seenAuth).toEqual(['Bearer sk_live_env_v1', 'Bearer sk_live_env_v2']);
    } finally {
      if (prevEnvKey === undefined) delete process.env.ZUMPO_API_KEY;
      else process.env.ZUMPO_API_KEY = prevEnvKey;
    }

    // 4. Forwards maxRetries to per-call ZumpoClient.
    let retryAttempts = 0;
    const noRetryAdapter = createZumpoAdapter({
      apiKey: () => 'sk_live_no_retry',
      baseUrl: 'https://api.example.test/v1',
      maxRetries: 0,
      timeoutMs: 5_000,
      fetch: async () => {
        retryAttempts += 1;
        return new Response(JSON.stringify({ message: 'Upstream 503' }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    await expect(noRetryAdapter.postMessage(threadId, 'fail fast')).rejects.toThrow();
    expect(retryAttempts).toBe(1);
  });

  it('resolves sync and async webhookSecret resolvers (single string and string[] rotation) on every webhook without caching', async () => {
    const ts = Math.floor(Date.now() / 1000);
    const zumpoBody = JSON.stringify({
      id: 'evt_rot_1',
      type: 'message.received',
      createdAt: '2026-12-09T18:00:00.000Z',
      data: {
        platformMessageId: 'pm_rot_1',
        text: 'Rotated webhook check',
        sender: { id: 'u_rot', name: 'Rot' },
        conversation: { id: 'conv_rot' },
        account: { id: 'acc_rot', platform: 'instagram' },
        timestamp: '2026-12-09T18:00:00.000Z',
      },
    });
    const zernioBody = JSON.stringify({
      id: 'evt_rot_z1',
      event: 'message.received',
      timestamp: '2026-12-09T18:00:00.000Z',
      message: {
        id: 'm_rot_z1',
        conversationId: 'conv_rot',
        platform: 'whatsapp',
        text: 'Zernio rotated webhook check',
        sender: { id: '15550000001', name: 'Rot' },
        sentAt: '2026-12-09T18:00:00.000Z',
      },
      conversation: { id: 'conv_rot', platform: 'whatsapp' },
      account: { id: 'acc_rot', platform: 'whatsapp' },
    });

    const makeZumpoReq = (secret: string) =>
      new Request('https://bot.example.com/api/webhooks/zumpo', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-zumpo-timestamp': String(ts),
          'x-zumpo-signature': signZumpo(secret, ts, zumpoBody),
        },
        body: zumpoBody,
      });

    const makeZernioReq = (secret: string) =>
      new Request('https://bot.example.com/api/webhooks/zumpo', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-zernio-signature': signZernio(secret, zernioBody),
          'x-zernio-event': 'message.received',
        },
        body: zernioBody,
      });

    // 1. Sync single-string resolver: immediate rotation and revocation.
    let currentSyncSecret = 'whsec_sync_v1';
    let syncSecretCalls = 0;
    const syncAdapter = createZumpoAdapter({
      webhookSecret: () => {
        syncSecretCalls += 1;
        return currentSyncSecret;
      },
    });

    expect((await syncAdapter.handleWebhook(makeZumpoReq('whsec_sync_v1'))).status).toBe(200);
    currentSyncSecret = 'whsec_sync_v2';
    expect((await syncAdapter.handleWebhook(makeZumpoReq('whsec_sync_v1'))).status).toBe(401);
    expect((await syncAdapter.handleWebhook(makeZumpoReq('whsec_sync_v2'))).status).toBe(200);
    expect(syncSecretCalls).toBe(3);

    // 2. Async string[] rotation array resolver across both Zumpo and Zernio envelopes.
    let activeSecrets: string[] = ['whsec_rot_v2', 'whsec_rot_v1'];
    let asyncSecretCalls = 0;
    const asyncAdapter = createZumpoAdapter({
      webhookSecret: async () => {
        asyncSecretCalls += 1;
        await Promise.resolve();
        return activeSecrets;
      },
    });

    // During dual-secret overlap window, both v1 and v2 are accepted on both formats.
    expect((await asyncAdapter.handleWebhook(makeZumpoReq('whsec_rot_v1'))).status).toBe(200);
    expect((await asyncAdapter.handleWebhook(makeZumpoReq('whsec_rot_v2'))).status).toBe(200);
    expect((await asyncAdapter.handleWebhook(makeZernioReq('whsec_rot_v1'))).status).toBe(200);
    expect((await asyncAdapter.handleWebhook(makeZernioReq('whsec_rot_v2'))).status).toBe(200);
    expect((await asyncAdapter.handleWebhook(makeZumpoReq('whsec_other'))).status).toBe(401);

    // After revoking v1, v1 is rejected immediately while v2 remains accepted.
    activeSecrets = ['whsec_rot_v2'];
    expect((await asyncAdapter.handleWebhook(makeZumpoReq('whsec_rot_v1'))).status).toBe(401);
    expect((await asyncAdapter.handleWebhook(makeZernioReq('whsec_rot_v1'))).status).toBe(401);
    expect((await asyncAdapter.handleWebhook(makeZumpoReq('whsec_rot_v2'))).status).toBe(200);
    expect((await asyncAdapter.handleWebhook(makeZernioReq('whsec_rot_v2'))).status).toBe(200);
    expect(asyncSecretCalls).toBe(9);

    // 3. Omitted webhookSecret reads process.env.ZUMPO_WEBHOOK_SECRET dynamically per call.
    const prevEnvSecret = process.env.ZUMPO_WEBHOOK_SECRET;
    try {
      delete process.env.ZUMPO_WEBHOOK_SECRET;
      const envAdapter = createZumpoAdapter();
      process.env.ZUMPO_WEBHOOK_SECRET = 'whsec_env_v1';
      expect((await envAdapter.handleWebhook(makeZumpoReq('whsec_env_v1'))).status).toBe(200);
      process.env.ZUMPO_WEBHOOK_SECRET = 'whsec_env_v2';
      expect((await envAdapter.handleWebhook(makeZumpoReq('whsec_env_v1'))).status).toBe(401);
      expect((await envAdapter.handleWebhook(makeZumpoReq('whsec_env_v2'))).status).toBe(200);
    } finally {
      if (prevEnvSecret === undefined) delete process.env.ZUMPO_WEBHOOK_SECRET;
      else process.env.ZUMPO_WEBHOOK_SECRET = prevEnvSecret;
    }
  });

  it('fails closed with clear non-leaking errors when resolved credentials are empty, blank, or throw', async () => {
    let fetchCalled = 0;
    const fetch: FetchLike = async () => {
      fetchCalled += 1;
      return new Response('{}', { status: 200 });
    };
    const threadId = 'zumpo:instagram:acc_1:conv_1';

    // Empty/blank apiKey variants must fail closed before calling fetch.
    const invalidApiKeyConfigs: Array<CredentialResolver<string> | undefined> = [
      '',
      '   ',
      () => '',
      async () => ' \t\n ',
    ];
    for (const apiKey of invalidApiKeyConfigs) {
      const adapter = createZumpoAdapter({
        apiKey,
        baseUrl: 'https://api.example.test/v1',
        fetch,
      });
      await expect(adapter.postMessage(threadId, 'hello')).rejects.toThrow(
        /Zumpo API key is missing or empty/i,
      );
    }

    const prevEnvKey = process.env.ZUMPO_API_KEY;
    try {
      delete process.env.ZUMPO_API_KEY;
      const envMissingAdapter = createZumpoAdapter({
        baseUrl: 'https://api.example.test/v1',
        fetch,
      });
      await expect(envMissingAdapter.postMessage(threadId, 'hello')).rejects.toThrow(
        /Zumpo API key is missing or empty/i,
      );
    } finally {
      if (prevEnvKey === undefined) delete process.env.ZUMPO_API_KEY;
      else process.env.ZUMPO_API_KEY = prevEnvKey;
    }
    expect(fetchCalled).toBe(0);

    // Empty/blank webhookSecret variants must fail closed with 500 and never process the message.
    const ts = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({
      id: 'evt_fail_1',
      type: 'message.received',
      createdAt: '2026-12-09T18:00:00.000Z',
      data: {
        platformMessageId: 'pm_fail_1',
        text: 'Should never be dispatched',
        sender: { id: 'u_1' },
        conversation: { id: 'conv_1' },
        account: { id: 'acc_1', platform: 'instagram' },
      },
    });
    const makeReq = (secret: string) =>
      new Request('https://bot.example.com/api/webhooks/zumpo', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-zumpo-timestamp': String(ts),
          'x-zumpo-signature': signZumpo(secret, ts, body),
        },
        body,
      });

    const invalidWebhookSecrets: Array<CredentialResolver<string | readonly string[]>> = [
      '',
      '   ',
      [],
      () => '',
      async () => ['   ', ''],
    ];
    for (const webhookSecret of invalidWebhookSecrets) {
      let dispatched = 0;
      const adapter = createZumpoAdapter({ webhookSecret });
      await adapter.initialize({
        processMessage() {
          dispatched += 1;
        },
      });
      const res = await adapter.handleWebhook(makeReq(''));
      expect(res.status).toBe(500);
      const json = (await res.json()) as { error: string; message: string };
      expect(json.error).toBe('webhook_secret_not_configured');
      expect(json.message).toMatch(/webhook secret is missing or empty/i);
      expect(dispatched).toBe(0);
    }

    // Resolver error containing sensitive material must NOT leak in HTTP response.
    const leakedToken = 'whsec_sensitive_secret_never_leak';
    const throwingAdapter = createZumpoAdapter({
      webhookSecret: async () => {
        throw new Error(`Vault lookup failed for ${leakedToken}`);
      },
    });
    const errRes = await throwingAdapter.handleWebhook(makeReq('whsec_any'));
    expect(errRes.status).toBe(500);
    const errText = await errRes.text();
    expect(errText).toContain('webhook_secret_resolution_failed');
    expect(errText).not.toContain(leakedToken);

    // Invalid signature response must NOT leak active secret.
    const activeSecret = 'whsec_active_never_leak';
    const sigAdapter = createZumpoAdapter({ webhookSecret: () => activeSecret });
    const sigRes = await sigAdapter.handleWebhook(makeReq('whsec_wrong'));
    expect(sigRes.status).toBe(401);
    const sigText = await sigRes.text();
    expect(sigText).toContain('invalid_signature');
    expect(sigText).not.toContain(activeSecret);
  });

  it('supports Chat SDK v4 formatting AST, card postables, EmojiValue reactions, and Message serialization', async () => {
    const sentBodies: unknown[] = [];
    const fetch: FetchLike = async (_url, init) => {
      sentBodies.push(typeof init?.body === 'string' ? JSON.parse(init.body) : undefined);
      return new Response(JSON.stringify({ id: 'msg_v4_1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const adapter = createZumpoAdapter({
      apiKey: 'sk_live_v4_test',
      baseUrl: 'https://api.example.test/v1',
      fetch,
    });
    const threadId = adapter.encodeThreadId({
      platform: 'whatsapp',
      accountId: 'acc_v4',
      conversationId: 'conv_v4',
    });

    // renderFormatted handles both plain strings and mdast Root AST.
    expect(adapter.renderFormatted('plain text')).toBe('plain text');
    expect(
      adapter.renderFormatted({
        type: 'root',
        children: [
          {
            type: 'paragraph',
            children: [
              { type: 'text', value: 'Hello ' },
              { type: 'strong', children: [{ type: 'text', value: 'world' }] },
            ],
          },
          {
            type: 'paragraph',
            children: [{ type: 'text', value: 'Second line' }],
          },
        ],
      }),
    ).toBe('Hello world\n\nSecond line');

    // postMessage and editMessage accept AST, PostableCard, and direct CardElement.
    await adapter.postMessage(threadId, {
      ast: {
        type: 'root',
        children: [{ type: 'paragraph', children: [{ type: 'text', value: 'From AST' }] }],
      },
    });
    await adapter.postMessage(threadId, {
      card: { type: 'card', title: 'Order #42', subtitle: 'Shipped' },
      fallbackText: 'Order #42 has shipped',
    });
    await adapter.editMessage(threadId, 'msg_v4_1', {
      type: 'card',
      title: 'Order #42',
      subtitle: 'Delivered',
    });

    // addReaction / removeReaction accept EmojiValue objects.
    const thumbsUp: ChatEmojiValue = {
      name: 'thumbs_up',
      toJSON: () => ':thumbs_up:',
      toString: () => ':thumbs_up:',
    };
    await adapter.addReaction(threadId, 'msg_v4_1', thumbsUp);
    await adapter.removeReaction(threadId, 'msg_v4_1', thumbsUp);

    expect(sentBodies[0]).toEqual({ accountId: 'acc_v4', message: 'From AST' });
    expect(sentBodies[1]).toEqual({ accountId: 'acc_v4', message: 'Order #42 has shipped' });
    expect(sentBodies[2]).toEqual({ accountId: 'acc_v4', text: 'Order #42\nDelivered' });
    expect(sentBodies[3]).toEqual({ accountId: 'acc_v4', emoji: 'thumbs_up' });

    // parseMessage produces Chat SDK v4 mdast Root, links, subject, and toJSON().
    const parsed = adapter.parseMessage({
      id: 'm_1',
      platform: 'instagram',
      accountId: 'acc_v4',
      conversationId: 'conv_v4',
      text: 'Check this out',
      senderId: 'u_1',
      senderName: 'Ada',
      timestamp: '2026-12-09T18:00:00.000Z',
      attachments: [{ type: 'image', url: 'https://cdn.example.test/photo.jpg' }],
    });
    expect(parsed.formatted).toEqual({
      type: 'root',
      children: [{ type: 'paragraph', children: [{ type: 'text', value: 'Check this out' }] }],
    });
    expect(parsed.links).toEqual([]);
    expect(await parsed.subject).toBeNull();
    expect(parsed.toJSON()).toMatchObject({
      _type: 'chat:Message',
      id: 'm_1',
      threadId: 'zumpo:instagram:acc_v4:conv_v4',
      text: 'Check this out',
      metadata: {
        dateSent: '2026-12-09T18:00:00.000Z',
        edited: false,
      },
      attachments: [{ type: 'image', url: 'https://cdn.example.test/photo.jpg' }],
    });
  });

  it('packs cleanly via pnpm pack with version 0.3.0 and resolved @zumpo/sdk dependency', () => {
    const pkgRoot = fileURLToPath(new URL('..', import.meta.url));
    const packDir = mkdtempSync(join(tmpdir(), 'zumpo-chat-pack-'));
    tempDirs.push(packDir);
    execFileSync('pnpm', ['pack', '--pack-destination', packDir], { cwd: pkgRoot, stdio: 'pipe' });
    const tgz = readdirSync(packDir).find((f) => f.endsWith('.tgz'));
    expect(tgz).toBeDefined();
    execFileSync('tar', ['-xzf', join(packDir, tgz!), '-C', packDir]);
    const pkgDir = join(packDir, 'package');
    const manifest = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as {
      name: string;
      version: string;
      homepage: string;
      repository: { url: string };
      bugs: { url: string };
      main: string;
      types: string;
      dependencies: Record<string, string>;
    };
    expect(manifest.name).toBe('@zumpo/chat-sdk-adapter');
    expect(manifest.version).toBe('0.3.0');
    expect(manifest.homepage).toBe('https://docs.zumpo.io/chat-sdk-adapter');
    expect(manifest.repository.url).toBe('https://github.com/Zumpo/chat-sdk-adapter.git');
    expect(manifest.bugs.url).toBe('https://github.com/Zumpo/chat-sdk-adapter/issues');
    expect(manifest.main).toBe('./dist/index.js');
    expect(manifest.types).toBe('./dist/index.d.ts');
    expect(manifest.dependencies['@zumpo/sdk']).not.toContain('workspace:');
  }, 120_000);
});
