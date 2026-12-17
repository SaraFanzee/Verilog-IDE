import type { Diagnostic } from './protocol';
import { getLocale } from './i18n';
import { ruleByOption } from './lint-config';
import { diagnosticZh } from './diagnostic-zh';

function chinese(code: string, option: string, text: string) {
  const summary = Object.hasOwn(diagnosticZh, code) ? diagnosticZh[code] : ruleByOption.get(option)?.zh;
  if (!summary) return text;
  // Keep actual values where they are essential to the diagnosis. Match codes
  // first so source text or a user $warning cannot masquerade as a compiler rule.
  if (/^(port-)?width-(expand|trunc)$/.test(option)) {
    const widths = /from (\d+) to (\d+) bits/.exec(text);
    if (widths) {
      const operation = option.endsWith('expand') ? '扩展' : '截断';
      return (option.startsWith('port-') ? '端口连接' : '') + '隐式' + operation +
        '位宽，从 ' + widths[1] + ' 位变为 ' + widths[2] + ' 位';
    }
  }
  const names = [...text.matchAll(/'([^'\n]+)'/g)].map(match => match[1]);
  if (code === 'TypoIdentifier' && names.length === 2) return '未声明标识符“' + names[0] + '”，是否想写“' + names[1] + '”？';
  if (code === 'ExpectedToken' && names.length) return '缺少“' + names[0] + '”';
  if (option === 'sign-conversion' && names.length === 2) return '从 ' + names[0] + ' 隐式转换为 ' + names[1] + '，改变了有符号性';
  if (option === 'index-oob' || option === 'range-oob' || option === 'range-width-oob') {
    const selection = /(?:element|range of) (\S+)/.exec(text);
    if (selection && names.length) return summary + '（' + selection[1] + '，目标类型 ' + names[0] + '）';
  }
  if (option === 'shift-count-overflow') {
    const width = /overflows (\d+)-bit/.exec(text);
    if (width && names.length) return '移位量 ' + names[0] + ' 达到或超过操作数位宽 ' + width[1];
  }
  if (option === 'case-incomplete') {
    const example = /for example, (.+)\)$/.exec(text);
    if (example) return summary + '，例如 ' + example[1];
  }
  if (option === 'vector-overflow') {
    const bits = /(\d+) bits needed/.exec(text);
    if (bits) return '字面量超出指定位宽，至少需要 ' + bits[1] + ' 位';
  }
  if (/^(warning-task|command-line)$/.test(option) || ['InfoTask', 'ErrorTask', 'FatalTask', 'CommandLineError'].includes(code)) {
    return summary + ' · ' + text;
  }
  return names.length ? summary + '（' + names.join('，') + '）' : summary;
}

export function diagnosticMessage(item: Diagnostic, locale = getLocale()) {
  const suffix = / \[-W([\w-]+)\]$/.exec(item.message);
  const option = item.option ?? suffix?.[1] ?? '';
  const raw = suffix && !item.option ? item.message.slice(0, suffix.index) : item.message;
  const text = locale === 'zh-CN' ? chinese(item.code ?? '', option, raw) : raw;
  return option ? text + ' [-W' + option + ']' : text;
}
