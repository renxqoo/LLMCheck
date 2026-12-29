import {
  getMetricCatalogEntry,
  normalizeRuleOperator,
  type CanonicalRuleOperator,
  type EvaluationRule,
  type MetricDirection,
  type RuleEvaluationResult,
} from "@llmcheck/spec";

const MAX_REGEX_LENGTH = 256;
const MAX_REGEX_INPUT_LENGTH = 65_536;
const MAX_SCHEMA_DEPTH = 32;

export function resolveJsonPath(input: unknown, rawPath: string): unknown {
  if (input === null || input === undefined) return undefined;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed === "$") return input;
  const normalized = trimmed.startsWith("$.")
    ? trimmed.slice(2)
    : trimmed.startsWith("$")
      ? trimmed.slice(1)
      : trimmed;

  const segments: Array<string | number> = [];
  const tokenRe = /([^.[\]]+)|\[(\d+|"[^"]*"|'[^']*')\]/g;
  for (const match of normalized.matchAll(tokenRe)) {
    if (match[1] !== undefined) {
      segments.push(match[1]);
    } else if (match[2] !== undefined) {
      const inner = match[2];
      if (
        (inner.startsWith('"') && inner.endsWith('"')) ||
        (inner.startsWith("'") && inner.endsWith("'"))
      ) {
        segments.push(inner.slice(1, -1));
      } else {
        segments.push(Number(inner));
      }
    }
  }

  let cur: unknown = input;
  for (const seg of segments) {
    if (cur === null || cur === undefined) return undefined;
    if (typeof seg === "number") {
      if (!Array.isArray(cur)) return undefined;
      cur = cur[seg];
    } else {
      if (typeof cur !== "object" || Array.isArray(cur)) return undefined;
      if (!Object.hasOwn(cur, seg)) return undefined;
      cur = (cur as Record<string, unknown>)[seg];
    }
  }
  return cur;
}

/**
 * Lightweight, zero-dependency JSON Schema validator covering the common
 * Draft 2020-12 / OpenAI structured-output subset.
 */
export function validateJsonSchemaSubset(
  value: unknown,
  schema: Record<string, unknown>,
  path = "$",
  depth = 0,
): string[] {
  const errors: string[] = [];
  if (depth > MAX_SCHEMA_DEPTH) {
    errors.push(
      `${path}: schema nesting exceeds maximum depth (${MAX_SCHEMA_DEPTH})`,
    );
    return errors;
  }

  if (Array.isArray(schema.anyOf)) {
    const anyPassed = schema.anyOf.some(
      (sub) =>
        sub &&
        typeof sub === "object" &&
        validateJsonSchemaSubset(
          value,
          sub as Record<string, unknown>,
          path,
          depth + 1,
        ).length === 0,
    );
    if (!anyPassed) {
      errors.push(`${path}: value did not match anyOf schema`);
    }
  }

  if (Array.isArray(schema.oneOf)) {
    const matched = schema.oneOf.filter(
      (sub) =>
        sub &&
        typeof sub === "object" &&
        validateJsonSchemaSubset(
          value,
          sub as Record<string, unknown>,
          path,
          depth + 1,
        ).length === 0,
    ).length;
    if (matched !== 1) {
      errors.push(
        `${path}: value matched ${matched} oneOf schemas (expected 1)`,
      );
    }
  }

  if (schema.nullable === true && value === null) {
    return errors;
  }

  if ("const" in schema) {
    if (JSON.stringify(value) !== JSON.stringify(schema.const)) {
      errors.push(`${path}: expected const ${JSON.stringify(schema.const)}`);
    }
  }

  if (Array.isArray(schema.enum)) {
    const ok = schema.enum.some(
      (item) => JSON.stringify(item) === JSON.stringify(value),
    );
    if (!ok) {
      errors.push(
        `${path}: value ${JSON.stringify(value)} not in enum ${JSON.stringify(schema.enum)}`,
      );
    }
  }

  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    const typeMatches = allowed.some((t) => {
      if (t === "null") return value === null;
      if (t === "array") return Array.isArray(value);
      if (t === "object")
        return (
          typeof value === "object" && value !== null && !Array.isArray(value)
        );
      if (t === "integer")
        return typeof value === "number" && Number.isInteger(value);
      if (t === "number")
        return typeof value === "number" && Number.isFinite(value);
      return typeof value === t;
    });
    if (!typeMatches) {
      errors.push(
        `${path}: expected type ${allowed.join("|")}, got ${value === null ? "null" : Array.isArray(value) ? "array" : typeof value}`,
      );
      return errors;
    }
  }

  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      errors.push(`${path}: ${value} < minimum ${schema.minimum}`);
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      errors.push(`${path}: ${value} > maximum ${schema.maximum}`);
    }
  }

  if (typeof value === "string") {
    if (
      typeof schema.minLength === "number" &&
      value.length < schema.minLength
    ) {
      errors.push(
        `${path}: length ${value.length} < minLength ${schema.minLength}`,
      );
    }
    if (
      typeof schema.maxLength === "number" &&
      value.length > schema.maxLength
    ) {
      errors.push(
        `${path}: length ${value.length} > maxLength ${schema.maxLength}`,
      );
    }
    if (
      typeof schema.pattern === "string" &&
      schema.pattern.length <= MAX_REGEX_LENGTH
    ) {
      if (isUnsafeRegexPattern(schema.pattern)) {
        errors.push(
          `${path}: rejected potentially catastrophic regex pattern /${schema.pattern}/`,
        );
      } else {
        try {
          const sample =
            value.length > MAX_REGEX_INPUT_LENGTH
              ? value.slice(0, MAX_REGEX_INPUT_LENGTH)
              : value;
          if (!new RegExp(schema.pattern).test(sample)) {
            errors.push(`${path}: does not match pattern /${schema.pattern}/`);
          }
        } catch {
          errors.push(`${path}: invalid regex pattern /${schema.pattern}/`);
        }
      }
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      errors.push(
        `${path}: items ${value.length} < minItems ${schema.minItems}`,
      );
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      errors.push(
        `${path}: items ${value.length} > maxItems ${schema.maxItems}`,
      );
    }
    if (
      schema.items &&
      typeof schema.items === "object" &&
      !Array.isArray(schema.items)
    ) {
      const itemSchema = schema.items as Record<string, unknown>;
      for (let i = 0; i < value.length; i++) {
        errors.push(
          ...validateJsonSchemaSubset(
            value[i],
            itemSchema,
            `${path}[${i}]`,
            depth + 1,
          ),
        );
      }
    }
  }

  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (typeof reqKey === "string" && !Object.hasOwn(obj, reqKey)) {
          errors.push(`${path}: missing required property "${reqKey}"`);
        }
      }
    }
    const props =
      schema.properties && typeof schema.properties === "object"
        ? (schema.properties as Record<string, Record<string, unknown>>)
        : {};
    for (const [k, propSchema] of Object.entries(props)) {
      if (
        Object.hasOwn(obj, k) &&
        propSchema &&
        typeof propSchema === "object"
      ) {
        errors.push(
          ...validateJsonSchemaSubset(
            obj[k],
            propSchema,
            `${path}.${k}`,
            depth + 1,
          ),
        );
      }
    }
    if (schema.additionalProperties === false) {
      for (const k of Object.keys(obj)) {
        if (!Object.hasOwn(props, k)) {
          errors.push(`${path}: unexpected additional property "${k}"`);
        }
      }
    }
  }

  return errors;
}

export function isSubsetMatch(actual: unknown, expected: unknown): boolean {
  if (expected === actual) return true;
  if (
    expected === null ||
    actual === null ||
    typeof expected !== "object" ||
    typeof actual !== "object"
  ) {
    return false;
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length < expected.length) {
      return false;
    }
    return expected.every((item, idx) => isSubsetMatch(actual[idx], item));
  }
  if (Array.isArray(actual)) return false;
  const actObj = actual as Record<string, unknown>;
  for (const [k, v] of Object.entries(expected as Record<string, unknown>)) {
    if (!Object.hasOwn(actObj, k)) return false;
    if (!isSubsetMatch(actObj[k], v)) return false;
  }
  return true;
}

function toScalarDisplay(
  value: unknown,
): number | string | boolean | null | undefined {
  if (value === undefined) return undefined;
  if (
    value === null ||
    typeof value === "number" ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  const serialized = JSON.stringify(value);
  return serialized.length > 240
    ? `${serialized.slice(0, 237)}...`
    : serialized;
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function compareText(
  actual: string,
  expected: string,
  caseSensitive: boolean,
): { a: string; e: string } {
  return caseSensitive
    ? { a: actual, e: expected }
    : { a: actual.toLowerCase(), e: expected.toLowerCase() };
}

function toStrictNumber(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

interface QuantifierInfo {
  readonly nextIndex: number;
  readonly repeating: boolean;
  readonly optional: boolean;
  readonly greedy: boolean;
  readonly maxRepeats: number;
}

function readRegexQuantifier(pattern: string, idx: number): QuantifierInfo {
  const ch = pattern[idx];
  if (ch === "+" || ch === "*") {
    const lazy = pattern[idx + 1] === "?";
    return {
      nextIndex: idx + (lazy ? 2 : 1),
      repeating: true,
      optional: ch === "*",
      greedy: !lazy,
      maxRepeats: Number.POSITIVE_INFINITY,
    };
  }
  if (ch === "?") {
    const lazy = pattern[idx + 1] === "?";
    return {
      nextIndex: idx + (lazy ? 2 : 1),
      repeating: false,
      optional: true,
      greedy: !lazy,
      maxRepeats: 1,
    };
  }
  if (ch === "{") {
    const m = /^\{\s*(\d+)\s*(?:,\s*(\d*)\s*)?\}/.exec(pattern.slice(idx));
    if (m) {
      const min = Number(m[1]);
      const hasComma = m[0].includes(",");
      const max = !hasComma
        ? min
        : m[2] === ""
          ? Number.POSITIVE_INFINITY
          : Number(m[2]);
      const end = idx + m[0].length;
      const lazy = pattern[end] === "?";
      return {
        nextIndex: end + (lazy ? 1 : 0),
        repeating: max >= 5,
        optional: min === 0,
        greedy: !lazy,
        maxRepeats: max,
      };
    }
  }
  return {
    nextIndex: idx,
    repeating: false,
    optional: false,
    greedy: true,
    maxRepeats: 1,
  };
}

function skipCharClass(pattern: string, start: number): number {
  let i = start + 1;
  if (pattern[i] === "^") i++;
  if (pattern[i] === "]") i++;
  while (i < pattern.length) {
    if (pattern[i] === "\\") {
      i += 2;
      continue;
    }
    if (pattern[i] === "]") return i + 1;
    i++;
  }
  return pattern.length;
}

function findGroupClose(pattern: string, openIdx: number): number {
  let depth = 1;
  let i = openIdx + 1;
  while (i < pattern.length && depth > 0) {
    const ch = pattern[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "[") {
      i = skipCharClass(pattern, i);
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

function stripGroupHeader(body: string): string {
  if (body.startsWith("?:") || body.startsWith("?=") || body.startsWith("?!")) {
    return body.slice(2);
  }
  if (body.startsWith("?<=") || body.startsWith("?<!")) {
    return body.slice(3);
  }
  const named = /^\?<[^>]+>/.exec(body);
  if (named) return body.slice(named[0].length);
  return body;
}

function splitTopLevelBranches(body: string): string[] {
  const branches: string[] = [];
  let start = 0;
  let depth = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "[") {
      i = skipCharClass(body, i) - 1;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === "|" && depth === 0) {
      branches.push(body.slice(start, i));
      start = i + 1;
    }
  }
  branches.push(body.slice(start));
  return branches;
}

function branchLeadToken(
  branch: string,
): { kind: "lit"; ch: string } | { kind: "class"; token: string } | null {
  let i = 0;
  while (i < branch.length) {
    const ch = branch[i]!;
    if (ch === "^" || ch === "$") {
      i++;
      continue;
    }
    if (ch === "(") {
      const close = findGroupClose(branch, i);
      if (close === -1) return null;
      return branchLeadToken(stripGroupHeader(branch.slice(i + 1, close)));
    }
    if (ch === ".") return { kind: "class", token: "." };
    if (ch === "[") {
      const end = skipCharClass(branch, i);
      return { kind: "class", token: branch.slice(i, end) };
    }
    if (ch === "\\" && i + 1 < branch.length) {
      const esc = branch[i + 1]!;
      if (esc === "b" || esc === "B") {
        i += 2;
        continue;
      }
      if ("dDwWsS".includes(esc)) return { kind: "class", token: `\\${esc}` };
      return { kind: "lit", ch: esc };
    }
    return { kind: "lit", ch };
  }
  return null;
}

function leadTokensOverlap(
  a: ReturnType<typeof branchLeadToken>,
  b: ReturnType<typeof branchLeadToken>,
): boolean {
  if (!a || !b) return true;
  if (a.kind === "lit" && b.kind === "lit") return a.ch === b.ch;
  if (a.kind === "class" && b.kind === "class") {
    if (a.token === b.token || a.token === "." || b.token === ".") return true;
    const pair = [a.token, b.token].sort().join("|");
    // \d vs \w overlap; \d vs \s or \w vs \s do not
    if (pair === "\\d|\\w") return true;
    return false;
  }
  const cls = a.kind === "class" ? a.token : b.kind === "class" ? b.token : "";
  const lit = a.kind === "lit" ? a.ch : b.kind === "lit" ? b.ch : "";
  if (cls === ".") return true;
  if (cls === "\\d") return /\d/.test(lit);
  if (cls === "\\w") return /\w/.test(lit);
  if (cls === "\\s") return /\s/.test(lit);
  if (cls.startsWith("[")) {
    try {
      return new RegExp(`^${cls}$`).test(lit);
    } catch {
      return false;
    }
  }
  return false;
}

function branchContainsUnsafeInnerRepeat(branch: string): boolean {
  let i = 0;
  let mandatoryAtoms = 0;
  let hasRepeatingAtom = false;
  let hasGreedyWildcard = false;

  while (i < branch.length) {
    const ch = branch[i]!;
    if (ch === "^" || ch === "$") {
      i++;
      continue;
    }
    let atomEnd = i + 1;
    let isDot = false;
    let subBody: string | null = null;
    if (ch === "\\") {
      if (branch[i + 1] === "b" || branch[i + 1] === "B") {
        i += 2;
        continue;
      }
      atomEnd = Math.min(branch.length, i + 2);
    } else if (ch === "[") {
      atomEnd = skipCharClass(branch, i);
    } else if (ch === "(") {
      const close = findGroupClose(branch, i);
      if (close === -1) return false;
      subBody = stripGroupHeader(branch.slice(i + 1, close));
      atomEnd = close + 1;
    } else if (ch === ".") {
      isDot = true;
    }

    const q = readRegexQuantifier(branch, atomEnd);
    i = q.nextIndex;

    if (!q.optional) mandatoryAtoms++;
    if (q.repeating) {
      hasRepeatingAtom = true;
      if (isDot && q.greedy) hasGreedyWildcard = true;
    }
    if (subBody !== null) {
      const subBranches = splitTopLevelBranches(subBody);
      if (subBranches.some((sb) => branchContainsUnsafeInnerRepeat(sb))) {
        hasRepeatingAtom = true;
      }
    }
  }

  if (hasGreedyWildcard) return true;
  return mandatoryAtoms <= 1 && hasRepeatingAtom;
}

/**
 * Detects genuinely catastrophic backtracking regexes (e.g. `(a+)+`, `(a{1,})+`,
 * `((a+))+`, `(a|aa)+`, `(.*a){25}`) while allowing common safe patterns such as
 * `(foo|bar)+`, `(\d+\.)+\d+`, `[a-z]+(\s+[a-z]+)*`, and `(?:,\s*\d+)+`.
 */
function isUnsafeRegexPattern(pattern: string): boolean {
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "[") {
      i = skipCharClass(pattern, i) - 1;
      continue;
    }
    if (ch === "(") {
      const close = findGroupClose(pattern, i);
      if (close === -1) continue;
      const q = readRegexQuantifier(pattern, close + 1);
      const isLargeOuterRepeat =
        q.maxRepeats === Number.POSITIVE_INFINITY || q.maxRepeats >= 20;
      if (isLargeOuterRepeat) {
        const inner = stripGroupHeader(pattern.slice(i + 1, close));
        const branches = splitTopLevelBranches(inner);
        if (branches.some((b) => branchContainsUnsafeInnerRepeat(b))) {
          return true;
        }
        if (branches.length >= 2) {
          const leads = branches.map(branchLeadToken);
          for (let a = 0; a < leads.length; a++) {
            for (let b = a + 1; b < leads.length; b++) {
              if (leadTokensOverlap(leads[a]!, leads[b]!)) {
                return true;
              }
            }
          }
        }
      }
    }
  }
  return false;
}

function checkOperator(
  op: CanonicalRuleOperator,
  observed: unknown,
  target: unknown,
  rule: EvaluationRule,
): { passed: boolean; message: string } {
  const label = rule.label || `${rule.field} ${rule.op}`;
  const cs = rule.caseSensitive !== false;

  if (op === "exists") {
    const ok = observed !== undefined && observed !== null && observed !== "";
    return {
      passed: ok,
      message: ok ? `${label}: value present` : `${label}: value missing`,
    };
  }
  if (op === "not_exists") {
    const ok = observed === undefined || observed === null || observed === "";
    return {
      passed: ok,
      message: ok
        ? `${label}: value absent as expected`
        : `${label}: expected absent, got ${String(toScalarDisplay(observed))}`,
    };
  }

  if (op === "json_valid") {
    if (typeof observed === "object" && observed !== null) {
      return { passed: true, message: `${label}: valid JSON value` };
    }
    if (typeof observed === "string") {
      try {
        JSON.parse(observed);
        return { passed: true, message: `${label}: valid JSON string` };
      } catch {
        return { passed: false, message: `${label}: invalid JSON` };
      }
    }
    return { passed: false, message: `${label}: expected JSON value` };
  }

  if (op === "json_schema") {
    let parsed: unknown = observed;
    if (typeof observed === "string") {
      try {
        parsed = JSON.parse(observed);
      } catch {
        return {
          passed: false,
          message: `${label}: invalid JSON for schema check`,
        };
      }
    }
    if (!target || typeof target !== "object" || Array.isArray(target)) {
      return {
        passed: false,
        message: `${label}: rule target must be a JSON Schema object`,
      };
    }
    const errs = validateJsonSchemaSubset(
      parsed,
      target as Record<string, unknown>,
    );
    return errs.length === 0
      ? { passed: true, message: `${label}: matched JSON Schema` }
      : { passed: false, message: `${label}: ${errs.slice(0, 3).join("; ")}` };
  }

  if (
    op === "json_path_exists" ||
    op === "json_path_eq" ||
    op === "json_path_contains"
  ) {
    let parsed: unknown = observed;
    if (typeof observed === "string") {
      try {
        parsed = JSON.parse(observed);
      } catch {
        return {
          passed: false,
          message: `${label}: invalid JSON for jsonPath`,
        };
      }
    }
    const path = rule.jsonPath ?? "$";
    const extracted = resolveJsonPath(parsed, path);
    if (op === "json_path_exists") {
      const ok = extracted !== undefined && extracted !== null;
      return {
        passed: ok,
        message: ok
          ? `${label}: ${path} exists`
          : `${label}: ${path} not found`,
      };
    }
    if (op === "json_path_eq") {
      const ok = JSON.stringify(extracted) === JSON.stringify(target);
      return {
        passed: ok,
        message: ok
          ? `${label}: ${path} == ${JSON.stringify(target)}`
          : `${label}: ${path} got ${JSON.stringify(extracted)}, expected ${JSON.stringify(target)}`,
      };
    }
    const hay =
      typeof extracted === "string"
        ? extracted
        : JSON.stringify(extracted ?? "");
    const needle = String(target ?? "");
    const { a, e } = compareText(hay, needle, cs);
    const ok = a.includes(e);
    return {
      passed: ok,
      message: ok
        ? `${label}: ${path} contains "${needle}"`
        : `${label}: ${path} did not contain "${needle}"`,
    };
  }

  if (op === "lt" || op === "lte" || op === "gt" || op === "gte") {
    const numObs = toStrictNumber(observed);
    const numTarget = toStrictNumber(target);
    if (numObs === undefined || numTarget === undefined) {
      return {
        passed: false,
        message: `${label}: non-numeric comparison (observed=${String(observed)}, target=${String(target)})`,
      };
    }
    const ok =
      op === "lt"
        ? numObs < numTarget
        : op === "lte"
          ? numObs <= numTarget
          : op === "gt"
            ? numObs > numTarget
            : numObs >= numTarget;
    return {
      passed: ok,
      message: ok
        ? `${label}: ${numObs} ${rule.op} ${numTarget}`
        : `${label}: observed ${numObs} failed ${rule.op} ${numTarget}`,
    };
  }

  if (op === "between") {
    const numObs = toStrictNumber(observed);
    if (
      numObs === undefined ||
      !Array.isArray(target) ||
      target.length !== 2 ||
      typeof target[0] !== "number" ||
      typeof target[1] !== "number" ||
      !Number.isFinite(target[0]) ||
      !Number.isFinite(target[1])
    ) {
      return {
        passed: false,
        message: `${label}: between requires numeric value and [min, max] target`,
      };
    }
    const [min, max] = target as [number, number];
    const ok = numObs >= min && numObs <= max;
    return {
      passed: ok,
      message: ok
        ? `${label}: ${numObs} within [${min}, ${max}]`
        : `${label}: observed ${numObs} outside [${min}, ${max}]`,
    };
  }

  if (op === "eq" || op === "neq") {
    let equal: boolean;
    if (typeof observed === "string" && typeof target === "string") {
      const { a, e } = compareText(observed.trim(), target.trim(), cs);
      equal = a === e;
    } else if (typeof observed === "number" && typeof target === "number") {
      equal = observed === target;
    } else if (typeof observed === "boolean" && typeof target === "boolean") {
      equal = observed === target;
    } else {
      equal = JSON.stringify(observed) === JSON.stringify(target);
    }
    const ok = op === "eq" ? equal : !equal;
    return {
      passed: ok,
      message: ok
        ? `${label}: matched (${String(toScalarDisplay(observed))})`
        : `${label}: observed ${String(toScalarDisplay(observed))}, expected ${op === "eq" ? "" : "not "}${String(toScalarDisplay(target))}`,
    };
  }

  if (
    op === "contains" ||
    op === "not_contains" ||
    op === "starts_with" ||
    op === "ends_with"
  ) {
    const hay =
      typeof observed === "string" ? observed : JSON.stringify(observed ?? "");
    const needle = String(target ?? "");
    const { a, e } = compareText(hay, needle, cs);
    const matched =
      op === "contains" || op === "not_contains"
        ? a.includes(e)
        : op === "starts_with"
          ? a.startsWith(e)
          : a.endsWith(e);
    const ok = op === "not_contains" ? !matched : matched;
    return {
      passed: ok,
      message: ok
        ? `${label}: ${op} "${needle}" satisfied`
        : `${label}: ${op} "${needle}" failed`,
    };
  }

  if (op === "regex") {
    const pattern = String(target ?? "");
    if (!pattern || pattern.length > MAX_REGEX_LENGTH) {
      return {
        passed: false,
        message: `${label}: regex pattern empty or exceeds ${MAX_REGEX_LENGTH} chars`,
      };
    }
    if (isUnsafeRegexPattern(pattern)) {
      return {
        passed: false,
        message: `${label}: rejected potentially catastrophic nested-quantifier regex`,
      };
    }
    try {
      const re = new RegExp(pattern, cs ? "" : "i");
      const rawText =
        typeof observed === "string"
          ? observed
          : JSON.stringify(observed ?? "");
      const text =
        rawText.length > MAX_REGEX_INPUT_LENGTH
          ? rawText.slice(0, MAX_REGEX_INPUT_LENGTH)
          : rawText;
      const ok = re.test(text);
      return {
        passed: ok,
        message: ok
          ? `${label}: matched /${pattern}/`
          : `${label}: did not match /${pattern}/`,
      };
    } catch (err) {
      return {
        passed: false,
        message: `${label}: invalid regex (${err instanceof Error ? err.message : String(err)})`,
      };
    }
  }

  if (op === "in" || op === "not_in") {
    if (!Array.isArray(target)) {
      return {
        passed: false,
        message: `${label}: ${op} target must be an array`,
      };
    }
    const found = target.some((item) => {
      if (typeof observed === "string" && typeof item === "string" && !cs) {
        return observed.trim().toLowerCase() === item.trim().toLowerCase();
      }
      return JSON.stringify(observed) === JSON.stringify(item);
    });
    const ok = op === "in" ? found : !found;
    return {
      passed: ok,
      message: ok
        ? `${label}: ${op} satisfied`
        : `${label}: observed ${String(toScalarDisplay(observed))} failed ${op}`,
    };
  }

  return {
    passed: false,
    message: `${label}: unsupported operator ${String(op)}`,
  };
}

function checkBaselineRegression(
  observed: number,
  baselineValue: number,
  direction: MetricDirection,
  mode: "delta" | "ratio",
  maxRegression: number,
): {
  passed: boolean;
  delta: number;
  regressionRatio?: number;
  message: string;
} {
  const delta = round4(observed - baselineValue);
  // Regression magnitude is positive when observed moved in the worse direction
  const regressionAmount =
    direction === "higher_is_better"
      ? baselineValue - observed
      : direction === "lower_is_better"
        ? observed - baselineValue
        : Math.abs(delta);

  if (mode === "delta") {
    const passed = regressionAmount <= maxRegression;
    return {
      passed,
      delta,
      message: passed
        ? `within baseline delta limit (${delta >= 0 ? "+" : ""}${delta} vs baseline ${baselineValue})`
        : `regressed by ${round4(regressionAmount)} > max delta ${maxRegression} (observed ${observed} vs baseline ${baselineValue})`,
    };
  }

  const denom = Math.abs(baselineValue);
  const ratio =
    denom > 0
      ? round4(regressionAmount / denom)
      : regressionAmount > 0
        ? Number.POSITIVE_INFINITY
        : 0;
  const passed = ratio <= maxRegression;
  const pctStr = Number.isFinite(ratio)
    ? `${Math.round(ratio * 1000) / 10}%`
    : "∞";
  return {
    passed,
    delta,
    regressionRatio: Number.isFinite(ratio) ? ratio : undefined,
    message: passed
      ? `within baseline ratio limit (${pctStr} vs baseline ${baselineValue})`
      : `regressed by ${pctStr} > max ${Math.round(maxRegression * 1000) / 10}% (observed ${observed} vs baseline ${baselineValue})`,
  };
}

export function evaluateDeclarativeRule(
  rule: EvaluationRule,
  observedValue: unknown,
  options?: {
    readonly baselineValue?: number;
    readonly direction?: MetricDirection;
  },
): RuleEvaluationResult {
  const canonicalOp = normalizeRuleOperator(rule.op);
  const label = rule.label?.trim() || `${rule.field} ${rule.op}`;
  const scalarObs = toScalarDisplay(observedValue);
  const isMissing =
    observedValue === undefined ||
    observedValue === null ||
    (typeof observedValue === "number" && !Number.isFinite(observedValue));

  if (isMissing && canonicalOp !== "exists" && canonicalOp !== "not_exists") {
    if (rule.missingPolicy === "skip") {
      return {
        ruleId: rule.id,
        label,
        field: rule.field,
        op: rule.op,
        scope: rule.scope,
        target: rule.target,
        observedValue: undefined,
        baselineValue: options?.baselineValue,
        passed: true,
        status: "skipped",
        severity: rule.severity,
        weight: rule.weight,
        message: `${label}: metric "${rule.field}" not observed (skipped)`,
      };
    }
    const status: RuleEvaluationResult["status"] =
      rule.missingPolicy === "warn"
        ? rule.severity === "info"
          ? "info"
          : "warn"
        : rule.severity === "hard_fail"
          ? "fail"
          : rule.severity === "warn"
            ? "warn"
            : "info";
    return {
      ruleId: rule.id,
      label,
      field: rule.field,
      op: rule.op,
      scope: rule.scope,
      target: rule.target,
      observedValue: undefined,
      baselineValue: options?.baselineValue,
      passed: false,
      status,
      severity: rule.severity,
      weight: rule.weight,
      message: `${label}: required metric "${rule.field}" was not observed`,
    };
  }

  const opResult = checkOperator(canonicalOp, observedValue, rule.target, rule);
  let passed = opResult.passed;
  let message = opResult.message;
  let baselineDelta: number | undefined;
  let baselineRegressionRatio: number | undefined;

  if (
    rule.baselineCompare &&
    typeof observedValue === "number" &&
    options?.baselineValue !== undefined &&
    Number.isFinite(options.baselineValue)
  ) {
    const dir =
      options.direction ??
      getMetricCatalogEntry(rule.field)?.direction ??
      "neutral";
    const cmp = checkBaselineRegression(
      observedValue,
      options.baselineValue,
      dir,
      rule.baselineCompare.mode,
      rule.baselineCompare.maxRegression,
    );
    baselineDelta = cmp.delta;
    baselineRegressionRatio = cmp.regressionRatio;
    if (!cmp.passed) {
      passed = false;
      message = `${message}; baseline check failed: ${cmp.message}`;
    } else {
      message = `${message} (${cmp.message})`;
    }
  }

  const status: RuleEvaluationResult["status"] = passed
    ? "pass"
    : rule.severity === "hard_fail"
      ? "fail"
      : rule.severity === "warn"
        ? "warn"
        : "info";

  return {
    ruleId: rule.id,
    label,
    field: rule.field,
    op: rule.op,
    scope: rule.scope,
    target: rule.target,
    observedValue: scalarObs,
    baselineValue: options?.baselineValue,
    baselineDelta,
    baselineRegressionRatio,
    passed,
    status,
    severity: rule.severity,
    weight: rule.weight,
    message,
  };
}
