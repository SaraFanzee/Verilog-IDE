import { lintArgs } from './lint-config';
import { applyImages } from './memory';
import { errorMessage, LocalizedError, message } from './i18n';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, delimiter, parse, win32 } from 'node:path';
import type { BuildOptions, BuildResult, Diagnostic, Netlist, Source } from './protocol';

const logHalfLimit = 1_000_000;

function run(executable: string, args: string[], cwd: string, environment: NodeJS.ProcessEnv) {
  return new Promise<{ code: number | null; log: string; truncated: boolean }>((resolveRun, reject) => {
    const child = spawn(executable, args, { cwd, env: environment, windowsHide: true });
    let head = '';
    let tail = '';
    let truncated = false;
    const timeout = setTimeout(() => {
      child.kill();
      reject(new LocalizedError(message('toolTimeout')));
    }, 45_000);
    const receive = (data: string) => {
      const headRoom = logHalfLimit - head.length;
      head += data.slice(0, headRoom);
      tail += data.slice(headRoom);
      if (tail.length <= logHalfLimit) return;
      truncated = true;
      tail = tail.slice(-logHalfLimit);
    };
    child.stdout.setEncoding('utf8').on('data', receive);
    child.stderr.setEncoding('utf8').on('data', receive);
    child.on('error', error => { clearTimeout(timeout); reject(error); });
    child.on('close', code => {
      clearTimeout(timeout);
      const log = truncated
        ? head.slice(0, (head.lastIndexOf('\n') + 1) || head.length) + '\n' + tail.slice(tail.indexOf('\n') + 1)
        : head + tail;
      resolveRun({ code, log, truncated });
    });
  });
}

// Slang expands a command file with its own argument parser. This keeps paths
// containing spaces out of the Yosys command parser.
function quote(value: string) {
  if (/[";\r\n\0\\]/.test(value)) throw new LocalizedError(message('invalidOption'));
  return `"${value}"`;
}

function buildScript(options: BuildOptions, files: string[], includes: string[], lint: boolean) {
  const { standard, top, mode, hierarchy, optimize, abc, observe, defines, parameters } = options;
  if (!['1364-2005', '1800-2017', '1800-2023'].includes(standard)) throw new LocalizedError(message('invalidStandard'));
  if (top && !/^[\w$]+$/.test(top)) throw new LocalizedError(message('invalidTop'));
  const read = ['--std', standard];
  const elaborate = !lint || options.lint?.mode !== 'quick';
  if (top && elaborate) read.push('--top', top);
  if (hierarchy && !lint) read.push('--best-effort-hierarchy');
  for (const directory of includes) read.push('-I', quote(directory.replaceAll('\\', '/')));
  for (const define of defines) read.push('-D', quote(define));
  if (elaborate) for (const parameter of parameters) read.push('-G', quote(parameter));
  read.push(...files.map(quote));
  const args = read.join('\n');
  const commands = ['read_slang -F inputs.f'];
  if (lint) return { args, script: commands[0] };
  commands.push('hierarchy -check -auto-top', 'proc', 'write_json source.json');
  const prepare = commands.join('\n');
  if (options.images?.length) commands.splice(0, commands.length, 'read_json source.json');
  if (observe) commands.push('setattr -set keep 1 w:*');
  if (mode === 'gate') {
    // Relative ABC scratch paths work with spaces and '#' in user profiles.
    // The parent job directory owns cleanup of all scratch files.
    if (abc) commands.push('scratchpad -set abc.nocleanup 1');
    // Preserve source-encoded state registers when source observation is enabled.
    commands.push(`synth${abc ? '' : ' -noabc'}${observe ? ' -nofsm' : ''}`);
  }
  else {
    commands.push('memory_map');
    if (optimize) commands.push('opt -keepdc');
  }
  commands.push(...(options.extraCommands ?? []), 'write_json design.json');
  return { args, prepare, script: commands.join('\n') };
}

function overlayPath(path: string) {
  const root = parse(path).root;
  const drive = root.replace(/[^a-z0-9]/gi, '_');
  return join('src', drive, path.slice(root.length));
}

// Yosys runs in a temporary workspace. Qualify literal memory filenames in
// the synthesis copy only, leaving editor text and lint positions intact.
async function memoryPaths(source: Source, workspace: string, copies: Map<string, string>) {
  if (!source.text.includes('$readmem')) return source.text;
  const directory = source.path ? resolve(dirname(source.path)).replaceAll('\\', '/') : '';
  const prefix = directory && JSON.stringify(directory.endsWith('/') ? directory : directory + '/').slice(1, -1);
  // Skip comments and consume whole strings and escaped identifiers so that
  // text resembling a system task inside them cannot start a match.
  const tokens = /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|\\\S+|[\w$]+|\S/g;
  let previous = '', before = '';
  let result = '', offset = 0;
  for (const match of source.text.matchAll(tokens)) {
    const token = match[0];
    if (token.startsWith('//') || token.startsWith('/*')) continue;
    const filename = (before === '$readmemh' || before === '$readmemb') && previous === '(';
    before = previous;
    previous = token;
    if (!filename || !token.startsWith('"') || token.length <= 2) continue;
    const path = token.slice(1, -1);
    const absolute = isAbsolute(path) || win32.isAbsolute(path);
    if (!absolute && !directory) continue;
    let qualified = absolute ? path : prefix + path;
    // Windows Yosys opens memory files through a narrow path API. Give it
    // a job-local ASCII name even when the temp directory itself is Unicode.
    if (process.platform === 'win32' && /[^\x00-\x7f]/.test(qualified)) {
      const original = resolve(qualified.replaceAll('\\\\', '\\'));
      let alias = copies.get(original);
      if (!alias) {
        alias = 'memory-' + copies.size + '.mem';
        try {
          await copyFile(original, join(workspace, alias));
          copies.set(original, alias);
        } catch {
          // Let Slang diagnose active references and ignore inactive branches.
          alias = undefined;
        }
      }
      if (alias) qualified = alias;
    }
    result += source.text.slice(offset, match.index) + '"' + qualified + '"';
    offset = match.index + token.length;
  }
  return result + source.text.slice(offset);
}

function findSource(files: Map<string, Source>, path: string) {
  const file = path.replaceAll('\\', '/');
  return files.get(file) ?? [...files].find(([name]) => file.endsWith('/' + name))?.[1];
}

interface SlangDiagnostic {
  severity?: 'error' | 'warning' | 'fatal error' | 'note';
  code: string;
  message: string;
  location?: string;
  optionName?: string;
  notes?: SlangDiagnostic[];
}

// JSON provides stable codes for localization and keeps secondary notes attached.
// Keep the original log for inspection and as a fallback on interrupted / large jobs.
async function lintDiagnostics(workspace: string, files: Map<string, Source>) {
  const path = join(workspace, 'diagnostics.json');
  const result: Diagnostic[] = [];
  function add(item: SlangDiagnostic) {
    const match = /^(.*):(\d+):(\d+)$/.exec(item.location ?? '');
    const source = match && findSource(files, match[1]);
    result.push({
      id: source?.id ?? '', line: Number(match?.[2] ?? 1), column: Number(match?.[3] ?? 1),
      severity: item.severity === 'fatal error' ? 'error' : item.severity ?? 'note',
      code: item.code, option: item.optionName, message: item.message,
      location: source ? undefined : item.location,
    });
    item.notes?.forEach(add);
  }
  try {
    if ((await stat(path)).size > 16 * logHalfLimit) return;
    const entries: SlangDiagnostic[] = JSON.parse(await readFile(path, 'utf8'));
    entries.forEach(add);
    return result;
  } catch { return undefined; }
}

function diagnostics(log: string, files: Map<string, Source>) {
  const result: Diagnostic[] = [];
  const lines = log.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const match = /^(.+?):(\d+):(?:(\d+):)?\s+(error|warning|note):\s+(.+)$/i.exec(line.trim());
    if (!match) continue;
    const source = findSource(files, match[1]);
    if (source) result.push({
      id: source.id, line: Number(match[2]), column: Number(match[3]) || Math.max(1, (lines[index + 2]?.indexOf('^') ?? -1) + 1),
      severity: match[4].toLowerCase() as Diagnostic['severity'], message: match[5],
    });
  }
  return result;
}

export async function hdlJob(sources: Source[], options: BuildOptions, lint: boolean, packagedRoot?: string): Promise<BuildResult> {
  let workspace: string | undefined;
  try {
    workspace = await mkdtemp(join(tmpdir(), 'verilog-ide-'));
    const executableName = process.platform === 'win32' ? 'yosys.exe' : 'yosys';
    const root = packagedRoot && existsSync(join(packagedRoot, 'bin', executableName))
      ? packagedRoot : process.env.VERILOG_IDE_TOOLCHAIN;
    const executableFile = lint ? (process.platform === 'win32' ? 'slang.exe' : 'slang') : executableName;
    const executable = root ? join(resolve(root), 'bin', executableFile) : executableFile;
    const environment = { ...process.env };
    if (root) {
      for (const key of Object.keys(environment)) if (key.toUpperCase() === 'PATH') delete environment[key];
      environment.PATH = [join(root, 'bin'), ...(process.platform === 'win32' ? [join(root, 'lib')] : []), process.env.PATH].join(delimiter);
    }
    const files = new Map<string, Source>();
    const copies = new Map<string, string>();
    const includes = new Set(options.includes);
    const inputs: string[] = [];
    for (const [index, source] of sources.entries()) {
      const relative = (source.path ? overlayPath(source.path) : join('scratch', basename(source.name)))
        .replaceAll('\\', '/');
      if (files.has(relative)) throw new LocalizedError(message('duplicateFile', { name: source.name }));
      const path = join(workspace, relative);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, lint ? source.text : await memoryPaths(source, workspace, copies), 'utf8');
      files.set(relative, source);
      if (source.path) {
        files.set(source.path.replaceAll('\\', '/'), source);
        includes.add(dirname(source.path));
      } else if (!source.name) throw new LocalizedError(message('missingFileName', { index: index + 1 }));
      if (!/\.(svh|vh)$/i.test(source.name)) inputs.push(relative);
    }
    if (!inputs.length) return { ok: false, log: '', logMessage: message('noInputs'), diagnostics: [] };
    const { args, script, prepare } = buildScript(options, inputs, [...includes], lint);
    await writeFile(join(workspace, 'inputs.f'), args, 'utf8');
    let preparation = '';
    if (prepare && options.images?.length) {
      await writeFile(join(workspace, 'prepare.ys'), prepare);
      const first = await run(executable, ['-Q', '-T', '-s', 'prepare.ys'], workspace, environment);
      if (first.code !== 0) return { ok: false, log: first.log, diagnostics: diagnostics(first.log, files) };
      preparation = '[prepare.ys]\n' + prepare + '\n' + first.log + '\n';
      const path = join(workspace, 'source.json');
      const original = JSON.parse(await readFile(path, 'utf8')) as Netlist;
      applyImages(original, options.images);
      await writeFile(path, JSON.stringify(original));
    }
    await writeFile(join(workspace, 'job.ys'), script, 'utf8');
    const argv = lint ? ['-F', 'inputs.f', '--diag-json', 'diagnostics.json', ...lintArgs(options.lint)]
      : ['-Q', '-T', '-s', 'job.ys'];
    const { code, log, truncated } = await run(executable, argv, workspace, environment);
    const items = lint ? await lintDiagnostics(workspace, files) : undefined;
    const result: BuildResult = { ok: code === 0, log, diagnostics: items ?? diagnostics(log, files) };
    if (truncated) result.logMessage = message('toolLogTruncated');
    else if (!log && code !== 0) result.logMessage = message('toolExit', { code });
    if (!lint) result.log = preparation + `[job.ys]\n${script}\n\n[inputs.f]\n${args}\n\n${result.log}`;
    if (!result.ok || lint) return result;
    result.netlist = JSON.parse(await readFile(join(workspace, 'design.json'), 'utf8')) as Netlist;
    result.sourceNetlist = JSON.parse(await readFile(join(workspace, 'source.json'), 'utf8')) as Netlist;
    result.top = Object.keys(result.netlist.modules).find(name => /1$/.test(result.netlist!.modules[name].attributes?.top ?? ''));
    if (!result.top) throw new LocalizedError(message('noTop'));
    return result;
  } catch (error) {
    const detail = errorMessage(error);
    if (typeof detail !== 'string') return { ok: false, log: '', logMessage: detail, diagnostics: [] };
    return { ok: false, log: detail, logMessage: detail.includes('ENOENT') ? message('missingTools') : undefined, diagnostics: [] };
  } finally {
    if (workspace) await rm(workspace, { recursive: true, force: true }).catch(() => {});
  }
}
