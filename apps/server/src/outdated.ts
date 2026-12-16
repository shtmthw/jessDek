import { GraphQLError, visit, type DocumentNode } from 'graphql';

/**
 * Tabs left open across the message-encryption release still send the old shapes: `sendMessage`
 * with a plaintext `body`, and `react` with a plain `emoji`. The new schema has neither, so their
 * request fails GraphQL validation — and the old tab shows whatever `graphQLErrors[0].message`
 * says, a technical sentence nobody can act on. For those two fields the failure is rewritten to
 * a line that tells the person to reload, carrying a stable code (`OUTDATED_CLIENT`) the new client
 * turns into the "Please reload" banner (apps/web/src/lib/outdated.ts).
 *
 * The rewrite only ever *replaces a validation error*: a request that fails validation never runs,
 * so a plaintext `body` in any shape is refused and nothing is stored or relayed. It can't let a
 * plaintext through, because the schema has nowhere to put one.
 */

/** What an out-of-date tab is shown (its old code shows the first error's message verbatim). */
export const OUTDATED_MESSAGE = 'jessDek was updated. Reload the page to keep chatting.';
/** The stable code the new client acts on (and the old one ignores). */
export const OUTDATED_CODE = 'OUTDATED_CLIENT';

/** The fields the release before encryption sent: the two whose failures say "reload". */
const OLD_FIELDS = new Set(['sendMessage', 'react']);

/** Whether this document goes near sending a message or a reaction (`sendMessage`, `react`). */
export function sendsMessages(document: DocumentNode): boolean {
  let found = false;
  visit(document, {
    Field(node) {
      if (OLD_FIELDS.has(node.name.value)) {
        found = true;
        return false; // no need to look inside this field
      }
    },
  });
  return found;
}

/** The one answer an out-of-date tab's message send or reaction gets. */
export const outdatedClientError = () =>
  new GraphQLError(OUTDATED_MESSAGE, { extensions: { code: OUTDATED_CODE } });
