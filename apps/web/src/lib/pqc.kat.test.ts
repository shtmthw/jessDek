// @vitest-environment node
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { ml_kem1024 } from '@noble/post-quantum/ml-kem.js';
import { aes256gcm, kem, sign } from './pqc';
import acvpInputs from './vectors/acvp/ML-KEM-encapDecap-FIPS203/prompt.json';
import acvpOutputs from './vectors/acvp/ML-KEM-encapDecap-FIPS203/expectedResults.json';
import wycheproofFile from './vectors/wycheproof/aes_gcm_test.json';
import cfrgFile from './vectors/cfrg/mlkem1024_p384.json';
import dsaKeyGenInputs from './vectors/acvp/ML-DSA-keyGen-FIPS204/prompt.json';
import dsaKeyGenOutputs from './vectors/acvp/ML-DSA-keyGen-FIPS204/expectedResults.json';
import dsaSigVerInputs from './vectors/acvp/ML-DSA-sigVer-FIPS204/prompt.json';
import dsaSigVerOutputs from './vectors/acvp/ML-DSA-sigVer-FIPS204/expectedResults.json';

/**
 * Known-answer tests: third-party vectors (see vectors/README.md) against the primitives the suite
 * is built from, so a bad build, a bad upgrade or a bad backend shows up here, not in the field.
 */

// ---- AES-256-GCM: Wycheproof ------------------------------------------------------------------

interface AeadVector {
  tcId: number;
  comment: string;
  key: string;
  iv: string;
  aad: string;
  msg: string;
  ct: string;
  tag: string;
  result: 'valid' | 'invalid' | 'acceptable';
}
interface AeadGroup {
  keySize: number;
  ivSize: number;
  tagSize: number;
  tests: AeadVector[];
}

const groups = (wycheproofFile as unknown as { testGroups: AeadGroup[] }).testGroups;
// The vendored groups are 256-bit keys with 12-byte IVs and 16-byte tags, which is what we use.
const shape = groups.map((g) => [g.keySize, g.ivSize, g.tagSize]);
const vectors = groups.flatMap((g) => g.tests);
const valid = vectors.filter((t) => t.result === 'valid');
const invalid = vectors.filter((t) => t.result === 'invalid');
const sealedOf = (t: AeadVector) => hexToBytes(t.ct + t.tag);
/** Vectors without AAD call `aes256gcm` the way media does: with no third argument at all. */
const aadOf = (t: AeadVector) => (t.aad === '' ? undefined : hexToBytes(t.aad));

describe('Wycheproof AES-256-GCM vectors', () => {
  it('are the shape the suite uses, and none was lost', () => {
    expect(shape).toEqual([[256, 96, 128]]);
    // All 66 of the group's vectors run; if a number moves, the vendored file changed.
    expect({ valid: valid.length, invalid: invalid.length }).toEqual({ valid: 39, invalid: 27 });
    // 18 of them carry AAD: the ones message encryption depends on.
    expect(vectors.filter((t) => t.aad !== '')).toHaveLength(18);
    expect(vectors.filter((t) => t.result === 'acceptable')).toEqual([]);
  });

  describe.each([
    ['WebCrypto', true],
    ['the JavaScript fallback for plain HTTP', false],
  ] as const)('with %s', (_name, native) => {
    it('seals every valid vector to the expected ciphertext and tag', async () => {
      for (const t of valid) {
        const aead = await aes256gcm(hexToBytes(t.key), native);
        const sealed = await aead.seal(hexToBytes(t.iv), hexToBytes(t.msg), aadOf(t));
        expect(bytesToHex(sealed), `tcId ${t.tcId}: ${t.comment}`).toBe(t.ct + t.tag);
      }
    });

    it('opens every valid vector to the expected message', async () => {
      for (const t of valid) {
        const aead = await aes256gcm(hexToBytes(t.key), native);
        const plain = await aead.open(hexToBytes(t.iv), sealedOf(t), aadOf(t));
        expect(bytesToHex(plain), `tcId ${t.tcId}: ${t.comment}`).toBe(t.msg);
      }
    });

    it('refuses every invalid vector', async () => {
      for (const t of invalid) {
        const aead = await aes256gcm(hexToBytes(t.key), native);
        await expect(
          aead.open(hexToBytes(t.iv), sealedOf(t), aadOf(t)),
          `tcId ${t.tcId}: ${t.comment}`,
        ).rejects.toThrow();
      }
    });
  });
});

// ---- ML-KEM-1024: NIST ACVP -------------------------------------------------------------------

interface KemGroup<T> {
  tgId: number;
  parameterSet?: string;
  function?: string;
  tests: ({ tcId: number } & T)[];
}
type Encaps = { ek: string; m: string };
type EncapsOut = { c: string; k: string };
type Decaps = { dk: string; c: string };
type DecapsOut = { k: string };

const inputs = (acvpInputs as unknown as { testGroups: KemGroup<Encaps & Decaps>[] }).testGroups;
const outputs = (acvpOutputs as unknown as { testGroups: KemGroup<EncapsOut & DecapsOut>[] })
  .testGroups;
const hex = (s: string) => hexToBytes(s.toLowerCase());

/** The group's tests, each paired with its expected output by `tcId`. */
function cases(tgId: number, fn: 'encapsulation' | 'decapsulation') {
  const given = inputs.find((g) => g.tgId === tgId)!;
  const wanted = outputs.find((g) => g.tgId === tgId)!;
  expect(given.parameterSet).toBe('ML-KEM-1024');
  expect(given.function).toBe(fn);
  return given.tests.map((t) => ({
    input: t,
    output: wanted.tests.find((o) => o.tcId === t.tcId)!,
  }));
}

describe('NIST ACVP ML-KEM-1024 vectors (ml_kem1024; the hybrid KEM builds on it)', () => {
  it('encapsulates to the expected ciphertext and shared secret', () => {
    const all = cases(3, 'encapsulation');
    expect(all).toHaveLength(10);
    for (const { input, output } of all) {
      const { cipherText, sharedSecret } = ml_kem1024.encapsulate(hex(input.ek), hex(input.m));
      expect(bytesToHex(cipherText), `tcId ${input.tcId}`).toBe(output.c.toLowerCase());
      expect(bytesToHex(sharedSecret), `tcId ${input.tcId}`).toBe(output.k.toLowerCase());
    }
  });

  it('decapsulates to the expected shared secret, including on altered ciphertexts', () => {
    const all = cases(6, 'decapsulation');
    expect(all).toHaveLength(10);
    for (const { input, output } of all) {
      const secret = ml_kem1024.decapsulate(hex(input.c), hex(input.dk));
      expect(bytesToHex(secret), `tcId ${input.tcId}`).toBe(output.k.toLowerCase());
    }
  });
});

// ---- ML-KEM-1024 + P-384, the suite's own KEM: CFRG concrete hybrid KEMs ---------------------

interface HybridVector {
  seed: string;
  randomness: string;
  encapsulation_key: string;
  decapsulation_key: string;
  ciphertext: string;
  shared_secret: string;
}
const hybrid = (cfrgFile as unknown as { vectors: HybridVector[] }).vectors;

describe("CFRG MLKEM1024-P384 vectors (the suite's `kem`, combiner included)", () => {
  it('has all ten vectors, the sizes the handshake uses', () => {
    expect(hybrid).toHaveLength(10);
    for (const t of hybrid) {
      expect(t.encapsulation_key.length / 2).toBe(kem.lengths.publicKey);
      expect(t.ciphertext.length / 2).toBe(kem.lengths.cipherText);
    }
  });

  it('makes the expected key pair from each seed', () => {
    for (const [i, t] of hybrid.entries()) {
      const { publicKey, secretKey } = kem.keygen(hexToBytes(t.seed));
      expect(bytesToHex(publicKey), `vector ${i}`).toBe(t.encapsulation_key);
      expect(bytesToHex(secretKey), `vector ${i}`).toBe(t.decapsulation_key);
    }
  });

  it('encapsulates to the expected ciphertext and shared secret', () => {
    for (const [i, t] of hybrid.entries()) {
      const { cipherText, sharedSecret } = kem.encapsulate(
        hexToBytes(t.encapsulation_key),
        hexToBytes(t.randomness),
      );
      expect(bytesToHex(cipherText), `vector ${i}`).toBe(t.ciphertext);
      expect(bytesToHex(sharedSecret), `vector ${i}`).toBe(t.shared_secret);
    }
  });

  it('decapsulates to the expected shared secret', () => {
    for (const [i, t] of hybrid.entries()) {
      const secret = kem.decapsulate(hexToBytes(t.ciphertext), hexToBytes(t.decapsulation_key));
      expect(bytesToHex(secret), `vector ${i}`).toBe(t.shared_secret);
    }
  });
});

// ---- ML-DSA-87: NIST ACVP (device keys) ---------------------------------------------------------

interface DsaGroup<T> {
  tgId: number;
  parameterSet?: string;
  signatureInterface?: string;
  preHash?: string;
  tests: T[];
}
const dsaGroup = <T>(file: unknown) => (file as { testGroups: DsaGroup<T>[] }).testGroups[0]!;
const byId = <T extends { tcId: number }>(tests: T[]) => new Map(tests.map((t) => [t.tcId, t]));

describe('NIST ACVP ML-DSA-87 vectors', () => {
  const keyGenIn = dsaGroup<{ tcId: number; seed: string }>(dsaKeyGenInputs);
  const keyGenOut = byId(
    dsaGroup<{ tcId: number; pk: string; sk: string }>(dsaKeyGenOutputs).tests,
  );
  const sigVerIn = dsaGroup<{
    tcId: number;
    pk: string;
    message: string;
    context: string;
    signature: string;
  }>(dsaSigVerInputs);
  const sigVerOut = byId(dsaGroup<{ tcId: number; testPassed: boolean }>(dsaSigVerOutputs).tests);

  it('are ML-DSA-87, the external pure interface the suite signs with', () => {
    expect([keyGenIn.parameterSet, keyGenIn.tests.length]).toEqual(['ML-DSA-87', 10]);
    expect([sigVerIn.parameterSet, sigVerIn.signatureInterface, sigVerIn.preHash]).toEqual([
      'ML-DSA-87',
      'external',
      'pure',
    ]);
    // 15 vectors, 3 valid and 12 tampered in different ways; if this moves, the file changed.
    const results = sigVerIn.tests.map((t) => sigVerOut.get(t.tcId)!.testPassed);
    expect(results.filter(Boolean)).toHaveLength(3);
    expect(results).toHaveLength(15);
  });

  it('keyGen: every seed gives the expected public and secret key (`sign.keygen`)', () => {
    for (const t of keyGenIn.tests) {
      const want = keyGenOut.get(t.tcId)!;
      const { publicKey, secretKey } = sign.keygen(hexToBytes(t.seed));
      expect(bytesToHex(publicKey).toUpperCase(), `tcId ${t.tcId}`).toBe(want.pk.toUpperCase());
      expect(bytesToHex(secretKey).toUpperCase(), `tcId ${t.tcId}`).toBe(want.sk.toUpperCase());
    }
  });

  it('sigVer: accepts exactly the valid signatures, with their context strings', () => {
    for (const t of sigVerIn.tests) {
      const ok = ml_dsa87.verify(hexToBytes(t.signature), hexToBytes(t.message), hexToBytes(t.pk), {
        context: hexToBytes(t.context),
      });
      expect(ok, `tcId ${t.tcId}`).toBe(sigVerOut.get(t.tcId)!.testPassed);
    }
  });
});
