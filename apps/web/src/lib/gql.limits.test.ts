import { Kind, type DocumentNode, type FragmentDefinitionNode } from 'graphql';
import { describe, expect, it } from 'vitest';
// The server's own limits (HARDENING.md §3), so the two can't drift apart.
import { LIMITS, measure } from '../../../server/src/limits';
import * as operations from './gql';

/**
 * Every operation this app sends must pass the server's limits on depth and field count, with room
 * to spare: a limit the app itself bumps into would break the app, not an attacker.
 */
const documents = Object.entries(operations).filter(
  (entry): entry is [string, DocumentNode] =>
    typeof entry[1] === 'object' && (entry[1] as { kind?: unknown })?.kind === Kind.DOCUMENT,
);

const shapes = documents.flatMap(([name, doc]) => {
  const fragments = new Map(
    doc.definitions
      .filter((d): d is FragmentDefinitionNode => d.kind === Kind.FRAGMENT_DEFINITION)
      .map((d) => [d.name.value, d]),
  );
  return doc.definitions
    .filter((d) => d.kind === Kind.OPERATION_DEFINITION)
    .map((op) => ({ name, ...measure(op.selectionSet, fragments) }));
});

describe('the app’s GraphQL operations', () => {
  it('are all found', () => {
    expect(shapes.length).toBeGreaterThan(40);
  });

  it.each(shapes)(
    '$name stays well inside the server’s limits',
    ({ depth, fields, aliases, rootFields }) => {
      expect(depth).toBeLessThanOrEqual(LIMITS.depth - 3);
      expect(fields).toBeLessThanOrEqual(LIMITS.fields / 2);
      expect(aliases).toBeLessThanOrEqual(LIMITS.aliases / 2);
      expect(rootFields).toBeLessThanOrEqual(LIMITS.rootFields / 2);
    },
  );
});
