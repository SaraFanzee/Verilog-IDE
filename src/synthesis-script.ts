import type { BuildOptions } from './protocol';

type ScriptOptions = Pick<BuildOptions, 'mode' | 'template' | 'observe' | 'optimize' | 'abc' | 'extraCommands'>;

// The editor and the backend use the same generator. File names and Slang
// options stay in inputs.f, which is rebuilt for each set of open sources.
export function synthesisScript(options: ScriptOptions): string {
  const { template = options.mode, observe, optimize, abc } = options;
  const commands = ['read_slang -F inputs.f', 'hierarchy -check -auto-top', 'proc', 'write_json source.json'];
  if (observe) commands.push('setattr -set keep 1 w:*');

  if (template === 'rtl' || template === 'rtlFull') {
    commands.push('memory_map');
    if (optimize) commands.push(template === 'rtl' ? 'opt -keepdc' : 'opt -full');
  } else {
    // Relative ABC paths work with spaces and '#' in user profiles. The job
    // directory owns cleanup. Keep source state encodings when observing.
    if (abc) commands.push('scratchpad -set abc.nocleanup 1');
    if (template === 'gate') {
      commands.push(`synth${abc ? '' : ' -noabc'}${observe ? ' -nofsm' : ''}`);
    } else {
      commands.push('opt');
      if (!observe) commands.push('fsm', 'opt');
      commands.push('wreduce', 'opt');
      if (template === 'area') commands.push('share -aggressive', 'opt -full');
      commands.push('alumacc');
      // Compress products and sums to full adders before techmap implements
      // the final $alu with its parallel-prefix carry network.
      if (template === 'arithmetic') commands.push('maccmap');
      commands.push('memory', 'opt', 'techmap', 'opt -full');
      if (abc) {
        if (template !== 'area') commands.push('ltp -noff');
        commands.push(template === 'timing'
          ? 'abc -g simple -script +strash;balance;rewrite;refactor;balance;map'
          : 'abc', 'opt_clean');
      }
      commands.push('check', 'stat');
      if (template !== 'area') commands.push('ltp -noff');
    }
  }
  commands.push(...(options.extraCommands ?? []), 'write_json design.json');
  return commands.join('\n');
}

// The memory editor modifies the source snapshot before mapping. Only split
// at a standalone export, never inside a comment, log message, or ABC script.
export function scriptStages(script: string) {
  const lines = script.split(/\r?\n/);
  const snapshot = /^\s*write_json\s+(source|design)\.json(?:\s*;)?(?:\s+#.*)?\s*$/;
  const snapshots = lines.map(line => snapshot.exec(line)?.[1]);
  const source = snapshots.indexOf('source');
  const design = snapshots.indexOf('design');
  if (source < 0 || source !== snapshots.lastIndexOf('source')) return 'source';
  if (design <= source || design !== snapshots.lastIndexOf('design')) return 'design';
  return {
    prepare: lines.slice(0, source + 1).join('\n'),
    resume: ['read_json source.json', ...lines.slice(source + 1)].join('\n'),
  };
}

export function scriptProblem(script: string): 'source' | 'design' | undefined {
  const stages = scriptStages(script);
  return typeof stages === 'string' ? stages : undefined;
}
