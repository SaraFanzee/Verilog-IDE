import { rules, type WarningRule } from './lint-rules';
import { LocalizedError, message } from './i18n';

export type Level = 'ignore' | 'warning' | 'error';
export interface LintConfig {
  mode: 'full' | 'quick';
  preset: 'default' | 'strict' | 'all' | 'custom';
  custom: Record<string, Level>;
  extra: string;
}

export const defaultLint: LintConfig = { mode: 'full', preset: 'strict', custom: {}, extra: '' };
export const ruleByOption = new Map(rules.map(rule => [rule.option, rule]));

// Add RTL checks to slang's defaults. Leave style, verification and portability
// checks available individually without forcing them on every project.
const strict = new Set([
  'width-expand', 'width-trunc', 'port-width-expand', 'port-width-trunc', 'constant-conversion',
  'implicit-conv', 'packed-array-conv', 'ineffective-sign', 'sign-compare', 'sign-conversion',
  'arith-op-mismatch', 'bitwise-op-mismatch', 'comparison-mismatch', 'signed-logical-shift',
  'unsigned-arith-shift', 'divide-by-zero', 'implicit-net', 'implicit-net-port', 'empty-input-connection',
  'empty-inout-connection', 'inferred-latch', 'inferred-comb', 'init-self', 'unused-net',
  'unused-variable', 'unused-implicit-net', 'unused-port', 'unused-parameter', 'unused-type-parameter',
  'unused-but-set-net', 'unused-but-set-variable', 'unused-but-set-port', 'undriven-net',
  'undriven-port', 'unassigned-variable', 'case-type', 'case-default', 'case-none', 'case-wildcard-2state', 'case-incomplete', 'case-dup', 'case-enum',
  'case-outside-range', 'case-overlap', 'case-unreachable', 'case-gen-dup', 'case-gen-none',
  'case-not-wildcard', 'casez-with-x', 'missing-return', 'incomplete-return', 'consecutive-comparison',
  'loop-cond-not-modified', 'loop-var-modify', 'dangling-else', 'misleading-indentation',
]);

export function levelFor(config: LintConfig, rule: WarningRule): Level {
  if (config.preset === 'custom' && config.custom[rule.option]) return config.custom[rule.option];
  if (rule.baseline !== 'ignore') return rule.baseline;
  if (config.preset === 'all' || (config.preset === 'strict' && strict.has(rule.option))) return 'warning';
  return 'ignore';
}

export function validConfig(input: unknown): input is LintConfig {
  if (!input || typeof input !== 'object') return false;
  const value = input as LintConfig;
  return ['full', 'quick'].includes(value.mode) &&
    ['default', 'strict', 'all', 'custom'].includes(value.preset) && typeof value.extra === 'string' &&
    !!value.custom && typeof value.custom === 'object' && !Array.isArray(value.custom) &&
    Object.entries(value.custom).every(([key, level]) =>
      ruleByOption.has(key) && ['ignore', 'warning', 'error'].includes(level));
}

const groups = new Set(['default', 'extra', 'pedantic', 'conversion', 'unused', 'parentheses',
  'unconnected-port', 'empty-connection', 'shadow', 'everything']);
const switches = new Set([
  '--single-unit', '--ignore-unknown-modules', '--disallow-refs-to-unknown-instances', '--disable-analysis',
  '--allow-use-before-declare', '--allow-hierarchical-const', '--allow-toplevel-iface-ports',
  '--relax-enum-conversions', '--relax-string-conversions', '--disable-instance-caching',
  '--allow-multi-driven-locals', '--allow-dup-initial-drivers', '--allow-genblk-reference',
  '--dfa-unique-priority', '--dfa-four-state', '--incdir-first', '--libraries-inherit-macros',
  '-Werror',
]);
const limits = /^--(?:error-limit|constexpr-backtrace-limit|max-(?:include-depth|parse-depth|lexer-errors|hierarchy-depth|generate-steps|constexpr-depth|constexpr-steps|constant-size|instance-array|enum-values|udp-coverage-notes|case-analysis-steps|loop-analysis-steps))$/;

// These are individual argv tokens, never shell syntax or a slang response file.
// File inputs, output destinations, and flags that replace the job are deliberately excluded.
export function extraLintArgs(text: string): string[] {
  const args = text.match(/\S+/g) ?? [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (switches.has(arg)) continue;
    const option = /^-W(?:no-)?(?:error=)?([a-z0-9-]+)$/.exec(arg)?.[1];
    if (option && (ruleByOption.has(option) || groups.has(option))) continue;
    const [key, value] = arg.split('=', 2);
    if (limits.test(key) || key === '--compat') {
      const parameter = value === undefined ? args[++i] : arg.slice(key.length + 1);
      if ((key === '--compat' ? /^(default|vcs|all)$/ : /^\d+$/).test(parameter)) continue;
    }
    throw new LocalizedError(message('invalidLintArgument', { arg }));
  }
  return args;
}

export function lintArgs(config = defaultLint): string[] {
  if (!validConfig(config)) throw new LocalizedError(message('invalidOption'));
  const args = config.mode === 'quick' ? ['--lint-only'] : [];
  if (config.preset === 'all') args.push('-Weverything');
  else for (const rule of rules) {
    const level = levelFor(config, rule);
    if (level === rule.baseline) continue;
    const prefix = level === 'error' ? '-Werror=' : level === 'ignore' ? '-Wno-' : '-W';
    args.push(prefix + rule.option);
  }
  return args.concat(extraLintArgs(config.extra));
}
