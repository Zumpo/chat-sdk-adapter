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
  type ChatMessage,
  type ChatReactionEvent,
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

  it('packs cleanly via pnpm pack with version 0.2.0 and resolved @zumpo/sdk dependency', () => {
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
      main: string;
      types: string;
      dependencies: Record<string, string>;
    };
    expect(manifest.name).toBe('@zumpo/chat-sdk-adapter');
    expect(manifest.version).toBe('0.2.0');
    expect(manifest.main).toBe('./dist/index.js');
    expect(manifest.types).toBe('./dist/index.d.ts');
    expect(manifest.dependencies['@zumpo/sdk']).toBe('^0.4.0');
  }, 120_000);
});
