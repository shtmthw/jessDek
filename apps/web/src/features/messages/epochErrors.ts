/**
 * Why an epoch key was refused (epochKeys.ts). Apart from the cryptography, so code that only needs
 * to tell the reasons apart doesn't load the suite.
 */
export type EpochFailure =
  | 'MISSING' // the server has no such epoch
  | 'UNTRUSTED' // the device that made it isn't trusted here (unknown, rejected, changed)
  | 'PENDING' // the device that made it is waiting for approval here
  | 'SIGNED_OUT' // one of your own devices made it and was removed before this browser saw it
  | 'SIGNATURE' // the announcement's signature doesn't check out
  | 'MALFORMED' // the announcement doesn't decode
  | 'PLACE' // it's for another chat, owner, epoch or device than the one asked for
  | 'NO_ENVELOPE' // this device isn't among its recipients, or got no envelope
  | 'ENVELOPE' // the envelope isn't the one announced, or doesn't open
  | 'COMMITMENT' // the key isn't the one the announcement committed to
  | 'REMOVED'; // its maker was removed before the time it says it was made (trust.ts removedSince)

export class EpochError extends Error {
  constructor(readonly code: EpochFailure) {
    super(`Epoch key refused: ${code}`);
    this.name = 'EpochError';
  }
}
