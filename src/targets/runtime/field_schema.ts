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
  types: Set<string>;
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
  const nodeTypes = new Map<number, string>();
  for (const { id, name } of rules) {
    const words = name.split(/[^A-Za-z0-9]+/).filter(Boolean);
    let stem = words.map((word) => word[0].toUpperCase() + word.slice(1)).join(
      "",
    );
    if (!stem) stem = name.replace(/[^_]/g, "") || "Rule";
    if (/^[0-9]/.test(stem)) stem = "_" + stem;
    const base = stem + "Node";
    const count = (used.get(base) || 0) + 1;
    used.set(base, count);
    let node = base;
    if (count > 1) node += count;
    nodeTypes.set(id, node);
  }

  return rules.map((rule) => {
    const nodeType = nodeTypes.get(rule.id);
    if (!nodeType) throw new Error(`Missing node type for '${rule.name}'.`);
    const occurrences: OccurrenceMap = new Map();
    collect(rule.expression, occurrences, false, false);
    const fields = Array.from(occurrences, ([name, occurrence]) => {
      const { array, types } = occurrence;
      const nullable = !array && occurrence.nullable;
      let type = [...types].sort().join(" | ");
      if (array) type = `ReadonlyArray<${type}>`;
      else if (nullable) type += " | null";
      return { name, type, array, nullable };
    }).sort((a, b) => a.name.localeCompare(b.name));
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
          types: new Set([expressionType(expr.expression)]),
        });
        return;
      case "sequence":
        for (const item of expr.items) collect(item, fields, array, nullable);
        return;
      case "choice": {
        const alternatives: OccurrenceMap = new Map();
        for (const option of expr.options) {
          const branch: OccurrenceMap = new Map();
          collect(option, branch, array, nullable);
          for (const [name, field] of branch) {
            const previous = alternatives.get(name);
            if (!previous) {
              field.branches = 1;
              alternatives.set(name, field);
              continue;
            }
            previous.branches++;
            previous.nullable ||= field.nullable;
            previous.array ||= field.array;
            for (const type of field.types) previous.types.add(type);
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
          const node = nodeTypes.get(ref.ruleId);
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

function addBinding(fields: OccurrenceMap, name: string, field: Occurrence) {
  const previous = fields.get(name);
  if (!previous) {
    fields.set(name, field);
    return;
  }
  previous.array = true;
  for (const type of field.types) previous.types.add(type);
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
