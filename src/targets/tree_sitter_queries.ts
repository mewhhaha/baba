import type {
  BabaMetadata,
  GeneratedFile,
  TreeSitterCaptureMetadata,
  TreeSitterCaptureQueryEntry,
  TreeSitterCaptureSelectorMetadata,
  TreeSitterInjectionQueryEntry,
  TreeSitterRainbowsMetadata,
} from "../ast.ts";
import type { AnalyzedExpression, AnalyzedGrammar } from "../compiler/ir.ts";

const BRACKETS = ["(", ")", "[", "]", "{", "}"];
const DELIMITERS = [",", ";", ":", "."];

const treeSitterQueryOutputs: Array<
  readonly [outputPath: string, queryName: string]
> = [
  ["queries/generated-highlights.scm", "highlights.scm"],
  ["queries/generated-locals.scm", "locals.scm"],
  ["queries/generated-folds.scm", "folds.scm"],
  ["queries/generated-indents.scm", "indents.scm"],
  ["queries/generated-tags.scm", "tags.scm"],
  ["queries/generated-textobjects.scm", "textobjects.scm"],
  ["queries/generated-rainbows.scm", "rainbows.scm"],
  ["queries/generated-injections.scm", "injections.scm"],
];

export function emitTreeSitterQueryFiles(
  analyzed: AnalyzedGrammar,
  metadata: BabaMetadata,
): GeneratedFile[] {
  const queries = generateAnalyzedTreeSitterQueries(analyzed, metadata);
  const files: GeneratedFile[] = [];
  for (const [path, name] of treeSitterQueryOutputs) {
    const content = queries[name];
    if (content === undefined) {
      throw new Error(`Tree-sitter query output '${name}' is missing.`);
    }
    if (content.length === 0) {
      continue;
    }
    files.push({
      path,
      content,
      kind: "query",
      encoding: "utf-8",
    });
  }
  return files;
}

export function generateAnalyzedTreeSitterQueries(
  analyzed: AnalyzedGrammar,
  metadata: BabaMetadata,
): Record<string, string> {
  const rootRule = analyzed.rules[analyzed.rootRule];
  if (rootRule === undefined) {
    throw new Error("Tree-sitter query generation requires a root rule.");
  }

  for (const ruleId of analyzed.reachableRules) {
    const rule = analyzed.rules[ruleId];
    if (rule === undefined) {
      throw new Error("Tree-sitter query generation found an unknown rule.");
    }
  }

  for (const tokenId of analyzed.reachableTokens) {
    const token = analyzed.tokens[tokenId];
    if (token === undefined) {
      throw new Error("Tree-sitter query generation found an unknown token.");
    }
  }

  const reachableLiterals = new Set<string>();
  for (const literalId of analyzed.reachableLiterals) {
    const literal = analyzed.literals[literalId];
    if (literal === undefined) {
      throw new Error("Tree-sitter query generation found an unknown literal.");
    }
    reachableLiterals.add(literal.value);
  }

  const queries = metadata.queries;
  return {
    "highlights.scm": generateHighlightsQuery(
      analyzed,
      reachableLiterals,
      metadata,
    ),
    "locals.scm": renderCaptureQuery(queries?.locals),
    "folds.scm": renderCaptureQuery(queries?.folds),
    "indents.scm": renderCaptureQuery(queries?.indents),
    "tags.scm": renderCaptureQuery(queries?.tags),
    "textobjects.scm": renderCaptureQuery(queries?.textobjects),
    "rainbows.scm": generateRainbowsQuery(reachableLiterals, queries?.rainbows),
    "injections.scm": generateInjectionsQuery(queries?.injections),
  };
}

function generateRainbowsQuery(
  literals: ReadonlySet<string>,
  rainbow: TreeSitterRainbowsMetadata = {},
): string {
  const {
    patterns = [],
    scopes = [],
    brackets = BRACKETS.filter((token) => literals.has(token)),
  } = rainbow;
  const lines: string[] = [...patterns];
  if (patterns.length > 0 && (scopes.length > 0 || brackets.length > 0)) {
    lines.push("");
  }

  if (scopes.length > 0) {
    lines.push("[");
    for (const scope of scopes) {
      lines.push(`  (${scope})`);
    }
    lines.push("] @rainbow.scope", "");
  }

  if (brackets.length > 0) {
    lines.push("[");
    for (const bracket of brackets) {
      lines.push(`  ${JSON.stringify(bracket)}`);
    }
    lines.push("] @rainbow.bracket", "");
  }

  if (lines.length === 0) {
    return "";
  }
  return `${lines.join("\n")}\n`;
}

function generateInjectionsQuery(
  injections?: readonly TreeSitterInjectionQueryEntry[],
): string {
  if (injections === undefined || injections.length === 0) {
    return "";
  }

  const blocks: string[] = [];
  for (const injection of injections) {
    if ("pattern" in injection) {
      blocks.push(injection.pattern, "");
      continue;
    }
    blocks.push(
      `((${injection.node}) @injection.content`,
      `  (#set! injection.language ${JSON.stringify(injection.language)}))`,
      "",
    );
  }
  return `${blocks.join("\n").trimEnd()}\n`;
}

function renderCaptureQuery(
  captures?: readonly TreeSitterCaptureQueryEntry[],
): string {
  if (captures === undefined || captures.length === 0) return "";
  const lines = captures.map((capture) => {
    if ("pattern" in capture) return capture.pattern;
    return renderCaptureMetadata(capture);
  });
  return `${lines.join("\n")}\n`;
}

function renderCaptureMetadata(capture: TreeSitterCaptureMetadata): string {
  let child: string;
  if (capture.node !== undefined) {
    child = `(${capture.node}) @${capture.capture}`;
  } else {
    if (capture.literal === undefined) {
      throw new Error("Tree-sitter capture metadata is missing a literal.");
    }
    child = `${JSON.stringify(capture.literal)} @${capture.capture}`;
  }
  if (capture.parent === undefined) {
    return child;
  }
  let field = "";
  if (capture.field !== undefined) {
    field = `${capture.field}: `;
  }
  return `(${capture.parent} ${field}${child})`;
}

function captureSelectorKey(
  capture: TreeSitterCaptureSelectorMetadata,
): string {
  const { parent = "*", field = "*" } = capture;
  return `parent:${parent}/field:${field}/${captureChildSelectorKey(capture)}`;
}

function captureChildSelectorKey(
  capture: TreeSitterCaptureSelectorMetadata,
): string {
  if (capture.node !== undefined) {
    return `node:${capture.node}`;
  }
  return `literal:${capture.literal}`;
}

// A suppression matches its child exactly. Omitted parent and field names
// are wildcards, unlike the exact selectors used for explicit overrides.
function indexSuppressions(
  selectors: readonly TreeSitterCaptureSelectorMetadata[] = [],
) {
  type Scope = string | undefined;
  const index = new Map<string, Map<Scope, Set<Scope>>>();
  for (const selector of selectors) {
    const key = captureChildSelectorKey(selector);
    let parents = index.get(key);
    if (parents === undefined) {
      parents = new Map();
      index.set(key, parents);
    }
    let fields = parents.get(selector.parent);
    if (fields === undefined) {
      fields = new Set();
      parents.set(selector.parent, fields);
    }
    fields.add(selector.field);
  }
  return (entry: TreeSitterCaptureMetadata) => {
    if (!index.size) return false;
    const parents = index.get(captureChildSelectorKey(entry));
    if (!parents) return false;
    const all = parents.get(undefined);
    const scoped = parents.get(entry.parent);
    return Boolean(
      all?.has(undefined) || all?.has(entry.field) ||
        scoped?.has(undefined) || scoped?.has(entry.field),
    );
  };
}

function generateHighlightsQuery(
  analyzed: AnalyzedGrammar,
  literals: ReadonlySet<string>,
  metadata: BabaMetadata,
): string {
  const highlights = metadata.queries?.highlights;
  const rich = highlights?.defaults?.mode !== "minimal";
  const suppressed = indexSuppressions(highlights?.defaults?.suppress);
  const { named, wrappers, keywords, identifiers } = collectHighlights(
    analyzed,
    rich,
    highlights?.entries.some((entry) => "literal" in entry) === true,
  );
  const seen = new Set<string>();
  const lines: string[] = [];
  if (highlights !== undefined) {
    for (const capture of highlights.entries) {
      if ("pattern" in capture) {
        lines.push(capture.pattern);
        continue;
      }
      let entry = capture;
      if (capture.literal !== undefined) {
        const wrapper = wrappers.get(capture.literal);
        if (wrapper !== undefined && wrapper !== null) {
          entry = {
            parent: capture.parent,
            field: capture.field,
            node: wrapper,
            capture: capture.capture,
          };
        }
      }
      seen.add(captureSelectorKey(entry));
      lines.push(renderCaptureMetadata(entry));
    }
  }

  function push(
    entry: TreeSitterCaptureMetadata,
    key = captureSelectorKey(entry),
  ) {
    if (seen.has(key) || suppressed(entry)) return;
    seen.add(key);
    lines.push(renderCaptureMetadata(entry));
  }
  for (const literal of [...literals].sort()) {
    if (named.has(literal)) continue;
    let capture = "operator";
    if (isWordLikeLiteral(literal)) {
      if (rich) continue;
      capture = "keyword";
    } else if (BRACKETS.includes(literal)) capture = "punctuation.bracket";
    else if (DELIMITERS.includes(literal)) capture = "punctuation.delimiter";
    push({ literal, capture });
  }

  if (rich) {
    for (const [key, entry] of sortedCaptures(keywords)) {
      if (entry.literal !== undefined && !named.has(entry.literal)) {
        push(entry, key);
      }
    }
    for (const rule of analyzed.rules) {
      if (!analyzed.reachableRules.has(rule.id)) continue;
      const capture = namedCapture(rule.name);
      if (capture !== undefined) push({ node: rule.name, capture });
    }
    for (const token of analyzed.tokens) {
      if (token.kind !== "skip" && !analyzed.reachableTokens.has(token.id)) {
        continue;
      }
      const capture = namedCapture(token.name);
      if (token.kind === "skip" && capture !== "comment") continue;
      if (capture !== undefined) push({ node: token.name, capture });
    }
    for (const [key, entry] of sortedCaptures(identifiers)) push(entry, key);
  }
  if (!lines.length) return "";
  return `${lines.join("\n")}\n`;
}

type Captures = Map<string, TreeSitterCaptureMetadata>;

function sortedCaptures(entries: Captures) {
  return [...entries].sort(([left], [right]) => left.localeCompare(right));
}

// Gather the different highlight views during one walk. A literal-only
// choice has named terminals, but only a bare literal rule can wrap a
// selector. Any anonymous occurrence prevents that wrapper substitution.
function collectHighlights(
  analyzed: AnalyzedGrammar,
  rich: boolean,
  resolveWrappers: boolean,
) {
  const named = new Set<string>();
  const wrappers = new Map<string, string | null>();
  const keywords: Captures = new Map();
  const identifiers: Captures = new Map();
  const identifierNames = new Map<string, boolean>();
  const terminals: string[] = [];
  let literalOnly: boolean;

  for (const rule of analyzed.rules) {
    if (!analyzed.reachableRules.has(rule.id)) continue;
    const { name: parent, expression } = rule;
    if (expression.kind === "literal") {
      const literal = expression.value;
      named.add(literal);
      if (resolveWrappers && wrappers.get(literal) !== null) {
        wrappers.set(literal, parent);
      }
      continue;
    }

    literalOnly = true;
    terminals.length = 0;
    visit(expression, parent);
    if (literalOnly) {
      for (const terminal of terminals) named.add(terminal);
    }
  }
  return { named, wrappers, keywords, identifiers };

  function visit(
    node: AnalyzedExpression,
    parent: string,
    field?: string,
  ): void {
    switch (node.kind) {
      case "literal": {
        const literal = node.value;
        if (resolveWrappers) wrappers.set(literal, null);
        if (literalOnly) terminals.push(literal);
        if (rich && isWordLikeLiteral(literal)) {
          const entry = { parent, field, literal, capture: "keyword" };
          keywords.set(captureSelectorKey(entry), entry);
        }
        return;
      }
      case "field":
        visit(node.expression, parent, node.name);
        return;
      case "choice":
        for (const option of node.options) visit(option, parent, field);
        return;
    }
    literalOnly = false;
    switch (node.kind) {
      case "ref": {
        if (!rich || field === undefined) return;
        let identifier = identifierNames.get(node.name);
        if (identifier === undefined) {
          identifier = nameParts(node.name).some((part) =>
            IDENTIFIERS.has(part)
          );
          identifierNames.set(node.name, identifier);
        }
        if (!identifier) return;
        let capture = fieldCapture(field);
        if (capture === "name") capture = parentCapture(parent);
        if (capture !== undefined) {
          const entry = { parent, field, node: node.name, capture };
          identifiers.set(captureSelectorKey(entry), entry);
        }
        return;
      }
      case "sequence":
        for (const item of node.items) visit(item, parent, field);
        return;
      case "optional":
      case "repeat":
      case "repeat1":
        visit(node.expression, parent, field);
        return;
      case "separated":
        visit(node.item, parent, field);
        visit(node.separator, parent, field);
        return;
    }
  }
}

function isWordLikeLiteral(literal: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(literal);
}

const IDENTIFIERS = new Set(["ident", "identifier", "name", "symbol"]);
const TYPES = [
  "type",
  "typename",
  "class",
  "struct",
  "enum",
  "interface",
  "trait",
  "record",
];
const MEMBERS = ["field", "member", "property"];
const VARIABLES = ["variable", "var", "binding", "bind", "parameter", "param"];

// Priority follows row order, independent of the order of words in a name.
const namedCapture = classifyName([
  ["comment", "comment"],
  ["string", "string", "str", "char", "character", "text"],
  [
    "number",
    "number",
    "numeric",
    "integer",
    "int",
    "float",
    "double",
    "decimal",
    "hex",
    "octal",
    "binary",
  ],
  [
    "constant.builtin",
    "boolean",
    "bool",
    "true",
    "false",
    "null",
    "nil",
    "none",
    "undefined",
    "constant",
    "const",
  ],
  ["function.builtin", "intrinsic", "builtin", "builtins"],
  ["label", "label"],
  ["variable.other.member", ...MEMBERS],
  ["type", ...TYPES],
]);

const fieldCapture = classifyName([
  ["function.call", "callee", "function", "func", "method"],
  ["variable.other.member", ...MEMBERS],
  ["label", "label"],
  ["type", ...TYPES],
  ["variable", ...VARIABLES, "target"],
  ["name", "name", "identifier", "ident"],
]);

const parentCapture = classifyName([
  ["function", "function", "fn", "func", "method", "procedure", "proc"],
  ["type", ...TYPES],
  ["variable.other.member", ...MEMBERS],
  ["label", "label"],
  ["variable", ...VARIABLES, "let"],
]);

function classifyName(
  groups: readonly [capture: string, ...words: string[]][],
) {
  const ranks = new Map<string, number>();
  for (const [rank, [, ...words]] of groups.entries()) {
    for (const word of words) ranks.set(word, rank);
  }
  return (name: string): string | undefined => {
    let best = groups.length;
    for (const part of nameParts(name)) {
      const rank = ranks.get(part);
      if (rank !== undefined && rank < best) best = rank;
    }
    return groups[best]?.[0];
  };
}

function nameParts(name: string): string[] {
  if (/[a-z0-9][A-Z]/.test(name)) {
    name = name.replace(/([a-z0-9])([A-Z])/g, "$1_$2");
  }
  return name.toLowerCase().split(/[^a-z0-9]+/);
}
