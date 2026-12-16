import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../src/db.js';
import { SEALED_EMOJI_BYTES } from '../src/services/reactions.js';
import {
  Client,
  REACT_SEALED,
  ensureDevice,
  fakeSealedEmoji,
  fakeSignature,
  groupWith,
  makeEpoch,
  newApp,
  newReactionId,
  readyEpoch,
  resetDb,
  sentOk,
  signIn,
  signUp,
  type GqlResult,
} from './helpers.js';

/**
 * What the server holds about a reaction once it's sealed (CRYPTO.md §3, message encryption step 8),
 * attacked through the real server. It can't read the emoji or check the signature (the browsers do:
 * reactions.attacks.test.ts in the web app), so what it must hold is the routing: who the reacting
 * device is, which key it was sealed under, the exact shape of what it stores, and the reaction id.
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
const count = () => prisma.reaction.count();

/** Alice and Bob in a group, with one message from Alice; Bob has no key for the chat yet. */
async function chat() {
  const [alice, bob] = [new Client(app), new Client(app)];
  await signUp(alice, 'alice');
  await signUp(bob, 'bob');
  const group = await groupWith(alice, 'Trip', [bob]);
  const message = sentOk(await alice.send(group.id)).id;
  return { alice, bob, chat: group.id, message };
}

/** A sealed reaction as a browser sends it, under `epoch`. */
const sealed = (epoch: number, over: Record<string, unknown> = {}) => ({
  id: newReactionId(),
  epoch,
  sealedEmoji: fakeSealedEmoji(),
  signature: fakeSignature(),
  ...over,
});

describe('attack: a plain emoji, or a reaction without its ciphertext', () => {
  it('fails: the old shape, with an emoji, is no longer accepted', async () => {
    const { bob, chat: c, message } = await chat();
    await readyEpoch(bob, c);
    const old = `mutation($m: ID!) { react(messageId: $m, emoji: "❤️") { id } }`;
    const res = await bob.gql(old, { m: message });
    // The old tab is told to reload, not shown the schema's own sentence (outdated.ts): its old
    // code shows graphQLErrors[0].message verbatim.
    expect(code(res)).toBe('OUTDATED_CLIENT');
    expect(res.errors?.[0]?.message).toMatch(/reload/i);
    // An emoji beside the sealed fields is refused too: the input has no field for it. (It comes
    // through a variable, so it's a coercion error, not the document rewrite — still refused.)
    const both = await bob.gql(REACT_SEALED, { m: message, r: { ...sealed(1), emoji: '❤️' } });
    expect(both.errors).toBeDefined();
    expect(await count()).toBe(0);
  });

  it('fails: an emoji where the sealed emoji belongs', async () => {
    const { bob, chat: c, message } = await chat();
    for (const sealedEmoji of ['❤️', Buffer.from('❤️').toString('base64'), '']) {
      const res = await bob.react(c, message, { sealedEmoji });
      expect(code(res), sealedEmoji).toBe('BAD_USER_INPUT');
      expect(field(res)).toBe('sealedEmoji');
    }
    expect(await count()).toBe(0);
  });

  it('control: a sealed reaction is stored as it was sent', async () => {
    const { bob, chat: c, message } = await chat();
    const r = sealed(await (readyEpoch(bob, c) as Promise<number>));
    expect((await bob.gql(REACT_SEALED, { m: message, r })).errors).toBeUndefined();
    const row = await prisma.reaction.findFirstOrThrow({ include: { epoch: true } });
    expect(row.reactionId).toBe(r.id);
    expect(Buffer.from(row.sealedEmoji).toString('base64')).toBe(r.sealedEmoji);
    expect(Buffer.from(row.signature).toString('base64')).toBe(r.signature);
    expect(row.epoch.number).toBe(1);
    expect(row.epoch.conversationId).toBe(c);
    expect(row.deviceId).toBe(await ensureDevice(bob));
  });
});

describe('attack: a reaction of the wrong shape', () => {
  it('fails: a sealed emoji that isn’t exactly 284 bytes, or isn’t canonical base64', async () => {
    const { bob, chat: c, message } = await chat();
    expect(SEALED_EMOJI_BYTES).toBe(12 + 256 + 16);
    // One byte short or over, two steps (a long emoji would show its length), nothing at all.
    for (const n of [283, 285, 540, 28, 1]) {
      const res = await bob.react(c, message, { sealedEmoji: b64(n) });
      expect(code(res), String(n)).toBe('BAD_USER_INPUT');
      expect(field(res)).toBe('sealedEmoji');
    }
    // The same 284 bytes in another spelling of base64.
    const good = fakeSealedEmoji();
    for (const bad of [`${good}\n`, good.replace(/=*$/, ''), ` ${good}`]) {
      expect(code(await bob.react(c, message, { sealedEmoji: bad }))).toBe('BAD_USER_INPUT');
    }
    expect(await count()).toBe(0);
  });

  it('fails: a signature that isn’t exactly 4627 bytes', async () => {
    const { bob, chat: c, message } = await chat();
    for (const n of [4626, 4628, 64, 1]) {
      const res = await bob.react(c, message, { signature: b64(n) });
      expect(code(res), String(n)).toBe('BAD_USER_INPUT');
      expect(field(res)).toBe('signature');
    }
    expect(await count()).toBe(0);
  });

  it('fails: a reaction id that isn’t r_ and 16 bytes of base64url in its one spelling', async () => {
    const { bob, chat: c, message } = await chat();
    const good = newReactionId();
    const bad = [
      `m_${good.slice(2)}`, // a message's id
      good.slice(0, -1),
      `${good}A`,
      `${good.slice(0, -1)}B`, // the last character carries two bits: B isn't one of its spellings
      `r_${randomBytes(16).toString('base64')}`, // base64, not base64url, with padding
      '',
      'r_',
    ];
    for (const id of bad) {
      const res = await bob.react(c, message, { id });
      expect(code(res), id).toBe('BAD_USER_INPUT');
      expect(field(res), id).toBe('id');
    }
    expect(await count()).toBe(0);
    expect(code(await bob.react(c, message, { id: good }))).toBeUndefined(); // control
  });
});

describe('attack: a reaction from the wrong device', () => {
  it('fails: the reacting device can’t be named by the request', async () => {
    const { bob, chat: c, message } = await chat();
    const phone = new Client(app);
    await signIn(phone, 'bob');
    const laptopDevice = await ensureDevice(bob);
    const phoneDevice = await ensureDevice(phone);
    expect(await makeEpoch(bob, c, 1, [phoneDevice])).toBe(1);

    const forged = await bob.gql(REACT_SEALED, {
      m: message,
      r: { ...sealed(1), deviceId: phoneDevice },
    });
    expect(forged.errors).toBeDefined(); // there's no such field
    expect(await count()).toBe(0);

    // Each session's reaction is stamped with its own device.
    const fromLaptop = await bob.react(c, message, { epoch: 1 });
    expect(fromLaptop.data!.react.reactions[0].deviceId).toBe(laptopDevice);
    const fromPhone = await phone.react(c, message, { epoch: 1 });
    expect(fromPhone.data!.react.reactions[0].deviceId).toBe(phoneDevice);
  });

  it('fails: a session without a device, or with a removed one', async () => {
    const { bob, chat: c, message } = await chat();
    const bare = new Client(app);
    await signIn(bare, 'bob');
    await readyEpoch(bob, c);
    const res = await bare.gql(REACT_SEALED, { m: message, r: sealed(1) });
    expect(code(res)).toBe('FORBIDDEN');

    const device = await ensureDevice(bob);
    expect(code(await bob.react(c, message, { epoch: 1 }))).toBeUndefined(); // control
    await prisma.device.update({ where: { id: device }, data: { removedAt: new Date() } });
    expect(code(await bob.react(c, message, { epoch: 1 }))).toBe('FORBIDDEN');
    expect(await count()).toBe(1);
  });
});

describe('attack: a reaction under the wrong key', () => {
  it('fails: another member’s epoch with the same number (the author’s, say)', async () => {
    const { bob, chat: c, message } = await chat();
    await ensureDevice(bob);
    // Alice's key 1 for the chat exists (she sent the message), Bob has none.
    const res = await bob.react(c, message, { epoch: 1 });
    expect(code(res)).toBe('BAD_USER_INPUT');
    expect(field(res)).toBe('epoch');
    expect(await count()).toBe(0);
  });

  it('fails: an epoch of another chat', async () => {
    const { alice, bob, chat: c, message } = await chat();
    const other = await groupWith(alice, 'Other', [bob]);
    expect(await makeEpoch(bob, other.id, 1)).toBe(1);
    // Bob's key 1 for the other chat isn't his key for the message's chat.
    const res = await bob.react(c, message, { epoch: 1 });
    expect(code(res)).toBe('BAD_USER_INPUT');
    expect(field(res)).toBe('epoch');
    expect(await count()).toBe(0);
  });

  it('fails: an epoch that doesn’t exist or isn’t ready', async () => {
    const { bob, chat: c, message } = await chat();
    const device = await ensureDevice(bob);
    const made = await bob.gql(
      `mutation($c: ID!, $a: String!, $s: String!, $r: [ID!]!) {
        createKeyEpoch(conversationId: $c, number: 1, announcement: $a, signature: $s, recipientDeviceIds: $r) { id ready }
      }`,
      { c, a: b64(300), s: fakeSignature(), r: [device] },
    );
    expect(made.data!.createKeyEpoch.ready).toBe(false);
    for (const epoch of [1, 2]) {
      const res = await bob.react(c, message, { epoch });
      expect(code(res), String(epoch)).toBe('BAD_USER_INPUT');
      expect(field(res)).toBe('epoch');
    }
    expect(await count()).toBe(0);
  });

  it('fails: an epoch that wasn’t sealed to the reacting device', async () => {
    const { bob, chat: c, message } = await chat();
    const phone = new Client(app);
    await signIn(phone, 'bob');
    await ensureDevice(bob);
    // The phone makes key 1 and seals it to itself only: the laptop never got it.
    expect(await makeEpoch(phone, c, 1)).toBe(1);
    const res = await bob.react(c, message, { epoch: 1 });
    expect(code(res)).toBe('BAD_USER_INPUT');
    expect(field(res)).toBe('epoch');
    expect(await count()).toBe(0);
    expect(code(await phone.react(c, message, { epoch: 1 }))).toBeUndefined(); // control
  });

  it('fails: an older key than the reactor’s latest ready one (STALE_EPOCH)', async () => {
    const { bob, chat: c, message } = await chat();
    const device = await ensureDevice(bob);
    expect(await makeEpoch(bob, c, 1)).toBe(1);
    expect(code(await bob.react(c, message, { epoch: 1 }))).toBeUndefined();
    expect(await makeEpoch(bob, c, 2)).toBe(2);
    const res = await bob.react(c, message, { epoch: 1 });
    expect(code(res)).toBe('CONFLICT');
    expect(field(res)).toBe('epoch');
    expect(res.errors![0]!.extensions!.reason).toBe('STALE_EPOCH');
    const row = await prisma.reaction.findFirstOrThrow({ include: { epoch: true } });
    expect(row.epoch.number).toBe(1); // unchanged
    expect(code(await bob.react(c, message, { epoch: 2 }))).toBeUndefined(); // control
    expect(row.deviceId).toBe(device);
  });
});

describe('the same reaction again, and reaction ids', () => {
  it('the same reaction again changes nothing, and is told to nobody', async () => {
    const { bob, chat: c, message } = await chat();
    const r = sealed(await (readyEpoch(bob, c) as Promise<number>));
    const first = await bob.gql(REACT_SEALED, { m: message, r });
    await new Promise((done) => setTimeout(done, 5));
    const again = await bob.gql(REACT_SEALED, { m: message, r });
    expect(again.errors).toBeUndefined();
    expect(again.data!.react.reactions).toEqual(first.data!.react.reactions);
    expect(await count()).toBe(1);
  });

  it('fails: anything else under a reaction id already used for this reaction', async () => {
    const { bob, chat: c, message } = await chat();
    const phone = new Client(app);
    await signIn(phone, 'bob');
    const phoneDevice = await ensureDevice(phone);
    expect(await makeEpoch(bob, c, 1, [phoneDevice])).toBe(1);
    const r = sealed(1);
    expect((await bob.gql(REACT_SEALED, { m: message, r })).errors).toBeUndefined();

    const changes = [
      { ...r, sealedEmoji: fakeSealedEmoji() },
      { ...r, signature: fakeSignature() },
    ];
    for (const other of changes) {
      const res = await bob.gql(REACT_SEALED, { m: message, r: other });
      expect(code(res)).toBe('CONFLICT');
      expect(field(res)).toBe('id');
    }
    // The same bytes from another of Bob's devices aren't the same reaction either.
    expect(code(await phone.gql(REACT_SEALED, { m: message, r }))).toBe('CONFLICT');
    // Nor under another key.
    expect(await makeEpoch(bob, c, 2, [phoneDevice])).toBe(2);
    expect(code(await bob.gql(REACT_SEALED, { m: message, r: { ...r, epoch: 2 } }))).toBe(
      'CONFLICT',
    );
    const row = await prisma.reaction.findFirstOrThrow();
    expect(Buffer.from(row.sealedEmoji).toString('base64')).toBe(r.sealedEmoji);
  });

  it('fails: a reaction id another reaction has, on another message or by someone else', async () => {
    const { alice, bob, chat: c, message } = await chat();
    const second = sentOk(await alice.send(c)).id;
    const r = sealed(await (readyEpoch(bob, c) as Promise<number>));
    expect((await bob.gql(REACT_SEALED, { m: message, r })).errors).toBeUndefined();

    const onAnother = await bob.react(c, second, { id: r.id });
    expect(code(onAnother)).toBe('CONFLICT');
    expect(field(onAnother)).toBe('id');
    const bySomeoneElse = await alice.react(c, message, { id: r.id });
    expect(code(bySomeoneElse)).toBe('CONFLICT');
    expect(await count()).toBe(1);
  });

  it('a change of reaction replaces the row; removing it is a plain delete', async () => {
    const { bob, chat: c, message } = await chat();
    const first = await bob.react(c, message);
    const next = await bob.react(c, message);
    const [was, now] = [first, next].map((res) => res.data!.react.reactions[0]);
    expect(now.id).not.toBe(was.id);
    expect(await count()).toBe(1);
    expect((await bob.react(c, message, null)).data!.react.reactions).toEqual([]);
    expect(await count()).toBe(0);
  });
});

describe('what the API shows of a reaction', () => {
  it('has no emoji anywhere: not on a reaction, a chat-list preview or what a browser sends', async () => {
    const { bob } = await chat();
    const fieldsOf = async (type: string) => {
      const res = await bob.gql(
        `query($t: String!) { __type(name: $t) { fields { name } inputFields { name } } }`,
        { t: type },
      );
      const t = res.data!.__type;
      return [...(t.fields ?? []), ...(t.inputFields ?? [])].map((f: { name: string }) => f.name);
    };
    const sealedFields = [
      'deviceId',
      'epoch',
      'id',
      'reactedAt',
      'sealedEmoji',
      'signature',
      'user',
    ];
    expect((await fieldsOf('Reaction')).sort()).toEqual(sealedFields);
    expect((await fieldsOf('ReactionPreview')).sort()).toEqual([...sealedFields, 'message'].sort());
    expect((await fieldsOf('SealedReactionInput')).sort()).toEqual([
      'epoch',
      'id',
      'sealedEmoji',
      'signature',
    ]);
  });
});
