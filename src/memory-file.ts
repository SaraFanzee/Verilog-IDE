import { formatValue, parseValue, type Radix, type Vector } from './design';

export type FileFormat = 'text' | 'hex' | 'binary' | 'csv' | 'le' | 'be';
const fileRadix = (format: FileFormat, radix: Radix) => format === 'hex' ? 'hex' : format === 'binary' ? 'bin' : radix;

export function parseWords(text: string, width: number, radix: Radix, first: number, origin: number) {
  const entries = new Map<number, Vector>();
  let i = first;
  for (const token of text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,' ').split(/[\s,;]+/).filter(Boolean)) {
    if (/^@[0-9a-f]+$/i.test(token)) i = parseInt(token.slice(1),16) - origin;
    else entries.set(i++, parseValue(token,width,radix));
  }
  return entries;
}

export function importWords(data: Uint8Array, format: FileFormat, width: number, radix: Radix, first: number, origin: number) {
  if (format !== 'le' && format !== 'be') {
    return parseWords(new TextDecoder('utf8',{fatal:true}).decode(data),width,fileRadix(format,radix),first,origin);
  }
  const bytes = Math.ceil(width/8);
  if (data.length % bytes) throw Error('Incomplete binary word');
  const entries = new Map<number,Vector>();
  for (let i=0; i<data.length; i+=bytes) {
    const word = data.slice(i,i+bytes);
    if (format === 'le') word.reverse();
    const text = Array.from(word,byte => byte.toString(16).padStart(2,'0')).join('');
    entries.set(first++,parseValue(text,width,'hex'));
  }
  return entries;
}

export function exportWords(words: Vector[], format: FileFormat, radix: Radix) {
  if (format === 'le' || format === 'be') {
    const bytes = Math.ceil(words[0].length/8);
    const data = new Uint8Array(words.length * bytes);
    words.forEach((word,i) => {
      if (word.some(b => b !== '0' && b !== '1')) throw Error('X/Z: use BIN text');
      for (let j=0; j<bytes; j++) data[i*bytes+(format==='le'?j:bytes-j-1)] = Number.parseInt(formatValue(word.slice(8*j,8*j+8),'bin'),2);
    });
    return data;
  }
  const base = fileRadix(format,radix);
  return words.map(word => {
    const text = formatValue(word,base);
    if (parseValue(text,word.length,base).join('') !== word.join('')) throw Error('X/Z: use BIN text');
    return text;
  }).join(format === 'csv' ? ',' : '\n') + '\n';
}
