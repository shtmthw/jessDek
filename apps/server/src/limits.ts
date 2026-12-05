import {
  GraphQLError,
  Kind,
  parse,
  type ASTVisitor,
  type DocumentNode,
  type FragmentDefinitionNode,
  type SelectionSetNode,
  type Source,
  type ValidationContext,
} from 'graphql';

/**
 * Limits on the shape of a GraphQL operation (HARDENING.md §3), for HTTP and the WebSocket alike.
 * The schema has a loop (`Message.replyTo` is a Message), and every field can be asked for many
 * times under aliases or through fragments that spread other fragments, so a small request could
 * otherwise make the server do a huge amount of work. The web app's own operations stay far
 * inside these (checked by `apps/web/src/lib/gql.limits.test.ts`).
 */
export const LIMITS = {
  /** Nested selections, counting fields only (fragments add no depth). */
  depth: 10,
  /** Fields in one operation once every fragment is expanded where it is used. */
  fields: 1000,
  /**
   * Fields asked for under another name (`a1: conversations`). Aliases are how one request asks
   * for the same expensive field hundreds of times; the app uses none.
   */
  aliases: 15,
  /** Top-level fields in one operation (each one is its own database work). */
  rootFields: 10,
  /** Lexical tokens in a request (graphql-js stops parsing past this). */
  tokens: 4000,
} as const;

export interface Shape {
  depth: number;
  fields: number;
  aliases: number;
  rootFields: number;
}

/**
 * The depth and expanded field count of a selection set. Stops counting once `stopAt` fields are
 * seen, so a fragment bomb (each fragment spreading the next twice) costs nothing to measure.
 * Introspection (`__schema`, `__type`) is skipped: production turns it off anyway.
 */
export function measure(
  selectionSet: SelectionSetNode,
  fragments: ReadonlyMap<string, FragmentDefinitionNode>,
  stopAt = LIMITS.fields + 1,
): Shape {
  const total = { fields: 0, visits: 0, aliases: 0 };
  // Every selection walked counts toward a stop too, so spreads of fragments that hold nothing
  // counted (only introspection, say) can't make the walk itself exponential.
  const maxVisits = stopAt * 4;
  const walk = (set: SelectionSetNode, inside: ReadonlySet<string>): number => {
    let deepest = 0;
    for (const sel of set.selections) {
      if (total.fields >= stopAt) break;
      if (++total.visits > maxVisits) {
        total.fields = Math.max(total.fields, stopAt);
        break;
      }
      if (sel.kind === Kind.FIELD) {
        if (sel.name.value === '__schema' || sel.name.value === '__type') continue;
        total.fields += 1;
        if (sel.alias && sel.alias.value !== sel.name.value) total.aliases += 1;
        deepest = Math.max(deepest, 1 + (sel.selectionSet ? walk(sel.selectionSet, inside) : 0));
      } else if (sel.kind === Kind.INLINE_FRAGMENT) {
        deepest = Math.max(deepest, walk(sel.selectionSet, inside));
      } else {
        const name = sel.name.value;
        const fragment = fragments.get(name);
        // A cycle or an unknown fragment: graphql-js's own rules report those.
        if (!fragment || inside.has(name)) continue;
        deepest = Math.max(deepest, walk(fragment.selectionSet, new Set([...inside, name])));
      }
    }
    return deepest;
  };
  const depth = walk(selectionSet, new Set());
  return {
    depth,
    fields: total.fields,
    aliases: total.aliases,
    rootFields: rootFieldCount(selectionSet, fragments),
  };
}

/** Top-level fields, through fragments on the root type (bounded by the field walk's own cap). */
function rootFieldCount(
  set: SelectionSetNode,
  fragments: ReadonlyMap<string, FragmentDefinitionNode>,
  inside: ReadonlySet<string> = new Set(),
  budget = { left: LIMITS.fields * 4 },
): number {
  let count = 0;
  for (const sel of set.selections) {
    if (--budget.left < 0) return count + 1;
    if (sel.kind === Kind.FIELD) {
      if (!sel.name.value.startsWith('__')) count += 1;
    } else if (sel.kind === Kind.INLINE_FRAGMENT) {
      count += rootFieldCount(sel.selectionSet, fragments, inside, budget);
    } else {
      const fragment = fragments.get(sel.name.value);
      if (!fragment || inside.has(sel.name.value)) continue;
      count += rootFieldCount(
        fragment.selectionSet,
        fragments,
        new Set([...inside, sel.name.value]),
        budget,
      );
    }
  }
  return count;
}

const fragmentsOf = (doc: DocumentNode) =>
  new Map(
    doc.definitions
      .filter((d): d is FragmentDefinitionNode => d.kind === Kind.FRAGMENT_DEFINITION)
      .map((d) => [d.name.value, d]),
  );

/** The validation rule: every operation in the document within LIMITS. */
export function OperationLimitsRule(context: ValidationContext): ASTVisitor {
  const fragments = fragmentsOf(context.getDocument());
  return {
    OperationDefinition(op) {
      const { depth, fields, aliases, rootFields } = measure(op.selectionSet, fragments);
      if (depth > LIMITS.depth)
        context.reportError(
          new GraphQLError(`This request is nested too deeply (at most ${LIMITS.depth} levels)`, {
            nodes: op,
            extensions: { code: 'BAD_USER_INPUT' },
          }),
        );
      if (fields > LIMITS.fields)
        context.reportError(
          new GraphQLError(`This request asks for too many fields (at most ${LIMITS.fields})`, {
            nodes: op,
            extensions: { code: 'BAD_USER_INPUT' },
          }),
        );
      if (aliases > LIMITS.aliases)
        context.reportError(
          new GraphQLError(`This request uses too many aliases (at most ${LIMITS.aliases})`, {
            nodes: op,
            extensions: { code: 'BAD_USER_INPUT' },
          }),
        );
      if (rootFields > LIMITS.rootFields)
        context.reportError(
          new GraphQLError(
            `This request asks for too many things at once (at most ${LIMITS.rootFields})`,
            { nodes: op, extensions: { code: 'BAD_USER_INPUT' } },
          ),
        );
    },
  };
}

/** graphql-js's parser with the token cap. */
export const parseLimited = (source: string | Source) =>
  parse(source, { maxTokens: LIMITS.tokens });
