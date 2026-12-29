import type { AnalyzedExpression, AnalyzedGrammar } from "../../compiler/ir.ts";

export interface RuleFieldInfo {
  name: string;
  type: string;
  array: boolean;
  nullable: boolean;
}

export interface RuleFieldSchema {
  ruleId: number;
  ruleName: string;
  nodeType: string;
  fields: readonly RuleFieldInfo[];
}

export interface RuntimeFieldSymbol {
  readonly id: number;
  readonly name: string;
}

interface Occurrence {
  array: boolean;
  nullable: boolean;
  branches: number;
  types: string | Set<string>;
}

type OccurrenceMap = Map<string, Occurrence>;

export function collectRuleFieldSchemas(
  analyzed: AnalyzedGrammar,
): RuleFieldSchema[] {
  const rules = analyzed.rules.filter((rule) =>
    analyzed.reachableRules.has(rule.id)
  );
  // Generated node names always end in Node before disambiguation.
  const used = new Map([["AnyRuleNode", 1], ["RootNode", 1]]);
  const nodeTypes = new Array<string>(analyzed.rules.length);
  for (const { id, name } of rules) {
    const words = name.match(/[A-Za-z0-9]+/g);
    let stem = "";
    if (words) {
      for (const word of words) stem += word[0].toUpperCase() + word.slice(1);
    }
    if (!stem) stem = name.replace(/[^_]/g, "") || "Rule";
    if (/^[0-9]/.test(stem)) stem = "_" + stem;
    const base = stem + "Node";
    const count = (used.get(base) || 0) + 1;
    used.set(base, count);
    let node = base;
    if (count > 1) node += count;
    nodeTypes[id] = node;
  }

  return rules.map((rule) => {
    const nodeType = nodeTypes[rule.id];
    if (!nodeType) throw new Error(`Missing node type for '${rule.name}'.`);
    const occurrences: OccurrenceMap = new Map();
    collect(rule.expression, occurrences, false, false);
    const fields: RuleFieldInfo[] = [];
    for (const [name, { array, nullable: optional, types }] of occurrences) {
      const nullable = !array && optional;
      let type = types;
      if (typeof type !== "string") type = [...type].sort().join(" | ");
      if (array) type = `ReadonlyArray<${type}>`;
      else if (nullable) type += " | null";
      fields.push({ name, type, array, nullable });
    }
    fields.sort((a, b) => a.name.localeCompare(b.name));
    return { ruleId: rule.id, ruleName: rule.name, nodeType, fields };
  });

  // A sequence shares its accumulator. Alternatives need separate maps so
  // two exclusive bindings can still produce a single required field.
  function collect(
    expr: AnalyzedExpression,
    fields: OccurrenceMap,
    array: boolean,
    nullable: boolean,
  ): void {
    switch (expr.kind) {
      case "field":
        collect(expr.expression, fields, array, nullable);
        addBinding(fields, expr.name, {
          array,
          nullable,
          branches: 1,
          types: expressionType(expr.expression),
        });
        return;
      case "sequence":
        for (const item of expr.items) collect(item, fields, array, nullable);
        return;
      case "choice": {
        const alternatives: OccurrenceMap = new Map();
        for (const option of expr.options) {
          if (option.kind === "literal" || option.kind === "ref") continue;
          const branch: OccurrenceMap = new Map();
          collect(option, branch, array, nullable);
          for (const [name, field] of branch) {
            addBinding(alternatives, name, field, true);
          }
        }
        for (const [name, field] of alternatives) {
          field.nullable ||= field.branches < expr.options.length;
          addBinding(fields, name, field);
        }
        return;
      }
      case "optional":
        collect(expr.expression, fields, array, true);
        return;
      case "repeat":
      case "repeat1":
        collect(expr.expression, fields, true, nullable);
        return;
      case "separated":
        collect(expr.item, fields, true, nullable);
        collect(expr.separator, fields, true, nullable);
        return;
      case "ref":
      case "literal":
        return;
    }
  }

  function expressionType(expr: AnalyzedExpression): string {
    switch (expr.kind) {
      case "field":
        return expressionType(expr.expression);
      case "ref": {
        const ref = expr.reference;
        if (ref.kind === "rule") {
          const node = nodeTypes[ref.ruleId];
          if (!node) throw new Error(`Missing node type for '${expr.name}'.`);
          return node;
        }
        if (ref.kind === "token") {
          const token = analyzed.tokens[ref.tokenId];
          if (!token) throw new Error(`Missing token for '${expr.name}'.`);
          return `NamedToken<${JSON.stringify(token.name)}>`;
        }
        throw new Error(`Invalid field reference '${expr.name}'.`);
      }
      case "literal":
        return `LiteralToken<${JSON.stringify(expr.value)}>`;
      case "sequence":
        return `readonly [${expr.items.map(expressionType).join(", ")}]`;
      case "choice":
        return [...new Set(expr.options.map(expressionType))].sort().join(
          " | ",
        );
      case "optional":
        return expressionType(expr.expression) + " | null";
      case "repeat":
      case "repeat1":
        return `ReadonlyArray<${expressionType(expr.expression)}>`;
      case "separated":
        return `ReadonlyArray<${expressionType(expr.item)}>`;
    }
  }
}

function addBinding(
  fields: OccurrenceMap,
  name: string,
  field: Occurrence,
  alternative = false,
) {
  const previous = fields.get(name);
  if (!previous) {
    field.branches = 1;
    fields.set(name, field);
    return;
  }
  if (alternative) {
    previous.branches++;
    previous.nullable ||= field.nullable;
    previous.array ||= field.array;
  } else previous.array = true;

  // Most fields have one type, even across many branches.
  if (previous.types === field.types) return;
  if (typeof previous.types === "string") {
    previous.types = new Set([previous.types]);
  }
  if (typeof field.types === "string") previous.types.add(field.types);
  else for (const type of field.types) previous.types.add(type);
}

export function collectRuntimeFieldSymbols(
  schemas: readonly RuleFieldSchema[],
): RuntimeFieldSymbol[] {
  const fieldNames = new Set<string>();
  for (const rule of schemas) {
    for (const field of rule.fields) {
      fieldNames.add(field.name);
    }
  }
  return [...fieldNames].sort().map((name, id) => ({ id, name }));
}
