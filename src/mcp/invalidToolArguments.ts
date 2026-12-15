import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import type { z } from 'zod';
import type { ZodIssue as Zod3Issue } from 'zod/v3';

type Issue = z.core.$ZodIssue | Zod3Issue;
type Path = Array<string | number>;
type Problem = {
  code: 'required' | 'invalid_type' | 'out_of_bounds' | 'invalid_value' | 'invalid_union';
  message: string;
};

function valueAtPath(input: unknown, path: Path): unknown {
  return path.reduce<unknown>((value, key) => {
    if (typeof value === 'object' && value !== null && Object.hasOwn(value, key)) {
      return Reflect.get(value, key);
    }
    return undefined;
  }, input);
}

function formatPath(path: Path): string {
  return (
    path.reduce<string>((name, key) => {
      if (typeof key === 'string' && /^[a-zA-Z_$][\w$]*$/.test(key)) {
        return name ? `${name}.${key}` : key;
      }
      return `${name}[${JSON.stringify(key)}]`;
    }, '') || '$'
  );
}

function describeIssue(issue: Issue, value: unknown): Problem {
  if (value === undefined) return { code: 'required', message: 'Required' };
  if (
    (issue.code === 'too_big' || issue.code === 'custom') &&
    issue.path.length === 2 &&
    issue.path[0] === 'find' &&
    issue.path[1] === 'pattern'
  ) {
    return { code: 'out_of_bounds', message: issue.message };
  }

  switch (issue.code) {
    case 'invalid_type': {
      const { expected } = issue;
      if (
        (expected === 'integer' || expected === 'int' || expected === 'number') &&
        typeof value === 'number' &&
        !Number.isFinite(value)
      ) {
        return {
          code: 'invalid_type',
          message: 'Expected an integer, received a non-finite number',
        };
      }

      switch (expected) {
        case 'integer':
        case 'int':
          return { code: 'invalid_type', message: 'Expected an integer' };
        case 'string':
        case 'number':
        case 'boolean':
        case 'array':
        case 'object': {
          const received = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
          return {
            code: 'invalid_type',
            message: `Expected ${expected}, received ${received}`,
          };
        }
        // Zod 3 also uses invalid_type for non-string enum inputs.
        default:
          return { code: 'invalid_value', message: 'Expected an allowed value' };
      }
    }
    case 'too_small':
    case 'too_big':
      return { code: 'out_of_bounds', message: 'Value is out of bounds' };
    case 'invalid_union':
      return { code: 'invalid_union', message: 'Value does not match any allowed type' };
    default:
      return { code: 'invalid_value', message: 'Expected an allowed value' };
  }
}

export function invalidToolArguments(issues: readonly Issue[], input: unknown): McpError {
  const problems = new Map<string, Problem & { path: Path }>();

  function collect(issue: Issue, parent: Path = []): void {
    const path = [
      ...parent,
      ...issue.path.map(key => (typeof key === 'symbol' ? String(key) : key)),
    ];
    if (issue.code === 'invalid_union') {
      // The string-or-array inputs can pinpoint invalid elements when the caller supplied an array.
      // Zod 4 reports union branches relative to the union. Zod 3 already supplies full paths.
      const nested =
        'errors' in issue
          ? issue.errors.flat().filter(child => child.path.length > 0)
          : issue.unionErrors
              .flatMap(branch => branch.issues)
              .filter(child => child.path.length > path.length);
      if (nested.length > 0) {
        for (const child of nested) collect(child, 'errors' in issue ? path : []);
        return;
      }
    }

    const problem = describeIssue(issue, valueAtPath(input, path));
    const key = JSON.stringify(path);
    // Zod 3 can report a bound alongside a type error for the same field.
    const previous = problems.get(key);
    if (!previous || problem.code < previous.code) problems.set(key, { path, ...problem });
  }

  for (const issue of issues) collect(issue);

  const sortedIssues = [...problems.keys()]
    .sort()
    .slice(0, 8)
    .map(key => problems.get(key)!);
  const details = sortedIssues.map(({ path, message }) => `${formatPath(path)}: ${message}`);
  return new McpError(ErrorCode.InvalidParams, `Invalid tool arguments (${details.join(', ')})`, {
    recovery: 'narrow_request',
    issues: sortedIssues,
  });
}
