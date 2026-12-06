# Known-answer test vectors

Third-party test vectors for the primitives in `../pqc.ts`, run by `../pqc.kat.test.ts`. They check
that the libraries we use give the answers the standards' authors expect, on every backend we ship.
They are data: **don't edit them**. To refresh one, download the upstream file again at a newer
commit and filter it the same way.

| File | Upstream | Commit | Used for |
| --- | --- | --- | --- |
| `wycheproof/aes_gcm_test.json` | [C2SP/wycheproof](https://github.com/C2SP/wycheproof) `testvectors_v1/aes_gcm_test.json` | `c0cfeee0654850a5f407628a00381e6e685227cd` | AES-256-GCM (both `aes256gcm` backends) |
| `acvp/ML-KEM-encapDecap-FIPS203/prompt.json` | [usnistgov/ACVP-Server](https://github.com/usnistgov/ACVP-Server) `gen-val/json-files/ML-KEM-encapDecap-FIPS203/prompt.json` | `c719d09ba78c58c8a2083f0967c23fafb2e088bc` | ML-KEM-1024 inputs |
| `acvp/ML-KEM-encapDecap-FIPS203/expectedResults.json` | the same folder, `expectedResults.json` | the same | ML-KEM-1024 expected outputs |
| `cfrg/mlkem1024_p384.json` | [cfrg/draft-irtf-cfrg-concrete-hybrid-kems](https://github.com/cfrg/draft-irtf-cfrg-concrete-hybrid-kems) `test-vectors.json` | `e76e1939fb5bec71d3d6c206de20ca2c008f1f80` | ML-KEM-1024 + P-384, the suite's `kem`, combiner included |

## What was filtered out

Only whole groups and whole tests were dropped; nothing inside a test was changed.

- **Wycheproof**: only the groups with a 256-bit key and a 96-bit (12-byte) IV, the shape
  `aes256gcm` uses. `numberOfTests` was set to the remaining count (66). The 18 tests in that
  group that carry additional authenticated data are kept, but not run: `aes256gcm` has no AAD
  parameter, because the transfer protocol uses none. The other 48 run. The 18 must be switched on
  (all 66 run, on both backends) in the same change that adds AAD to message encryption
  (CRYPTO.md §3).
- **ACVP**: only the ML-KEM-1024 groups, `tgId` 3 (encapsulation, the first 10 of 25 tests) and
  `tgId` 6 (decapsulation, all 10, which include implicit-rejection cases). The ACVP files are
  split into `prompt.json` (inputs) and `expectedResults.json` (outputs); tests pair up by
  `tcId`. The key-check groups, ML-KEM-512 and ML-KEM-768 were dropped.

- **CFRG**: only the `mlkem1024_p384` set (all 10 vectors), wrapped in an object that records the
  source and commit. The MLKEM768-P256 and MLKEM768-X25519 sets were dropped.

## Licences

- Wycheproof: Apache-2.0.
- ACVP-Server: no licence file; its README states that "the software developed by NIST employees
  is not subject to copyright protection within the United States".
- CFRG concrete hybrid KEMs: the repository's `LICENSE.md` defers to the IETF/IRTF contribution
  guidelines (the IETF Trust's legal provisions).
