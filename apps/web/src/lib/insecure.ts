/**
 * True when the browser doesn't treat this page as a secure context: plain HTTP on any address
 * but this machine's own (`http://localhost` and `127.0.0.1` count as secure, so development and
 * the default end-to-end runs show nothing). These are also exactly the pages without
 * `crypto.subtle`, which use the slower JavaScript cipher for photos and videos.
 *
 * `=== false`, not `!isSecureContext`: where the flag doesn't exist we can't tell, and a warning
 * that cries wolf is worse than none.
 */
export const isInsecureContext = (): boolean => globalThis.isSecureContext === false;

/** The one wording for every place that says so (sign-in, and the banner inside the app). */
export const INSECURE_TITLE = 'This connection isn’t secure';
export const INSECURE_BODY =
  'jessDek is open over plain HTTP. Anyone on this network can read your password and messages, take over your session, or change the app itself. Ask whoever runs this jessDek to serve it over HTTPS.';
/** The app's strip: two lines on a phone. The full reason is on the sign-in page. */
export const INSECURE_SHORT = 'Anyone on this network can read or change what you send.';
