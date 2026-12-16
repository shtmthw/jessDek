import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../src/db.js';
import {
  MAX_SEALED_BODY_BYTES,
  MAX_SEALED_DETAILS_BYTES,
  MESSAGE_SIGNATURE_BYTES,
} from '../src/services/messages.js';
import {
  Client,
  SEND_SEALED,
  connect,
  ensureDevice,
  fakeSealed,
  fakeSignature,
  groupWith,
  makeEpoch,
  newApp,
  newMessageId,
  photoFile,
  readyEpoch,
  resetDb,
  sentOk,
  signIn,
  signUp,
  videoFile,
  type GqlResult,
} from './helpers.js';

/**
 * What the server holds about a message once it's ciphertext (CRYPTO.md §3, message encryption
 * step 5), attacked through the real server. It can't read a message or check a signature (the
 * browsers do, seal.attacks.test.ts in the web app), so what it must hold is the routing: who the
 * sending device is, which key it was sealed under, and the exact shape of what it stores.
 */

let app: FastifyInstance;
beforeAll(async () => {
  app = await newApp();
});
afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});
beforeEach(resetDb);

const code = (res: GqlResult) => res.errors?.[0]?.extensions?.code;
const field = (res: GqlResult) => res.errors?.[0]?.extensions?.field;
const b64 = (n: number) => randomBytes(n).toString('base64');
/** A sealed part of exactly `n` bytes (the server only looks at its shape). */
const sealedOf = (n: number) => b64(n);

/** Alice and Bob in a chat nobody has sent in: nobody has a key for it yet. */
async function quiet() {
  const [alice, bob] = [new Client(app), new Client(app)];
  await signUp(alice, 'alice');
  await signUp(bob, 'bob');
  const chat = await groupWith(alice, 'Quiet', [bob]);
  return { alice, bob, chat: chat.id };
}

const count = () => prisma.message.count();

describe('attack: a plaintext message, or one without its ciphertext', () => {
  it('fails: the old shape, with a body, is no longer accepted', async () => {
    const { alice, chat } = await quiet();
    await readyEpoch(alice, chat);
    const old = `mutation($c: ID!) { sendMessage(id: "${newMessageId()}", conversationId: $c, body: "hello") { id } }`;
    const res = await alice.gql(old, { c: chat });
    // An out-of-date tab is told to reload, not shown the schema's own sentence (outdated.ts): its
    // old code shows graphQLErrors[0].message verbatim.
    expect(code(res)).toBe('OUTDATED_CLIENT');
    expect(res.errors?.[0]?.message).toMatch(/reload/i);
    expect(res.data?.sendMessage).toBeFalsy();
    expect(await count()).toBe(0);
    // A body next to the sealed fields is refused too: there is no argument for it.
    const both = `mutation($id: ID!, $c: ID!, $b: String!, $s: String!) { sendMessage(id: $id, conversationId: $c, epoch: 1, sealedBody: $b, signature: $s, body: "hello") { id } }`;
    const res2 = await alice.gql(both, {
      id: newMessageId(),
      c: chat,
      b: fakeSealed(),
      s: fakeSignature(),
    });
    expect(code(res2)).toBe('OUTDATED_CLIENT');
    expect(await count()).toBe(0);
  });

  it('fails: a plaintext body in any shape is refused, and nothing is stored', async () => {
    const { alice, chat } = await quiet();
    await readyEpoch(alice, chat);
    const plain = 'the sealed phrase is hunter2';
    const shapes: Record<string, string> = {
      'the removed argument': `mutation($c: ID!) { sendMessage(id: "${newMessageId()}", conversationId: $c, body: ${JSON.stringify(plain)}) { id } }`,
      'under an alias': `mutation($c: ID!) { send: sendMessage(id: "${newMessageId()}", conversationId: $c, body: ${JSON.stringify(plain)}) { id } }`,
      'beside the sealed fields': `mutation($id: ID!, $c: ID!) { sendMessage(id: $id, conversationId: $c, epoch: 1, sealedBody: "${fakeSealed()}", signature: "${fakeSignature()}", body: ${JSON.stringify(plain)}) { id } }`,
      'as a field of the answer (an old tab selects `body`)': `mutation($id: ID!, $c: ID!) { sendMessage(id: $id, conversationId: $c, epoch: 1, sealedBody: "${fakeSealed()}", signature: "${fakeSignature()}") { id body } }`,
      'inside an attachment (an old tab sends `name`)': `mutation($id: ID!, $c: ID!) { sendMessage(id: $id, conversationId: $c, epoch: 1, sealedBody: "${fakeSealed()}", signature: "${fakeSignature()}", attachments: [{ kind: IMAGE, size: 1, sealed: "${fakeSealed()}", name: ${JSON.stringify(plain)} }]) { id } }`,
    };
    for (const [name, query] of Object.entries(shapes)) {
      const res = await alice.gql(query, { id: newMessageId(), c: chat });
      // Every one fails validation: the schema has nowhere to put a plaintext body, and each is an
      // out-of-date tab's sendMessage, so each is told to reload.
      expect(res.errors, name).toBeDefined();
      expect(code(res), name).toBe('OUTDATED_CLIENT');
      expect(res.errors?.[0]?.message, name).toMatch(/reload/i);
      expect(res.data?.sendMessage, name).toBeFalsy();
    }
    expect(await count()).toBe(0);
  });

  it('control: and the sealed shape goes through', async () => {
    const { alice, chat } = await quiet();
    sentOk(await alice.send(chat));
    expect(await count()).toBe(1);
  });
});

describe('attack: a message from the wrong device', () => {
  it('fails: the sending device can’t be named by the request', async () => {
    const { alice, chat } = await quiet();
    const phone = new Client(app);
    await signIn(phone, 'alice');
    const laptopDevice = await ensureDevice(alice);
    const phoneDevice = await ensureDevice(phone);
    // An epoch both devices hold, so either could send under it.
    expect(await makeEpoch(alice, chat, 1, [phoneDevice])).toBe(1);

    const forged = `mutation($id: ID!, $c: ID!, $d: ID!, $b: String!, $s: String!) { sendMessage(id: $id, conversationId: $c, epoch: 1, sealedBody: $b, signature: $s, senderDeviceId: $d) { id } }`;
    const res = await alice.gql(forged, {
      id: newMessageId(),
      c: chat,
      d: phoneDevice,
      b: fakeSealed(),
      s: fakeSignature(),
    });
    expect(res.errors).toBeDefined(); // there's no such argument
    expect(await count()).toBe(0);

    // Each session's message is stamped with its own device, whatever else the user has.
    const fromLaptop = sentOk(await alice.send(chat, { epoch: 1 }));
    const fromPhone = sentOk(await phone.send(chat, { epoch: 1 }));
    expect(fromLaptop.senderDeviceId).toBe(laptopDevice);
    expect(fromPhone.senderDeviceId).toBe(phoneDevice);
  });

  it('fails: a session without a device', async () => {
    const { alice, chat } = await quiet();
    const bare = new Client(app);
    await signIn(bare, 'alice');
    await readyEpoch(alice, chat);
    const res = await bare.gql(SEND_SEALED, {
      id: newMessageId(),
      c: chat,
      e: 1,
      b: fakeSealed(),
      s: fakeSignature(),
    });
    expect(code(res)).toBe('FORBIDDEN');
    expect(await count()).toBe(0);
  });

  it('fails: a device that was removed under a session that is still live', async () => {
    const { alice, chat } = await quiet();
    const device = await ensureDevice(alice);
    await readyEpoch(alice, chat);
    expect(code(await alice.send(chat, { epoch: 1 }))).toBeUndefined(); // control
    await prisma.device.update({ where: { id: device }, data: { removedAt: new Date() } });
    expect(code(await alice.send(chat, { epoch: 1 }))).toBe('FORBIDDEN');
    expect(await count()).toBe(1);
  });

  it('a message keeps its device after the device is removed', async () => {
    const { alice, chat } = await quiet();
    const device = await ensureDevice(alice);
    const sent = sentOk(await alice.send(chat));
    await prisma.device.update({ where: { id: device }, data: { removedAt: new Date() } });
    const stored = await prisma.message.findUniqueOrThrow({ where: { id: sent.id } });
    expect(stored.senderDeviceId).toBe(device);
  });
});

describe('attack: a message under the wrong key', () => {
  it('fails: another member’s epoch, with the same number', async () => {
    const { alice, bob, chat } = await quiet();
    expect(await makeEpoch(bob, chat, 1)).toBe(1);
    await ensureDevice(alice);
    // Alice has no key for this chat; Bob's key 1 isn't hers, though its number is.
    const res = await alice.send(chat, { epoch: 1 });
    expect(code(res)).toBe('BAD_USER_INPUT');
    expect(field(res)).toBe('epoch');
    expect(await count()).toBe(0);
    expect(code(await bob.send(chat, { epoch: 1 }))).toBeUndefined(); // control
  });

  it('fails: an epoch that doesn’t exist', async () => {
    const { alice, chat } = await quiet();
    await readyEpoch(alice, chat);
    for (const epoch of [2, 99, 2147483647]) {
      const res = await alice.send(chat, { epoch });
      expect(code(res), String(epoch)).toBe('BAD_USER_INPUT');
      expect(field(res)).toBe('epoch');
    }
    for (const epoch of [0, -1, 0x1_0000_0000, 1.5]) {
      // (Some are refused by GraphQL itself as not being an Int, the rest by the server.)
      expect((await alice.send(chat, { epoch })).errors, String(epoch)).toBeDefined();
    }
    expect(await count()).toBe(0);
  });

  it('fails: an epoch of another chat', async () => {
    const { alice, bob, chat } = await quiet();
    const other = await groupWith(alice, 'Other', [bob]);
    await makeEpoch(alice, other.id, 1);
    await ensureDevice(alice);
    // Alice's key 1 for the other chat isn't her key 1 for this one.
    const res = await alice.send(chat, { epoch: 1 });
    expect(code(res)).toBe('BAD_USER_INPUT');
    expect(field(res)).toBe('epoch');
    expect(code(await alice.send(other.id, { epoch: 1 }))).toBeUndefined(); // control
    expect(await count()).toBe(1);
  });

  it('fails: an epoch that isn’t ready (envelopes missing)', async () => {
    const { alice, chat } = await quiet();
    const device = await ensureDevice(alice);
    const made = await alice.gql(
      `mutation($c: ID!, $a: String!, $s: String!, $r: [ID!]!) {
        createKeyEpoch(conversationId: $c, number: 1, announcement: $a, signature: $s, recipientDeviceIds: $r) { id ready }
      }`,
      { c: chat, a: b64(300), s: fakeSignature(), r: [device] },
    );
    expect(made.data!.createKeyEpoch.ready).toBe(false);
    const res = await alice.send(chat, { epoch: 1 });
    expect(code(res)).toBe('BAD_USER_INPUT');
    expect(field(res)).toBe('epoch');
    expect(await count()).toBe(0);

    // Once its envelope is in, the same send works.
    await alice.gql(
      `mutation($e: ID!, $l: [KeyEnvelopeInput!]!) { addKeyEnvelopes(epochId: $e, envelopes: $l) { ready } }`,
      { e: made.data!.createKeyEpoch.id, l: [{ deviceId: device, envelope: b64(1725) }] },
    );
    expect(code(await alice.send(chat, { epoch: 1 }))).toBeUndefined();
  });

  it('fails: an epoch that wasn’t sealed to the sending device', async () => {
    const { alice, chat } = await quiet();
    const phone = new Client(app);
    await signIn(phone, 'alice');
    await ensureDevice(alice);
    // The phone makes key 1 and seals it to itself only: the laptop never got it.
    expect(await makeEpoch(phone, chat, 1)).toBe(1);
    const res = await alice.send(chat, { epoch: 1 });
    expect(code(res)).toBe('BAD_USER_INPUT');
    expect(field(res)).toBe('epoch');
    expect(await count()).toBe(0);
    expect(code(await phone.send(chat, { epoch: 1 }))).toBeUndefined(); // control
  });
});

describe('attack: a message under an older key (step 7)', () => {
  /** Alice's laptop (`alice`) and phone; the phone makes her key 2 for the chat, sealed to both. */
  async function rotated() {
    const { alice, bob, chat } = await quiet();
    const laptop = await ensureDevice(alice);
    expect(await makeEpoch(alice, chat, 1)).toBe(1);
    const phone = new Client(app);
    await signIn(phone, 'alice');
    const phoneDevice = await ensureDevice(phone);
    const made = await phone.gql(
      `mutation($c: ID!, $a: String!, $s: String!, $r: [ID!]!) {
        createKeyEpoch(conversationId: $c, number: 2, announcement: $a, signature: $s, recipientDeviceIds: $r) { id }
      }`,
      { c: chat, a: b64(300), s: fakeSignature(), r: [phoneDevice, laptop] },
    );
    const fill = () =>
      phone.gql(
        `mutation($e: ID!, $l: [KeyEnvelopeInput!]!) { addKeyEnvelopes(epochId: $e, envelopes: $l) { ready } }`,
        {
          e: made.data!.createKeyEpoch.id,
          l: [phoneDevice, laptop].map((d) => ({ deviceId: d, envelope: b64(1725) })),
        },
      );
    return { alice, bob, chat, fill };
  }

  it('fails: once a newer key is ready, nothing more goes under the old one', async () => {
    const { alice, chat, fill } = await rotated();
    // Key 2 isn't ready yet (its envelopes are still on the way): key 1 is still the one to use.
    expect(code(await alice.send(chat, { epoch: 1 }))).toBeUndefined();
    await fill();
    const res = await alice.send(chat, { epoch: 1 });
    expect(code(res)).toBe('CONFLICT');
    expect(field(res)).toBe('epoch');
    expect(res.errors![0]!.extensions!.reason).toBe('STALE_EPOCH');
    expect(await count()).toBe(1);
    expect(code(await alice.send(chat, { epoch: 2 }))).toBeUndefined(); // control
    expect(await count()).toBe(2);
  });

  it('a message already stored under the old key, sent again, still gets the stored one', async () => {
    const { alice, chat, fill } = await rotated();
    const again = {
      epoch: 1,
      id: newMessageId(),
      sealedBody: fakeSealed(),
      signature: fakeSignature(),
    };
    const first = sentOk(await alice.send(chat, again));
    await fill();
    // A retry after a lost answer: the same bytes, so the same message, not a refusal.
    expect(sentOk(await alice.send(chat, again)).id).toBe(first.id);
    expect(await count()).toBe(1);
  });

  it('another member’s newer key doesn’t make the sender’s own stale', async () => {
    const { alice, bob, chat, fill } = await rotated();
    await fill();
    expect(await makeEpoch(bob, chat, 1)).toBe(1);
    expect(await makeEpoch(bob, chat, 2)).toBe(2);
    expect(await makeEpoch(bob, chat, 3)).toBe(3);
    expect(code(await alice.send(chat, { epoch: 2 }))).toBeUndefined();
    expect(code(await bob.send(chat, { epoch: 3 }))).toBeUndefined();
  });
});

describe('attack: a signature or ciphertext of the wrong shape', () => {
  it('fails: a signature that isn’t exactly 4627 bytes, or isn’t canonical base64', async () => {
    const { alice, chat } = await quiet();
    const good = b64(MESSAGE_SIGNATURE_BYTES);
    const bad: string[] = [
      '',
      b64(1),
      b64(MESSAGE_SIGNATURE_BYTES - 1),
      b64(MESSAGE_SIGNATURE_BYTES + 1),
      b64(2 * MESSAGE_SIGNATURE_BYTES),
      good.slice(0, -4), // cut short
      `${good}A`, // not a whole number of groups
      good.replace(/.$/, '!'),
      ` ${good}`,
      `${good}\n`,
      good.replace(/\+|\//, '-'), // base64url, not base64
    ];
    // A second spelling of the same bytes: the last base64 character of 4627 bytes has spare bits.
    const canonical = Buffer.alloc(MESSAGE_SIGNATURE_BYTES).toString('base64');
    expect(canonical.endsWith('AA==')).toBe(true);
    bad.push(`${canonical.slice(0, -3)}B==`);
    await readyEpoch(alice, chat);
    for (const signature of bad) {
      const res = await alice.send(chat, { signature });
      expect(code(res), signature.slice(0, 20)).toBe('BAD_USER_INPUT');
      expect(field(res)).toBe('signature');
    }
    expect(await count()).toBe(0);
    expect(code(await alice.send(chat, { signature: good }))).toBeUndefined(); // control
  });

  it('fails: a sealed body that isn’t 12 + n × 256 + 16 bytes, or is over 16 KiB', async () => {
    const { alice, chat } = await quiet();
    await readyEpoch(alice, chat);
    const bad = [
      0,
      1,
      12 + 16, // an empty payload: no padding step
      283,
      285,
      284 + 255,
      284 + 257,
      28 + 3 * 256 + 1,
      MAX_SEALED_BODY_BYTES - 1,
      MAX_SEALED_BODY_BYTES + 1,
      MAX_SEALED_BODY_BYTES + 256, // the next step over
      MAX_SEALED_BODY_BYTES + 28 + 256 * 64,
    ];
    for (const n of bad) {
      const res = await alice.send(chat, { sealedBody: n ? sealedOf(n) : '' });
      expect(code(res), String(n)).toBe('BAD_USER_INPUT');
      expect(field(res)).toBe('sealedBody');
    }
    expect(await count()).toBe(0);
    // Controls: the smallest, one in the middle, and the largest.
    for (const n of [284, 28 + 5 * 256, MAX_SEALED_BODY_BYTES])
      expect(code(await alice.send(chat, { sealedBody: sealedOf(n) })), String(n)).toBeUndefined();
    expect(await count()).toBe(3);
  });

  it('fails: sealed details that aren’t 12 + n × 256 + 16 bytes, or are over 4 KiB', async () => {
    const { alice, chat } = await quiet();
    await readyEpoch(alice, chat);
    const bad = [
      0,
      1,
      283,
      285,
      284 + 255,
      MAX_SEALED_DETAILS_BYTES + 1,
      MAX_SEALED_DETAILS_BYTES + 256,
    ];
    for (const n of bad) {
      const res = await alice.send(chat, {
        attachments: [photoFile({ sealed: n ? sealedOf(n) : '' })],
      });
      expect(code(res), String(n)).toBe('BAD_USER_INPUT');
      expect(field(res)).toBe('attachments');
    }
    // One bad file among good ones spoils the message.
    const mixed = await alice.send(chat, {
      attachments: [photoFile(), photoFile({ sealed: sealedOf(300) })],
    });
    expect(code(mixed)).toBe('BAD_USER_INPUT');
    expect(await count()).toBe(0);
    expect(await prisma.attachment.count()).toBe(0);
    for (const n of [284, MAX_SEALED_DETAILS_BYTES])
      expect(
        code(await alice.send(chat, { attachments: [photoFile({ sealed: sealedOf(n) })] })),
        String(n),
      ).toBeUndefined();
  });

  it('fails: plain bytes that aren’t canonical base64 where ciphertext belongs', async () => {
    const { alice, chat } = await quiet();
    await readyEpoch(alice, chat);
    const sealed = fakeSealed();
    for (const bad of [
      `${sealed.slice(0, -1)}!`,
      ` ${sealed}`,
      `${sealed}\n`,
      sealed.replace(/\+|\//, '_'),
      'hello',
      'hello world, this is plain text'.padEnd(284, 'x'),
    ]) {
      const res = await alice.send(chat, { sealedBody: bad });
      expect(code(res), bad.slice(0, 20)).toBe('BAD_USER_INPUT');
    }
    expect(await count()).toBe(0);
  });
});

describe('what the server still limits in a file', () => {
  it('fails: a video without a poster size, or a photo with one', async () => {
    const { alice, chat } = await quiet();
    await readyEpoch(alice, chat);
    for (const attachments of [
      [videoFile({ posterSize: null })],
      [videoFile({ posterSize: 0 })],
      [photoFile({ posterSize: 400 })],
    ]) {
      const res = await alice.send(chat, { attachments });
      expect(code(res)).toBe('BAD_USER_INPUT');
    }
    expect(await count()).toBe(0);
  });
});

describe('what the chat’s rules still hold for a sealed message', () => {
  it('fails: someone who isn’t in the chat, without saying it exists', async () => {
    const { alice, chat } = await quiet();
    const eve = new Client(app);
    await signUp(eve, 'eve');
    await readyEpoch(alice, chat);
    await ensureDevice(eve);
    const res = await eve.send(chat, { epoch: 1 });
    expect(code(res)).toBe('NOT_FOUND');
    expect(await count()).toBe(0);
  });

  it('fails: a blocked person in a direct chat, either way', async () => {
    const [a, b] = [new Client(app), new Client(app)];
    await signUp(a, 'alice');
    await signUp(b, 'bob');
    const chat = await connect(a, b);
    const bob = (await b.gql(`{ me { id } }`)).data!.me.id;
    await a.gql(`mutation($u: ID!) { blockUser(userId: $u) { id } }`, { u: bob });
    const before = await count();
    expect(code(await a.send(chat.id))).toBe('FORBIDDEN');
    expect(code(await b.send(chat.id))).toBe('FORBIDDEN');
    expect(await count()).toBe(before);
  });

  it('fails: a second message, files, or a reply in a message request', async () => {
    const [a, b] = [new Client(app), new Client(app)];
    await signUp(a, 'alice');
    await signUp(b, 'bob');
    const chat = (await a.gql(`mutation { startDirect(username: "bob") { id } }`)).data!.startDirect
      .id as string;
    expect(code(await a.send(chat, { attachments: [photoFile()] }))).toBe('BAD_USER_INPUT');
    sentOk(await a.send(chat));
    expect(code(await a.send(chat))).toBe('FORBIDDEN');
    expect(await count()).toBe(1);
  });
});

describe('the message that holds an attachment (a device asked for a file it has no message for)', () => {
  const ASK = `query($a: ID!) { messageOfAttachment(attachmentId: $a) { id conversationId replyToId sealedBody signature attachments { id sealed } } }`;

  it('gives a member the whole sealed message, with its reply link', async () => {
    const { alice, bob, chat } = await quiet();
    await readyEpoch(alice, chat);
    const first = sentOk(await alice.send(chat));
    const sent = await alice.send(chat, { attachments: [photoFile()], replyToId: first.id });
    const stored = sentOk(sent);
    const attachmentId = (sent.data!.sendMessage as { attachments: { id: string }[] })
      .attachments[0]!.id;
    for (const member of [alice, bob]) {
      const res = await member.gql(ASK, { a: attachmentId });
      expect(res.errors).toBeUndefined();
      expect(res.data!.messageOfAttachment).toMatchObject({
        id: stored.id,
        conversationId: chat,
        replyToId: first.id,
        attachments: [{ id: attachmentId }],
      });
    }
  });

  it('fails: someone outside the chat, in the same words as for an id that doesn’t exist', async () => {
    const { alice, chat } = await quiet();
    await readyEpoch(alice, chat);
    const sent = await alice.send(chat, { attachments: [photoFile()] });
    sentOk(sent);
    const attachmentId = (sent.data!.sendMessage as { attachments: { id: string }[] })
      .attachments[0]!.id;
    const eve = new Client(app);
    await signUp(eve, 'eve');
    const outsider = await eve.gql(ASK, { a: attachmentId });
    const missing = await eve.gql(ASK, { a: 'no-such-attachment' });
    expect(code(outsider)).toBe('NOT_FOUND');
    expect(outsider.errors![0]!.message).toBe(missing.errors![0]!.message);
    expect(outsider.data).toBeNull();
  });
});
