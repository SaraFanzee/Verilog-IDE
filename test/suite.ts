import { commandWords, writeCommands } from './rendering/commands';
import { checkAdapter } from './rendering/gpu';
import { viewportCoverage } from './rendering/viewport';
import { clockSchedule, restoredSchedule, sampledEnable, sparseSchedule, workerBudget, narrowArithmetic } from './simulation/scheduling';
import { clockParity, fourStateParity } from './simulation/parity';
import { feedbackPlacement, foldedPlacement } from './layout/placement';
import { checkRoutingParity } from './layout/parity';
import { measure } from './layout/metrics';
import { defaultLint, extraLintArgs, levelFor, lintArgs, validConfig } from '../src/lint-config';
import { rules } from '../src/lint-rules';
import { diagnosticMessage } from '../src/diagnostic-message';
import { diagnosticZh } from '../src/diagnostic-zh';
import { moduleRanges, fileKind } from '../src/source-editor';
import { checkStorage, type Memory } from '../src/memory';
import { parseWords, importWords, exportWords } from '../src/memory-file';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hdlJob } from '../src/backend';
import { scriptProblem, synthesisScript } from '../src/synthesis-script';
import { compile, formatValue, parseValue } from '../src/design';
import { Simulation } from '../src/simulation';
import { makeCell } from '../src/cells';
import type { Scope, Vector } from '../src/design';
import { diagramConnections } from '../src/schematic-nets';
import { routeChannels, routeLargeGraph, routeNets, routePaths } from '../src/routing';
import { optimizeLayout, refineLayout, spaceWireLabels } from '../src/optimize-layout';
import type { Route, Terminal } from '../src/routing';
import { defaultDelay } from '../src/simulation';
import { criticalPath } from '../src/critical-path';
import { symbolKind, symbolShape } from '../src/symbols';
import { routeBranch } from '../src/routing';
import type { BuildOptions, Source } from '../src/protocol';

const options: BuildOptions = {
  standard: '1800-2023', top: 'top', mode: 'rtl', optimize: true,
  hierarchy: true, abc: false, observe: true, includes: [], defines: [], parameters: [],
};
function source(text: string): Source { return { id: 'test', name: 'test design.sv', text }; }

async function test(name: string, fn: () => unknown | Promise<unknown>) {
  await fn();
  console.log('OK', name);
}

await test('schematic viewport covers preview, long crossings, large pans and detail transitions', viewportCoverage);
const hasRustSimulation = (process.env.SIMULATION_BACKEND || process.env.ROUTING_BACKEND) !== 'ts';
await test('worker budgets count active ticks independently of simulated time', workerBudget);
await test('narrow add and subtract match BigInt across signs, widths and unknowns', narrowArithmetic);
await test('sparse schedules respect step budgets, word boundaries and late edits', sparseSchedule);
await test('extending time and rewinding restore due events and inertial cancellation', restoredSchedule);
await test('adaptive evaluation and fractional clocks preserve sampled edges', () => clockSchedule(hasRustSimulation));
await test('clocked inputs sample simultaneous data and enable across deposits and rewind', sampledEnable);

if (hasRustSimulation) {
  await test('Rust and TS agree on four-state vectors, signed arithmetic and mixed delta cycles', fourStateParity);
  await test('Rust and TS agree on clock polarities, delayed outputs, deposits and replay', clockParity);
}

if (process.env.ROUTING_BACKEND !== 'ts') {
  await test('Rust and TypeScript agree on routing, rerouting and optimization', checkRoutingParity);
  await test('folded ranks keep drivers to the left and shorten shared-control nets', foldedPlacement);
  await test('Rust placement handles deep feedback, self loops, disconnected components and isolated ports', feedbackPlacement);
}

await test('source breadcrumbs skip comments, strings and definitions and keep unsaved modules', () => {
  const text = [
    '// module skip; endmodule', '/* module skip2; */', '`define SAMPLE module other;',
    'module /* header */ automatic counter$1;', 'initial $display("endmodule module hidden;");',
    'endmodule', 'module \\cpu.core ; endmodule module pending(',
  ].join('\n');
  const ranges = moduleRanges(text);
  assert.deepEqual(ranges.map(range => range.name), ['counter$1', '\\cpu.core', 'pending']);
  assert.equal(text.slice(ranges[0].start, ranges[0].nameOffset), 'module /* header */ automatic ');
  assert.equal(text.slice(ranges[1].start, ranges[1].end), 'module \\cpu.core ; endmodule');
  assert.equal(ranges[2].end, text.length);
  assert.deepEqual(['mod.sv', 'code.V', 'defs.svh', 'defs.vh', 'other'].map(fileKind), ['SV', 'V', 'SVH', 'VH', 'HDL']);
});

for (const prefix of ['', '中文 ']) await test(`memory files resolve beside each source, including duplicate names (${prefix || 'ASCII'})`, async () => {
  const root = await mkdtemp(join(tmpdir(), prefix + 'memory files '));
  try {
    const files = [source('module top(input a, output [7:0] x,y,z); rom1 u(a,x,z); rom2 v(a,y); endmodule')];
    for (const name of ['rom1', 'rom2']) {
      const dir = join(root, name);
      await mkdir(dir);
      await writeFile(join(dir, 'data.hex'), name === 'rom1' ? 'A5 00' : '3C 00');
      const text = name === 'rom1' ? `module rom1(input a, output [7:0] x,z);
        reg [7:0] m[0:1], n[0:1];
        initial begin
          // $readmemh("ignored.hex", m);
          $readmemh /* data */ ("data.hex", m);
          $readmemb(
            "../${prefix}other data.bin", n, 0, 1);
        end
        assign x=m[a]; assign z=n[a]; endmodule` :
        `module rom2(input a, output [7:0] y);
        reg [7:0] m[0:1];
        initial $readmemh("./data.hex",m);
        assign y=m[a]; endmodule`;
      files.push({ id: name, name: 'rom.sv', path: join(dir, 'rom.sv'), text });
    }
    await writeFile(join(root, prefix + 'other data.bin'), '10101010 00000000');
    for (const absolute of [false, true]) {
      if (absolute) files[2].text = files[2].text.replace('./data.hex', join(root, 'rom2', 'data.hex').replaceAll('\\', '/'));
      const result = await hdlJob(files, options, false);
      assert(result.ok && result.netlist && result.top, result.log);
      const design = compile(result.netlist, result.top);
      const sim = new Simulation(design, { period: 20, end: 100 });
      sim.advance(100);
      const read = (name: string) => formatValue(sim.value(design.signals.find(s => s.name === name)!.bits!, 100), 'hex');
      assert.deepEqual(['x','y','z'].map(read), ['A5','3C','AA']);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

await test('memory file round trips, addresses, unknowns and byte order', () => {
  const words = ['DEADBEEF','01234567'].map(v => parseValue(v,32,'hex'));
  for (const codec of ['hex','binary','text','csv','le','be'] as const) {
    const encoded = exportWords(words,codec,'hex');
    const data = typeof encoded === 'string' ? new TextEncoder().encode(encoded) : encoded;
    if (codec === 'le') assert.deepEqual([...data.slice(0,4)], [239,190,173,222]);
    if (codec === 'be') assert.deepEqual([...data.slice(0,4)], [222,173,190,239]);
    assert.deepEqual([...importWords(data,codec,32,'hex',3,0)], [[3,words[0]],[4,words[1]]]);
  }
  assert.throws(() => importWords(new Uint8Array(3),'le',32,'hex',0,0));
  assert.throws(() => exportWords([['x','0','1','z']],'hex','hex'));
  assert.throws(() => exportWords([['x','0','1','z']],'be','hex'));
  assert.deepEqual([...parseWords('/* data */ @12 01xz // last',4,'bin',0,16)], [[2,['z','x','1','0']]]);
});

await test('unsafe shared and partial storage is read-only', () => {
  const m: Memory = { id:'m', name:'m', label:'m', module:'top', start:0, width:2, rom:false,
    initial:[], ports:[], writable:[], words:[[0,1],[1,2],[3,4],[5,6],[7,'0'],[8,9],[10,11]] };
  const cells = [[0],[1],[2],[3,4,12],[5,6],[7],[8,9],[10,11]].map((bits,i) => ({
    id:String(i), name:'q', type:'$dff', pins:[{ name:'Q', bits, direction:'output' as const }],
  }));
  checkStorage([m],cells,[9]);
  assert.deepEqual(m.writable,[false,false,false,true,false,false,true]);
});

await test('memory images, deposit precedence, delayed writes, rewind and removal', async () => {
  const fixture = source(`module top(input clk,we,input [1:0] a,input [7:0] d,output [7:0] y,z);
    reg [7:0] ram[0:3],rom[0:3];
    initial begin ram[0]=7;rom[0]=12;rom[1]=13;rom[2]=8;rom[3]=9;end
    always @(posedge clk) if(we) ram[a]<=d;
    assign y=ram[a];assign z=rom[a];endmodule`);
  for (const mode of ['rtl', 'gate'] as const) {
    const images = [{ module:'top', name:'rom', start:0, words: ['aa','bb','cc','dd'].map(v => parseValue(v,8,'hex')) }];
    const script = synthesisScript({ ...options, mode }).replace('write_json source.json',
      'log BEFORE_IMAGE\nwrite_json source.json\nlog AFTER_IMAGE');
    const result = await hdlJob([fixture], { ...options, mode, images, script }, false);
    assert(result.ok && result.netlist && result.top, result.log);
    assert.match(result.log, /^BEFORE_IMAGE$[\s\S]*^AFTER_IMAGE$/m);
    const design = compile(result.netlist, result.top, result.sourceNetlist);
    const ram = design.memories!.find(m => m.name === 'ram')!;
    const rom = design.memories!.find(m => m.name === 'rom')!;
    assert(ram.writable.every(Boolean), mode);
    assert(!rom.writable.some(Boolean));
    const signal = (name:string) => design.signals.find(s => s.name === name)!;
    const sim = new Simulation(design, { period: 100, end: 300 });
    sim.edit(signal('we').id,0,['1'],'end');
    sim.edit(signal('d').id,0,parseValue('35',8,'hex'),'end');
    const event = { id:ram.id,index:0,time:50,value:parseValue('af',8,'hex') };
    assert.throws(() => sim.replaceDeposits([{...event,id:rom.id}]));
    sim.advance(300);
    const read = (time:number) => formatValue(sim.value(ram.words[0]!,time),'hex');
    assert.equal(formatValue(sim.value(signal('z').bits!,90),'hex'),'AA');
    assert.equal(read(49),'07');
    assert.equal(read(90),'35');
    sim.replaceDeposits([event]);
    sim.advance(300);
    assert.equal(read(50),'AF');
    assert(sim.storageChanges(50).some(bit => ram.words[0]!.includes(bit)));
    assert.deepEqual(sim.storageChanges(51),[]);
    assert.equal(read(90),'AF');
    assert.equal(formatValue(sim.value(signal('y').bits!,90),'hex'),'AF');
    assert.equal(read(190),'35');
    sim.replaceDeposits([]);
    sim.advance(300);
    assert.equal(read(90),'35');
    sim.setDelays(Object.fromEntries(design.cells.map(c => [c.type,0])));
    sim.replaceDeposits([event]);
    sim.advance(300);
    assert.equal(read(50),'AF');
    assert.equal(read(150),'35');
    sim.replaceDeposits([{...event,time:0}, {...event,time:180,value:parseValue('zz',8,'hex')}]);
    sim.advance(300);
    assert.equal(read(0),'AF');
    assert.equal(read(180),'ZZ');
    sim.edit(signal('we').id,10,['0'],'end');
    sim.advance(300);
    assert.equal(read(90),'AF');
    assert.equal(read(190),'ZZ');
    sim.setTiming({period:100,end:300},true);
    sim.advance(300);
    assert.equal(read(190),'07');
  }
});

await test('radices and four-state vector input', () => {
  assert.deepEqual(parseValue('-2', 4, 'int'), ['0', '1', '1', '1']);
  assert.equal(formatValue(parseValue('0xf', 8, 'hex'), 'uint'), '15');
  assert.equal(formatValue(parseValue('z', 5, 'bin'), 'hex'), 'ZZ');
  assert.equal(formatValue(parseValue('101_zzzz_10z1_1110', 15, 'bin'), 'hex'), '5ZXE');
  assert.equal(formatValue(parseValue('zz_zzzx_0000', 10, 'bin'), 'hex'), 'ZX0');
  assert.equal(formatValue([], 'hex'), '');
  assert.equal(formatValue(parseValue('0x5', 3, 'hex'), 'bin'), '101');
  assert.throws(() => parseValue('0x8', 3, 'hex'));
});

await test('gate details keep the base gate geometry', () => {
  for (const [base, variants] of [['and', ['nand', 'andnot']], ['or', ['nor', 'ornot', 'xor', 'xnor']], ['buf', ['not']]] as const) {
    const original = symbolShape(base, 48, 48);
    for (const variant of variants) {
      const shape = symbolShape(variant, 48, 48);
      assert.equal(shape.body, original.body, variant);
      assert.equal(shape.tip, original.tip, variant);
    }
  }
  assert.equal(symbolShape('xor', 48, 48).extra, symbolShape('xnor', 48, 48).extra);
});

await test('compact overview writes ordered subpaths and junctions directly into Wasm storage', () => {
  const lines = [
    { d: 'M -2.75 1 L 4.125 1 L 4.125 -3 M 8 2 L 8 8', dots: [8, 2, 8, 8] },
    { d: 'M 1e-7 0 L 1e-7 2', dots: [] },
  ];
  const memory = new Float64Array(commandWords(lines) + 2).fill(77);
  writeCommands(lines, memory.subarray(1, -1));
  assert.deepEqual([...memory], [77, 0, -2.75, 1, 4.125, 1, 0, 4.125, 1, 4.125, -3,
    0, 8, 2, 8, 8, -1, 8, 2, 0, 0, -1, 8, 8, 0, 0, 1, 1e-7, 0, 1e-7, 2, 77]);
  writeCommands([], new Float64Array(0));
  assert.throws(() => writeCommands(lines, memory), /buffer size/);
  assert.throws(() => commandWords([{ d: '', dots: [1] }]), /junction/);
  for (const d of ['M 1 1 L 3 4', 'M 1', 'M 1 2 Q 3 2', 'L 1 1', 'M 1 NaN', 'M 1 Infinity'])
    assert.throws(() => writeCommands([{ d, dots: [] }], new Float64Array(5)));
});

await test('rendering benchmark separates hardware and software adapters', () => {
  for (const name of ['ANGLE (Google, SwiftShader Device)', 'llvmpipe', 'lavapipe', 'Microsoft Basic Render Driver', 'WARP']) {
    assert.throws(() => checkAdapter(name, false, false), /Expected hardware/);
    assert.equal(checkAdapter(name, false, true), true);
  }
  assert.throws(() => checkAdapter('Fallback adapter', true, false), /Expected hardware/);
  assert.throws(() => checkAdapter('unknown', false, false), /Expected hardware/);
  assert.throws(() => checkAdapter('', true, true), /Expected software/);
  assert.throws(() => checkAdapter('Intel Iris Xe', false, true), /Expected software/);
  assert.equal(checkAdapter('Intel Iris Xe', false, false), false);
});

await test('absolute overview paths place gate curves and both selector slopes', () => {
  const gate = symbolShape('and', 48, 48);
  assert.equal(gate.placedBody!(240, 64, 1.5), 'M 255 68 H 273.12 Q 300 68, 300 88 Q 300 108, 273.12 108 H 255 Z');
  assert.equal(symbolShape('mux', 72, 48).placedBody!(241, 64, .75), 'M 247.75 67 L 289 79 V 97 L 247.75 109 Z');
  assert.equal(symbolShape('demux', 72, 48).placedBody!(241, 64, .75), 'M 247 79 L 288.25 67 V 109 L 247 97 Z');
  assert.equal(symbolShape('or', 48, 48).placedBody, undefined);
});

await test('pin positions follow curved gate inputs and sloping port edges', () => {
  for (const kind of ['or', 'nor', 'ornot', 'xor', 'xnor']) {
    const { inputAt } = symbolShape(kind, 48, 48);
    const x = kind.startsWith('x') ? 5 : 10;
    assert.equal(inputAt(24), x + 8.5);
    assert.equal(inputAt(14), x + 6.375);
    assert.equal(inputAt(34), inputAt(14));
  }
  const port = symbolShape('inout', 56, 48);
  assert.equal(port.inputAt(24), 0);
  assert.equal(port.inputAt(10), 8);
  assert.equal(port.inputAt(38), 8);
});

await test('bus adapters retain pin order, fanout, repeated bits and literal lanes', () => {
  const scope: Scope = { id: '["top"]', label: 'top', signalIds: [], parts: [
    { id: 'src', name: 'src', signal: 'src', type: 'input', pins: [{ name: 'src', direction: 'output', bits: [0, 1, 2, 3] }] },
    { id: 'and', name: 'and', type: '$and', pins: [
      { name: 'A', direction: 'input', bits: [0, 1, 2, 3] },
      { name: 'B', direction: 'input', bits: [2, 2, '0', 1] }] },
    { id: 'reverse', name: 'reverse', type: 'output', pins: [{ name: 'v', direction: 'input', bits: [3, 2, 1, 0] }] },
  ] };
  const before = JSON.stringify(scope);
  const { parts, nets } = diagramConnections(scope, []);
  const wireAt = (part: number, pin: number) => nets.filter(n => n.endpoints.some(e => e.part === part && e.pin === pin));
  for (const [i, part] of scope.parts.entries()) for (const [j, p] of part.pins.entries()) {
    const wires = wireAt(i, j);
    assert.equal(wires.length, 1);
    assert.deepEqual(wires[0].signal.bits, p.bits);
  }
  assert.equal(wireAt(0, 0)[0], wireAt(1, 0)[0]);
  const join = parts[wireAt(1, 1)[0].endpoints.find(e => e.part >= scope.parts.length)!.part];
  assert.equal(join.type, '@join');
  assert(join.pins.some(p => p.name === "1'b0" && p.mapping === "and.B[2] = 1'b0" && p.bits[0] === '0'));
  assert(join.pins.some(p => p.name === '{src[1], 2×src[2]}' && p.mapping?.startsWith('{and.B[3], and.B[1:0]} = ')));
  assert.equal(JSON.stringify(scope), before);
});

await test('adapter labels use declared indices, repeated sources and sized four-state constants', () => {
  const bits = [10, 11, 12, 13];
  const scope: Scope = { id: '["top"]', label: 'top', signalIds: [], parts: [
    { id: 'bus', name: 'bus', type: 'input', pins: [{ name: 'bus', direction: 'output', bits }] },
    { id: 'cell', name: 'cell', type: '$mux', pins: [
      { name: 'A', direction: 'input', bits: [...Array(32).fill('0'), 10, 'x', 'z', '0'] },
      { name: 'B', direction: 'input', bits: Array(32).fill(11) },
      { name: 'C', direction: 'input', bits: [12, 13] },
    ] },
  ] };
  const { parts } = diagramConnections(scope, [{ id: '["top","bus"]', name: 'bus', bits, width: 4, offset: 4,
    upto: true, direction: 'input', editable: true, clock: false, signed: false }]);
  const labels = parts.slice(2).flatMap(part => part.pins.map(pin => pin.name));
  for (const name of ['bus[4:7]', 'bus[4:5]', '32×bus[6]', '32\'b0', '3\'b0zx', 'cell.B[31:0]']) assert(labels.includes(name), name);
});

await test('anonymous adapter labels identify the driving and receiving instances', () => {
  const bus = Array.from({length: 15}, (_, i) => i + 1);
  const scope: Scope = { id: '["top"]', label: 'top', signalIds: [], parts: [
    { id: 'consumer', name: 'consumer', type: '$not', pins: [{name: 'A', direction: 'input', bits: bus}] },
    { id: 'source', name: 'Y', type: '$add', pins: [{name: 'Y', direction: 'output', bits: bus}] },
    ...['$procmux$50', '$procmux$51'].map((name, i) => ({ id: name, name, type: '$mux',
      pins: [{name: 'B', direction: 'input' as const, bits: Array(15).fill(bus[i])}] })),
  ] };
  const { parts } = diagramConnections(scope, []);
  const split = parts.find(p => p.type === '@split')!;
  assert.equal(split.pins[0].name, 'Y.Y[14:0]');
  assert(split.pins.some(p => p.name === 'Y.Y[1]'));
  const joins = parts.filter(p => p.type === '@join');
  assert.deepEqual(joins.map(p => p.pins[0].name), ['$procmux$50.B[14:0]', '$procmux$51.B[14:0]']);
  assert.equal(joins[0].pins[1].mapping, '$procmux$50.B[14:0] = 15×Y.Y[0]');
});

await test('mux candidates keep complete source buses while a side branch takes a slice', async () => {
  const result = await hdlJob([source(`
    module top(input [7:0] a, b, input sel, output logic [7:0] c, output [7:0] temp);
      assign temp = {a[7:1], 1'b1};
      always_comb case (sel)
        1'b0: c = a;
        1'b1: c = b;
      endcase
    endmodule
  `)], options, false);
  assert(result.ok && result.netlist, result.log);
  const design = compile(result.netlist, 'top', result.sourceNetlist);
  const { parts, nets } = diagramConnections(design.scopes[0], design.signals);
  const mux = parts.findIndex(part => part.type === '$pmux');
  const candidate = (name: string) => nets.find(net => net.endpoints.some(end => end.part === mux && parts[mux].pins[end.pin].name === name))!;
  const splitter = parts.findIndex(part => part.type === '@split');
  assert.deepEqual(parts[mux].pins.filter(pin => pin.modelPin === 'B').map(pin => pin.name), ['B0', 'B1']);
  assert(candidate('B0').endpoints.some(end => parts[end.part].name === 'b'));
  assert(candidate('B1').endpoints.some(end => parts[end.part].name === 'a'));
  assert.deepEqual(parts[splitter].pins.map(pin => pin.name), ['a[7:0]', 'a[7:1]']);
  const trunk = nets.find(net => net.aliases.some(alias => alias.label === 'a'))!;
  assert.deepEqual(trunk.endpoints.map(end => parts[end.part].pins[end.pin].direction).sort(), ['input', 'input', 'output']);
  assert.equal(trunk, candidate('B1'));
  const slice = nets.find(net => net.aliases.some(alias => alias.label === 'temp[7:1]'))!;
  assert(slice.endpoints.some(end => end.part === splitter));
  assert(!slice.endpoints.some(end => end.part === mux));
  for (const net of nets) {
    const pins = net.endpoints.map(end => parts[end.part].pins[end.pin]);
    assert.equal(pins.filter(pin => pin.direction === 'output').length, 1);
  }
});

await test('layout benchmark counts bends and proper crossings and rejects broken wiring', () => {
  const boxes = [[0, 4], [10, 5], [4, 0], [4, 10]].map(([x, y]) => ({ x, y, width: 2, height: 2 }));
  const pin = (part: number, side: Terminal['side'], x: number, y: number) => ({ part, at: { side, point: { x, y } } });
  const groups = [[pin(0, 'right', 2, 1), pin(1, 'left', 0, 1)], [pin(2, 'bottom', 1, 2), pin(3, 'top', 1, 0)]];
  const routes: Route[] = [
    { joints: [], segments: [
      [{ x: 8, y: 5 }, { x: 2, y: 5 }], [{ x: 8, y: 5 }, { x: 8, y: 6 }], [{ x: 8, y: 6 }, { x: 10, y: 6 }],
    ] },
    { joints: [], segments: [[{ x: 5, y: 10 }, { x: 5, y: 2 }]] },
  ];
  const check = () => measure({ boxes, groups }, { boxes, routes, width: 12, height: 12 });
  assert.deepEqual(check(), { boxes: 4, nets: 2, pins: 4, length: 17, bends: 2, crossings: 1, width: 12, height: 12, area: 144 });
  boxes.push({ x: 3, y: 4, width: 2, height: 2 });
  assert.throws(check, /Overlapping/);
  boxes.pop();
  routes[0].segments.splice(1, 1);
  assert.throws(check, /Disconnected pin/);
});

await test('iterative layout routes a 20,000-stage chain, feedback and shared clock', () => {
  const count = 20_000;
  const kinds = ['clock', ...Array(count).fill('cell'), 'output'];
  const boxes = kinds.map(() => ({ x: 0, y: 0, width: 8, height: 8 }));
  const output = (part: number) => ({ part, direction: 'output' as const,
    at: { side: 'right' as const, point: { x: 8, y: 2 } } });
  const input = (part: number, y: number) => ({ part, direction: 'input' as const,
    at: { side: 'left' as const, point: { x: 0, y } } });
  const groups = Array.from({ length: count }, (_, i) => [output(i + 1), input(i + 2, 2)]);
  groups[count - 1].push(input(1, 2));
  groups.push([output(0), ...Array.from({ length: count }, (_, i) => input(i + 1, 6))]);
  const layout = routeLargeGraph(boxes, groups, kinds);
  assert.equal(layout.routes.length, groups.length);
  for (let i = 1; i < boxes.length; i++) {
    const prev = layout.boxes[i - 1], current = layout.boxes[i];
    assert(current.x > prev.x + prev.width);
  }
  for (const i of [0, count - 1, count]) {
    const pins = groups[i].map(({ part, at }) => ({
      x: layout.boxes[part].x + at.point.x, y: layout.boxes[part].y + at.point.y,
    }));
    for (const end of [pins[1], pins.at(-1)!]) {
      assert(routeBranch(layout.routes[i], pins[0], end).length >= 2);
    }
  }
});

await test('channel fallback and grid routing use vertical leads at top and bottom ports', () => {
  const boxes = [{ x: 4, y: 4, width: 6, height: 6 }, { x: 22, y: 18, width: 6, height: 6 }];
  const group = [
    { part: 0, at: { point: { x: 3, y: 6 }, side: 'bottom' as const }, direction: 'output' as const },
    { part: 1, at: { point: { x: 3, y: 0 }, side: 'top' as const }, direction: 'input' as const },
  ];
  const absolute = (placement: typeof boxes) => group.map(({ part, at }) =>
    ({ side: at.side, point: { x: placement[part].x + at.point.x, y: placement[part].y + at.point.y } }));
  const fallback = optimizeLayout(routeChannels(boxes, [group]));
  const primary = optimizeLayout({ boxes, routes: routeNets(40, 35, boxes, [absolute(boxes)]), width: 40, height: 35 });
  for (const layout of [primary, fallback]) {
    const [start, end] = absolute(layout.boxes).map(at => at.point);
    const path = routeBranch(layout.routes[0], start, end);
    assert(path.length >= 3);
    assert.equal(path[1].x, start.x);
    assert(path[1].y > start.y);
    assert.equal(path.at(-2)?.x, end.x);
    assert(path.at(-2)!.y < end.y);
  }
});

await test('bus adapters preserve real shared and undriven slice connections', () => {
  const scope: Scope = { id: '["top"]', label: 'top', signalIds: [], parts: [
    { id: 'a', name: 'a', type: 'input', pins: [{ name: 'a', direction: 'output', bits: [0, 1] }] },
    { id: 'b', name: 'b', type: 'input', pins: [{ name: 'b', direction: 'output', bits: [0] }] },
    { id: 'c', name: 'c', type: 'output', pins: [{ name: 'c', direction: 'input', bits: [0, 2] }] },
    { id: 'd', name: 'd', type: 'output', pins: [{ name: 'd', direction: 'input', bits: [2] }] },
  ] };
  const { parts, nets } = diagramConnections(scope, []);
  assert.deepEqual(parts, scope.parts);
  assert.deepEqual(nets.find(net => net.localBits.includes(0))?.endpoints.map(end => parts[end.part].name), ['a', 'b', 'c']);
  assert.deepEqual(nets.find(net => net.localBits.includes(2))?.endpoints.map(end => parts[end.part].name), ['c', 'd']);
});

await test('child port aliases stay inside the child schematic', async () => {
  const hdl = source(`
    module top(input [7:0] addr, output c);
      A a(.addr(addr), .c(c));
    endmodule
    module A(input [7:0] addr, output c);
      assign c = addr[0];
    endmodule
  `);
  for (const mode of ['rtl', 'gate'] as const) {
    const result = await hdlJob([hdl], { ...options, mode }, false);
    assert(result.ok && result.netlist, result.log);
    const design = compile(result.netlist, 'top', result.sourceNetlist);
    const [top, child] = design.scopes;
    const signalsFor = (scope: Scope) => design.signals.filter(s => scope.signalIds.includes(s.id));
    const { parts, nets } = diagramConnections(top, signalsFor(top));
    const wire = (name: string) => nets.find(net => net.aliases.some(alias => alias.label === name))!;
    const contacts = (name: string) => wire(name).endpoints.map(({ part, pin }) =>
      parts[part].name + '.' + parts[part].pins[pin].name).sort();
    assert.equal(parts.length, top.parts.length, mode + ' adds no redundant bus splitter');
    assert.deepEqual(contacts('addr'), ['a.addr', 'addr.addr']);
    assert.deepEqual(contacts('c'), ['a.c', 'c.c']);
    assert.equal(wire('addr').signal.bits?.[0], wire('c').signal.bits?.[0], 'wire values share the simulation bit');

    const inner = diagramConnections(child, signalsFor(child));
    assert(inner.parts.some(part => part.type === '@split'), 'the child keeps the internal bit selection');
    assert(inner.nets.some(net => net.aliases.some(alias => alias.label === 'c')
      && net.aliases.some(alias => alias.label === 'addr[0]')));
  }
});

await test('$buf forwards each bit of a Yosys RTL buffer', () => {
  const evaluate = makeCell({ id: 'buf', name: 'buf', type: '$buf', parameters: { WIDTH: '100' }, pins: [
    { name: 'A', direction: 'input', bits: [0, 1, 2, 3] },
    { name: 'Y', direction: 'output', bits: [4, 5, 6, 7] },
  ] });
  const input: Vector = ['1', 'x', '0', 'z'];
  assert.deepEqual(evaluate(() => input, {}).Y, input);
});

await test('wide tri-state and parallel mux selects preserve four-state outputs', () => {
  const cell = (type: string) => makeCell({ id: type, name: type, type, pins: [
    { name: 'Y', direction: 'output', bits: [0, 1, 2, 3] },
  ] });
  const data: Vector = ['0', '1', 'x', 'z'];
  const tri = cell('$tribuf');
  for (const enable of ['0', '1', 'x', 'z'] as const) {
    let reads = 0;
    const output = tri(name => {
      if (name === 'A') return data;
      assert.equal(name, 'EN');
      reads++;
      return [enable];
    }, {}).Y;
    assert.equal(reads, 1);
    assert.equal(output.join(''), enable === '0' ? 'zzzz' : enable === '1' ? '01xz' : 'xxxz');
  }
  const pmux = cell('$pmux');
  const select = (s: Vector) => pmux(name => name === 'S' ? s : name === 'A' ? data : [...data, ...data.toReversed()], {}).Y;
  assert.deepEqual(select(['0', '0']), data);
  assert.deepEqual(select(['0', '1']), data.toReversed());
  for (const bit of ['1', 'x', 'z'] as const) assert.equal(select(['1', bit]).join(''), 'xxxx');
});

await test('$bmux selects in Yosys bit order and merges X/Z alternatives bit by bit', () => {
  const evaluate = makeCell({ id: 'bmux', name: 'bmux', type: '$bmux', pins: [
    { name: 'A', direction: 'input', bits: [0, 1, 2, 3, 4, 5, 6, 7] },
    { name: 'S', direction: 'input', bits: [8, 9] },
    { name: 'Y', direction: 'output', bits: [10, 11] },
  ] });
  const a: Vector = ['0', '1', '1', '1', 'z', '0', 'z', '0'];
  const result = (s: Vector) => evaluate(name => name === 'A' ? a : s, {}).Y;
  assert.deepEqual(result(['1', '0']), ['1', '1']);
  assert.deepEqual(result(['x', '0']), ['x', '1']);
  assert.deepEqual(result(['z', '1']), ['z', '0']);
  assert.deepEqual(result(['0', 'x']), ['x', 'x']);
});

await test('$demux routes data to one slice and merges only possible X/Z selections', () => {
  const evaluate = makeCell({ id: 'demux', name: 'demux', type: '$demux', pins: [
    { name: 'A', direction: 'input', bits: [0, 1, 2] },
    { name: 'S', direction: 'input', bits: [3, 4] },
    { name: 'Y', direction: 'output', bits: [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16] },
  ] });
  const data: Vector = ['1', '0', 'z'];
  const result = (select: Vector) => evaluate(name => name === 'A' ? data : select, {}).Y.join('');
  assert.equal(result(['1', '0']), '00010z000000');
  assert.equal(result(['x', '1']), '000000x0xx0x');
  assert.equal(result(['0', 'z']), 'x0x000x0x000');
});

await test('orthogonal wiring distinguishes crossings and fanout and never shares a segment', () => {
  const terminal = (x: number, y: number, side: Terminal['side']): Terminal => ({ point: { x, y }, side });
  const terminals = [
    [terminal(2, 13, 'right'), terminal(31, 13, 'left')],
    [terminal(15, 3, 'right'), terminal(15, 23, 'right')],
    [terminal(6, 8, 'right'), terminal(23, 8, 'left'), terminal(22, 20, 'left')],
  ];
  const routes = routeNets(35, 28, [], terminals);
  // The same short paths also fit a sparse grid without approaching its boundary.
  assert.deepEqual(routeNets(35, 30000, [], terminals), routes);
  const check = (routes: Route[], expectCrossings = true) => {
    const edges = new Set<string>();
    const owners = new Map<string, Map<number, number>>();
    routes.forEach((route, owner) => {
      for (const [a, b] of route.segments) {
        assert(a.x === b.x || a.y === b.y);
        const dx = Math.sign(b.x - a.x); const dy = Math.sign(b.y - a.y);
        const axis = dx ? 1 : 2;
        const direction = dx ? 1 : 2;
        const nextDirection = direction << 2;
        for (let x = a.x, y = a.y; x !== b.x || y !== b.y; x += dx, y += dy) {
          const edge = `${x},${y}:${axis}`;
          assert(!edges.has(edge), 'shared wire segment at ' + edge);
          edges.add(edge);
          for (const [at, mask] of [[`${x},${y}`, direction], [`${x + dx},${y + dy}`, nextDirection]] as const) {
            if (!owners.has(at)) owners.set(at, new Map());
            const map = owners.get(at)!;
            map.set(owner, (map.get(owner) ?? 0) | mask);
          }
        }
      }
    });
    let crossings = 0;
    for (const masks of owners.values()) if (masks.size > 1) {
      crossings++;
      assert.deepEqual([...masks.values()].sort((a, b) => a - b), [5, 10]);
    }
    if (expectCrossings) assert(crossings > 0);
  };
  check(routes);
  assert.equal(routes[0].joints.length, 0);
  assert.equal(routes[1].joints.length, 0);
  assert.equal(routes[2].joints.length, 1);
  // Force the fallback's long bridge and crossing cases as well.
  const boxed = Array.from({ length: 6 }, (_, i) => ({ x: 0, y: i * 6, width: 5, height: 5 }));
  const channel = routeChannels(boxed, [
    [{ part: 0, at: terminal(5, 2, 'right') }, { part: 3, at: terminal(0, 2, 'left') }],
    [{ part: 1, at: terminal(5, 2, 'right') }, { part: 4, at: terminal(0, 2, 'left') }],
    [{ part: 2, at: terminal(5, 2, 'right') }, { part: 4, at: terminal(5, 2, 'right') }, { part: 5, at: terminal(0, 2, 'left') }],
  ]);
  check(channel.routes);
  check(optimizeLayout(channel).routes, false);
  assert.equal(channel.routes[2].joints.length, 1);
});

await test('straight runs respect reserved pins and never wrap between grid rows', () => {
  const terminal = (x: number, y: number, side: Terminal['side']): Terminal => ({ point: { x, y }, side });
  const facing = [terminal(2, 8, 'right'), terminal(30, 8, 'left')];
  const [straight] = routeNets(40, 20, [], [facing]);
  assert.deepEqual(routePaths(straight), [facing.map(pin => pin.point)]);
  const [detour] = routeNets(40, 20, [], [facing, [terminal(16, 7, 'bottom')]]);
  assert(routeBranch(detour, facing[0].point, facing[1].point).length > 2);
  for (const [a, b] of detour.segments) assert(a.x > 16 || b.x < 16 || a.y > 8 || b.y < 8);
  // The linear address difference equals the Manhattan distance, but
  // these pins face the same way and sit on different rows.
  const offset = [terminal(9, 11, 'right'), terminal(29, 10, 'right')];
  const [route] = routeNets(40, 20, [], [offset]);
  assert(routeBranch(route, offset[0].point, offset[1].point).length > 2);
  for (const [a, b] of route.segments) assert(a.x === b.x || a.y === b.y);
});

await test('large detours reuse search costs without leaking them into subsequent nets', () => {
  const obstacle = { x: 77, y: 5, width: 6, height: 100 };
  const nets: Terminal[][] = [55, 54, 56].map(y => [
    { point: { x: 5, y }, side: 'right' }, { point: { x: 155, y }, side: 'left' },
  ]);
  // Adding unused columns forces sparse costs while leaving the detours alone.
  const routes = routeNets(160, 110, [obstacle], nets);
  assert.deepEqual(routes, routeNets(1600, 110, [obstacle], nets));
  routes.forEach((route, i) => {
    const path = routeBranch(route, nets[i][0].point, nets[i][1].point);
    assert(path.some(p => p.y < obstacle.y || p.y > obstacle.y + obstacle.height));
  });
});

await test('route cleanup keeps the first shortest legal dogleg across obstacle tiles', () => {
  const path = [[4,4],[50,4],[50,17],[24,17],[24,14],[40,14]].map(([x, y]) => ({ x, y }));
  const { routes } = optimizeLayout({
    boxes: [{ x: 3, y: 7, width: 3, height: 3 }, { x: 38, y: 7, width: 4, height: 4 }],
    routes: [
      { segments: path.slice(1).map((p, i) => [path[i], p]), joints: [] },
      { segments: [[{ x: 24, y: 22 }, { x: 28, y: 22 }]], joints: [] },
    ], width: 60, height: 24,
  });
  // The second wire marks the original x=24 track after compaction.
  const track = routes[1].segments[0][0].x;
  const [result] = routePaths(routes[0]);
  assert.equal(result.length, 4);
  assert.equal(result[1].x, track);
  assert.equal(result[2].x, track);
});

await test('route cleanup straightens clear corridors, keeps pins fixed on their components and respects obstacles', () => {
  const points = [[4,4], [10,4], [10,10], [34,10], [34,4], [40,4]].map(([x,y]) => ({x,y}));
  const route: Route = { segments: points.slice(1).map((p,i) => [points[i],p]), joints: [] };
  const boxes = [{x:0, y:2, width:4, height:4}, {x:40, y:2, width:4, height:4}];
  const run = (blocked: boolean) => optimizeLayout({
    boxes: blocked ? [...boxes, {x:18,y:1,width:9,height:6}] : boxes, routes:[route], width:64, height:40,
  });
  for (const blocked of [false, true]) {
    const result = run(blocked);
    const [left, right, obstacle] = result.boxes;
    const start = {x:left.x + left.width, y:left.y + 2}, end = {x:right.x,y:right.y + 2};
    const path = routeBranch(result.routes[0], start, end);
    assert.deepEqual(path[0], start);
    assert.deepEqual(path.at(-1), end);
    assert.equal(routePaths(result.routes[0])[0].length, blocked ? 6 : 2);
    assert(result.width < 64 && result.height < 40);
    if (obstacle) for (const [a,b] of result.routes[0].segments) {
      assert(b.x < obstacle.x || a.x > obstacle.x + obstacle.width || b.y < obstacle.y || a.y > obstacle.y + obstacle.height);
    }
  }
});

await test('a three-elbow branch becomes a single joined elbow at the same electrical junction', () => {
  const points = [[4,4],[10,4],[10,8],[28,8],[28,14]].map(([x,y])=>({x,y}));
  const joint = points.at(-1)!;
  const segments: Route['segments'] = points.slice(1).map((p,i)=>[points[i],p]);
  segments.push([joint,{x:36,y:14}],[joint,{x:28,y:20}]);
  const {boxes,routes} = optimizeLayout({boxes:[{x:0,y:2,width:4,height:4}],routes:[{segments,joints:[joint]}],width:40,height:32});
  const start = {x:boxes[0].x+4,y:boxes[0].y+2};
  const branch = routeBranch(routes[0],start,routes[0].joints[0]);
  assert.equal(branch.length,3);
  assert.equal(branch[1].y,start.y);
  assert.equal(branch[1].x,routes[0].joints[0].x);
  assert.deepEqual(routePaths(routes[0]).map(p=>p.length).sort(),[2,2,3]);
});

await test('a junction slides along a trunk but stays clear of another net crossing it', () => {
  const joint = { x: 12, y: 12 };
  const route: Route = { joints: [joint], segments: [
    [{ x: 4, y: 12 }, { x: 30, y: 12 }],
    [joint, { x: 12, y: 22 }],
    [{ x: 12, y: 22 }, { x: 20, y: 22 }],
  ] };
  const foreign: Route = { joints: [], segments: [[{ x: 20, y: 7 }, { x: 20, y: 17 }]] };
  const run = (routes: Route[]) => optimizeLayout({ boxes: [], routes, width: 36, height: 30 }).routes;
  const [straight] = run([route]);
  assert.deepEqual(routePaths(straight).map(path => path.length), [2, 2, 2]);
  assert.equal(straight.joints.length, 1);
  const [blocked, crossing] = run([route, foreign]);
  assert(routePaths(blocked).some(path => path.length > 2));
  assert.notEqual(blocked.joints[0].x, crossing.segments[0][0].x);
  assert.equal(crossing.joints.length, 0);
});

await test('sliding a junction keeps the branch to the opposite elbow orthogonal', () => {
  const joint = { x: 12, y: 12 };
  const route: Route = { joints: [joint], segments: [
    [{ x: 4, y: 4 }, { x: 12, y: 4 }], [{ x: 12, y: 4 }, joint],
    [joint, { x: 20, y: 12 }],
    [joint, { x: 12, y: 20 }], [{ x: 12, y: 20 }, { x: 14, y: 20 }], [{ x: 14, y: 20 }, { x: 14, y: 24 }],
  ] };
  const boxes = [
    { x: 0, y: 1, width: 4, height: 6 }, { x: 20, y: 9, width: 4, height: 6 },
    { x: 10, y: 24, width: 8, height: 6 },
  ];
  const result = optimizeLayout({ boxes, routes: [route], width: 32, height: 32 });
  const [net] = result.routes;
  const [left, right, bottom] = result.boxes;
  assert.deepEqual(net.joints, [{ x: bottom.x + 4, y: right.y + 3 }]);
  for (const [a, b] of net.segments) {
    assert.notEqual(a.x === b.x, a.y === b.y, 'each branch segment must change exactly one coordinate');
  }
  assert.deepEqual(routeBranch(net, { x: left.x + 4, y: left.y + 3 }, net.joints[0]), [
    { x: left.x + 4, y: left.y + 3 }, { x: bottom.x + 4, y: left.y + 3 }, net.joints[0],
  ]);
});

await test('placing a junction on an existing elbow removes the separate bend', () => {
  const joint = { x: 12, y: 12 }, elbow = { x: 22, y: 12 };
  const route: Route = { joints: [joint], segments: [
    [{ x: 4, y: 12 }, elbow], [elbow, { x: 22, y: 26 }],
    [joint, { x: 12, y: 4 }], [{ x: 12, y: 4 }, { x: 22, y: 4 }],
  ] };
  const layout = optimizeLayout({ boxes: [], routes: [route], width: 30, height: 34 });
  const [result] = layout.routes;
  assert.deepEqual(routePaths(result).map(path => path.length), [2, 2, 2]);
  assert.equal(result.joints.length, 1);
  assert.equal(result.segments.filter(([a, b]) => a.x === b.x && a.x === result.joints[0].x).length, 2);
  assert.deepEqual(optimizeLayout(layout), layout);
});

await test('local rerouting moves an obstructing component and keeps every pin connected', () => {
  const boxes = [{ x: 4, y: 10, width: 4, height: 4 }, { x: 36, y: 10, width: 4, height: 4 },
    { x: 18, y: 10, width: 5, height: 4 }, { x: 28, y: 19, width: 4, height: 4 }];
  const groups = [
    [{ part: 0, at: { side: 'right', point: { x: 4, y: 2 } } }, { part: 1, at: { side: 'left', point: { x: 0, y: 2 } } }],
    [{ part: 2, at: { side: 'right', point: { x: 5, y: 3 } } }, { part: 3, at: { side: 'left', point: { x: 0, y: 2 } } }],
  ] satisfies Parameters<typeof refineLayout>[1];
  const points = [[8,12], [10,12], [10,8], [34,8], [34,12], [36,12]].map(([x, y]) => ({ x, y }));
  const routes: Route[] = [
    { joints: [], segments: points.slice(1).map((p, i) => [points[i], p]) },
    { joints: [], segments: [[{ x: 23, y: 13 }, { x: 25, y: 13 }], [{ x: 25, y: 13 }, { x: 25, y: 21 }],
      [{ x: 25, y: 21 }, { x: 28, y: 21 }]] },
  ];
  const result = refineLayout({ boxes, routes, width: 48, height: 30 }, groups, ['input', 'output', 'cell', 'output'], 1000);
  assert.notEqual(result.boxes[2].y, boxes[2].y);
  assert.deepEqual(result.boxes.slice(0, 2), boxes.slice(0, 2));
  assert.equal(routePaths(result.routes[0])[0].length, 2);
  groups.forEach((group, i) => {
    const [start, end] = group.map(({ part, at }) => ({
      x: result.boxes[part].x + at.point.x, y: result.boxes[part].y + at.point.y,
    }));
    assert.deepEqual(routeBranch(result.routes[i], start, end).at(-1), end);
  });
});

await test('crossing nets can swap adjacent components while leaving unrelated wires in place', () => {
  const boxes = [{ x: 4, y: 9, width: 4, height: 4 }, { x: 4, y: 39, width: 4, height: 4 },
    { x: 30, y: 2, width: 4, height: 18 }, { x: 30, y: 32, width: 4, height: 18 },
    { x: 4, y: 53, width: 4, height: 4 }, { x: 30, y: 53, width: 4, height: 4 }];
  const groups = [[0, 3], [1, 2], [4, 5]].map(([from, to]) => [
    { part: from, at: { side: 'right' as const, point: { x: 4, y: 2 } } },
    { part: to, at: { side: 'left' as const, point: { x: 0, y: to === 5 ? 2 : 9 } } },
  ]);
  const routes: Route[] = [
    [[8,11], [14,11], [14,26], [26,26], [26,41], [30,41]],
    [[8,41], [20,41], [20,11], [30,11]],
    [[8,55], [30,55]],
  ].map(points => {
    const path = points.map(([x, y]) => ({ x, y }));
    return { segments: path.slice(1).map((point, i) => [path[i], point]), joints: [] };
  });
  const result = refineLayout({ boxes, routes, width: 42, height: 64 }, groups,
    ['input', 'input', 'cell', 'cell', 'input', 'output'], 1000);
  assert.equal(result.boxes[2].y, boxes[3].y);
  assert.equal(result.boxes[3].y, boxes[2].y);
  assert.equal(routePaths(result.routes[0])[0].length, 2);
  assert.equal(routePaths(result.routes[1])[0].length, 2);
  assert.equal(result.routes[2], routes[2]);
});

await test('high-fanout label spacing respects every junction along a trunk', () => {
  const joints = Array.from({ length: 40 }, (_, i) => ({ x: 8, y: 6 + 2 * i }));
  const route: Route = {
    joints, segments: [[{ x: 8, y: 86 }, { x: 8, y: 4 }],
      ...joints.map((p): Route['segments'][number] => [p, { x: 10, y: p.y }])],
  };
  const layout = { boxes: [], width: 18, height: 90, routes: [route] };
  const expanded = spaceWireLabels(layout, [6], true);
  assert.notDeepEqual(expanded, layout);
  assert.deepEqual(expanded, spaceWireLabels(layout, [6]));
  assert.equal(spaceWireLabels(layout, [2], true), layout);
});

await test('short labeled wires share clearance without moving pins off their components', () => {
  const boxes = [{x:4,y:4,width:5,height:8}, {x:13,y:4,width:6,height:8}];
  const joint = {x:11,y:10};
  const routes: Route[] = [
    {segments:[[{x:9,y:6},{x:13,y:6}]],joints:[]},
    {segments:[[{x:9,y:8},{x:13,y:8}]],joints:[]},
    {segments:[[{x:9,y:10},{x:13,y:10}], [joint,{x:11,y:15}]],joints:[joint]},
  ];
  const layout = {boxes,routes,width:24,height:19};
  assert.equal(spaceWireLabels(layout,[0,4,0]),layout);
  const expanded = spaceWireLabels(layout,[12,9,0]);
  assert.equal(expanded.width,layout.width+8);
  assert.equal(expanded.boxes[1].x,21);
  assert.equal(expanded.boxes[1].width,6);
  assert.equal(expanded.routes[0].segments[0][1].x,21);
  assert.deepEqual(expanded.routes[2].joints[0],expanded.routes[2].segments[1][0]);
  assert.equal(spaceWireLabels(expanded,[12,9,0]),expanded);
  const vertical = spaceWireLabels({boxes:[],width:10,height:12,routes:[
    {segments:[[{x:5,y:8},{x:5,y:4}]],joints:[]},
  ]},[10]);
  assert.equal(vertical.height,18);
  assert.equal(vertical.routes[0].segments[0][0].y,14);
});

await test('compacted tracks are rechecked until a chain of blocked shortcuts is straight', () => {
  // Each detour occupies the middle of the previous wire's direct path.
  const routes = Array.from({ length: 6 }, (_, i): Route => {
    const y = 14 + 10 * i;
    const points = [[4,y],[7+i,y],[7+i,y-10],[36-i,y-10],[36-i,y],[40,y]].map(([x,y]) => ({x,y}));
    return { joints: [], segments: points.slice(1).map((p,j) => [points[j],p]) };
  });
  const boxes = [0,40].map(x => ({x, y:0, width:4, height:70}));
  boxes.push(...routes.map((_, i) => ({x:15, y:5 + i * 10, width:14, height:8})));
  const result = optimizeLayout({boxes, routes, width:50, height:80});
  assert.deepEqual(result.routes.map(r => routePaths(r)[0].length), [2,2,2,2,2,2]);
  assert.deepEqual(optimizeLayout(result), result);
});

await test('relative defaults increase with logic depth', () => {
  assert(defaultDelay('$_NAND_') < defaultDelay('$_AND_'));
  assert(defaultDelay('$_AND_') < defaultDelay('$_XOR_'));
  assert(defaultDelay('$_MUX_') < defaultDelay('$bmux'));
  assert(defaultDelay('$add') < defaultDelay('$mul'));
  assert(defaultDelay('$mul') < defaultDelay('$div'));
});

await test('all 41 additional cell types have a schematic symbol and relative delay', () => {
  const types = new Set<string>();
  function check(type: string, kind: string, delay: number) {
    types.add(type);
    assert.equal(symbolKind({ id: type, name: type, type, pins: [] }), kind, type);
    if (kind !== 'register') assert(symbolShape(kind, 120, 96).body, type);
    assert.equal(defaultDelay(type), delay, type);
  }
  for (const name of ['barrier', 'future_ff']) check('$' + name, name, 1);
  for (const name of ['fa', 'bweqx', 'lut']) check('$' + name, name, 3);
  for (const name of ['alu', 'lcu', 'sop', 'fsm']) check('$' + name, name, 4);
  for (const suffix of ['', '_v2']) {
    check('$macc' + suffix, 'macc', 8);
    check('$mem' + suffix, 'memory', 5);
    check('$memrd' + suffix, 'memory', 5);
    check('$memwr' + suffix, 'memory', 2);
    check('$meminit' + suffix, 'memory', 0);
  }
  check('$bwmux', 'mux', 5);
  for (const n of [4, 8, 16]) check('$_MUX' + n + '_', 'mux', 2 + Math.log2(n));
  for (const type of ['$ff', '$_FF_']) check(type, 'register', 2);
  for (const a of 'PN') for (const b of 'PN') {
    check('$_SR_' + a + b + '_', 'register', 2);
    check('$_ALDFF_' + a + b + '_', 'register', 3);
    for (const e of 'PN') check('$_ALDFFE_' + a + b + e + '_', 'register', 3);
  }
  assert.equal(types.size, 41);
});

function cellModel(type: string, width: number, parameters: Record<string, string> = {}) {
  const evaluate = makeCell({ id: type, name: type, type, parameters, pins: ['Y', 'Q'].map(name =>
    ({ name, direction: 'output', bits: Array(width).fill(0) })) });
  const memory = {};
  return (pins: Record<string, string>) => {
    const result = evaluate(name => [...(pins[name] ?? '')].reverse() as Vector, memory);
    return Object.fromEntries(Object.entries(result).map(([pin, data]) => [pin, data.toReversed().join('')]));
  };
}

await test('word-level logic, carries, accumulator formats and four-state indexing', () => {
  for (const type of ['$barrier', '$future_ff']) assert.equal(cellModel(type, 3)({ A: 'z1x' }).Y, 'z1x');
  assert.equal(cellModel('$bweqx', 4)({ A: 'xz10', B: 'xx00' }).Y, '1001');
  assert.equal(cellModel('$bwmux', 4)({ A: '1101', B: '0100', S: 'xz10' }).Y, 'x101');
  assert.equal(cellModel('$lut', 1, { LUT: '1100' })({ A: '1z' }).Y, '1');
  assert.equal(cellModel('$lut', 1, { LUT: '0110' })({ A: 'x1' }).Y, 'x');
  const sop = cellModel('$sop', 1, { TABLE: '10010110', DEPTH: '10' });
  for (const a of ['00','01','10','11']) assert.equal(sop({ A: a }).Y, a[0] === a[1] ? '0' : '1');
  assert.deepEqual(cellModel('$fa', 3)({ A: '101', B: '1x0', C: '111' }), { X: '1x1', Y: '1x0' });
  assert.equal(cellModel('$lcu', 4)({ P: '1011', G: '0100', CI: '0' }).CO, '1100');
  const alu = cellModel('$alu', 4);
  assert.deepEqual(alu({ A: '0101', B: '11', CI: '1', BI: '1' }), { X: '1001', Y: '0010', CO: '1101' });
  assert.deepEqual(alu({ A: '0101', B: 'x1', CI: '0', BI: '0' }), { X: '01x0', Y: 'xxxx', CO: 'xxxx' });
  // CONFIG packs a signed 3 x 3 product, plus two unsigned one-bit addends.
  const old = cellModel('$macc', 8, { CONFIG: '1111010010', CONFIG_WIDTH: '1010' });
  assert.equal(old({ A: '011110', B: '11' }).Y, '11111100');
  const mac = cellModel('$macc_v2', 8, { NPRODUCTS: '1', NADDENDS: '1',
    A_WIDTHS: '0000000000000011', B_WIDTHS: '0000000000000011', C_WIDTHS: '0000000000000100',
    A_SIGNED: '1', B_SIGNED: '1', C_SIGNED: '0', PRODUCT_NEGATED: '0', ADDEND_NEGATED: '1' });
  assert.equal(mac({ A: '110', B: '011', C: '0001' }).Y, '11111001');
  assert.equal(mac({ A: '11z', B: '011', C: '0001' }).Y, 'xxxxxxxx');
});

await test('Yosys alumacc and maccmap preserve signed products, subtraction and carry propagation', async () => {
  const rtl = source(`module top(input signed [3:0] a,b,c, output signed [9:0] y);
    assign y = a*b - b*c + a;
  endmodule`);
  for (const mapped of [false, true]) {
    const result = await hdlJob([rtl], { ...options, optimize: false, observe: false,
      extraCommands: mapped ? ['alumacc', 'maccmap'] : ['alumacc'] }, false);
    assert(result.ok && result.netlist, result.log);
    const design = compile(result.netlist, 'top');
    assert(design.cells.some(part => mapped ? part.type === '$fa' : part.type.startsWith('$macc')));
    const sim = new Simulation(design, { end: 64, period: 10 });
    sim.setDelays(Object.fromEntries(design.cells.map(c => [c.type, 0])));
    const [a, b, c, y] = ['a', 'b', 'c', 'y'].map(name => design.signals.find(s => s.name === name)!);
    let time = 0;
    for (const x of [-8, -1, 0, 7]) for (const z of [-8, -3, 1, 7]) for (const w of [-7, -1, 0, 6]) {
      sim.edit(a.id, time, parseValue(String(x), 4, 'int'), 'end');
      sim.edit(b.id, time, parseValue(String(z), 4, 'int'), 'end');
      sim.edit(c.id, time, parseValue(String(w), 4, 'int'), 'end');
      sim.advance(time);
      assert.equal(formatValue(sim.value(y.bits!, time), 'int'), String(x * z - z * w + x));
      time++;
    }
  }
});

await test('all wide gate muxes, SR polarities and asynchronous load gate variants', () => {
  for (const count of [4, 8, 16]) {
    const mux = cellModel('$_MUX' + count + '_', 1);
    for (let i = 0; i < count; i++) {
      const pins: Record<string, string> = {};
      for (let j = 0; j < count; j++) pins['ABCDEFGHIJKLMNOP'[j]] = i === j ? '1' : '0';
      for (let bit = 0; bit < Math.log2(count); bit++) pins['STUV'[bit]] = String(i >> bit & 1);
      assert.equal(mux(pins).Y, '1');
      assert.equal(mux({ ...pins, S: 'z' }).Y, 'x');
    }
  }
  const level = (p: string, on: boolean) => (p === 'P') === on ? '1' : '0';
  for (const a of 'PN') for (const b of 'PN') {
    const sr = cellModel('$_SR_' + a + b + '_', 1);
    assert.equal(sr({ S: level(a, true), R: level(b, false) }).Q, '1');
    assert.equal(sr({ S: level(a, false), R: level(b, false) }).Q, '1');
    assert.equal(sr({ S: level(a, true), R: level(b, true) }).Q, '0');
    for (const en of ['', 'P', 'N']) {
      const ff = cellModel((en ? '$_ALDFFE_' : '$_ALDFF_') + a + b + en + '_', 1);
      const pins = { C: level(a, false), L: level(b, true), E: level(en, false), AD: '1', D: '0' };
      assert.equal(ff(pins).Q, '1');
      pins.AD = '0';
      assert.equal(ff(pins).Q, '1');
      pins.L = level(b, false);
      ff(pins);
      assert.equal(ff({ ...pins, C: level(a, true) }).Q, en ? '1' : '0');
      ff(pins);
      assert.equal(ff({ ...pins, C: level(a, true), E: level(en, true) }).Q, '0');
    }
  }
});

await test('implicit global FF stages sample simultaneously and rewind with delayed outputs', () => {
  const design = compile({ modules: { top: {
    ports: { d: { direction: 'input', bits: [2] }, y: { direction: 'output', bits: [4] } }, netnames: {},
    cells: Object.fromEntries(['$ff', '$_FF_'].map((type, i) => [type, { type, parameters: {},
      port_directions: { D: 'input', Q: 'output' }, connections: { D: [2 + i], Q: [3 + i] } }])),
  } } }, 'top');
  const sim = new Simulation(design, { end: 70, period: 10 });
  sim.setDelays({ $ff: 0, '$_FF_': 0 });
  const [d, y] = design.signals;
  sim.edit(d.id, 32, ['1'], 'step');
  sim.advance(70);
  assert.deepEqual([1, 2, 33, 34, 35].map(t => sim.value(y.bits!, t)[0]), ['x','0','0','1','0']);
  sim.edit(d.id, 32, ['0'], 'end');
  sim.advance(70);
  assert.equal(sim.value(y.bits!, 34)[0], '0');
  sim.setDelays({});
  sim.edit(d.id, 32, ['1'], 'step');
  sim.advance(70);
  assert.equal(sim.value(y.bits!, 38)[0], '1');
});

await test('unmapped FSM table handles one-hot wildcards, async reset and input-dependent transitions', async () => {
  const rtl = source(`module top(input clk,rst,go,output flag);
    (* fsm_encoding = "auto" *) reg [2:0] state;
    always @(posedge clk or posedge rst)
      if(rst) state<=0; else case(state)
        0: if(go) state<=1;
        1: state<=2;
        2: if(go) state<=0;
        default: state<=0;
      endcase
    assign flag=state==2;
  endmodule`);
  const result = await hdlJob([rtl], { ...options, observe: false, optimize: false,
    extraCommands: ['opt -nodffe -nosdff', 'fsm -nomap'] }, false);
  assert(result.ok && result.netlist, result.log);
  const design = compile(result.netlist, 'top');
  assert(design.cells.some(c => c.type === '$fsm'));
  const sim = new Simulation(design, { end: 50, period: 10 });
  sim.setDelays(Object.fromEntries(design.cells.map(c => [c.type, 0])));
  const signal = (name: string) => design.signals.find(s => s.name === name)!;
  sim.edit(signal('rst').id, 0, ['1'], 'step');
  sim.edit(signal('go').id, 4, ['1'], 'end');
  sim.edit(signal('rst').id, 19, ['1'], 'step');
  sim.advance(50);
  assert.deepEqual([0,5,15,19,25,35,45].map(t => sim.value(signal('flag').bits!, t)[0]), ['0','0','1','0','0','1','0']);
});

await test('stable asynchronous writers retain priority until disabled, including delayed split writes', () => {
  const shared = { MEMID: '\\ram', WIDTH: '1', ABITS: '1', CLK_ENABLE: '0' };
  const design = compile({ modules: { top: {
    ports: { d: { direction: 'input', bits: [2] }, en: { direction: 'input', bits: [3] },
      y: { direction: 'output', bits: [4] } }, netnames: {},
    memories: { ram: { width: 1, start_offset: 0, size: 2, hide_name: 0 } },
    cells: {
      low: { type: '$memwr_v2', parameters: { ...shared, PORTID: '0' }, port_directions: {},
        connections: { ADDR: ['0'], DATA: [2], EN: ['1'] } },
      high: { type: '$memwr_v2', parameters: { ...shared, PORTID: '1', PRIORITY_MASK: '01' }, port_directions: {},
        connections: { ADDR: ['0'], DATA: ['0'], EN: [3] } },
      rd: { type: '$memrd_v2', parameters: shared, port_directions: { DATA: 'output' },
        connections: { ADDR: ['0'], DATA: [4], EN: ['1'] } },
    },
  } } }, 'top');
  const sim = new Simulation(design, { end: 30, period: 10 });
  const [d, en, y] = design.signals;
  sim.edit(en.id, 0, ['1'], 'end');
  sim.edit(d.id, 8, ['1'], 'end');
  sim.edit(en.id, 18, ['0'], 'end');
  sim.advance(30);
  assert.deepEqual([6,7,15,24,25].map(t => sim.value(y.bits!, t)[0]), ['x','0','0','0','1']);
});

await test('synchronous RAM priority, bypass, collision X and enable/reset precedence on falling edges', () => {
  const y = [5, 6, 7, 8, 9, 10];
  const design = compile({ modules: { top: {
    ports: { clk: { direction: 'input', bits: [2] }, arst: { direction: 'input', bits: [3] },
      srst: { direction: 'input', bits: [4] }, y: { direction: 'output', bits: y },
      en: { direction: 'input', bits: [11] } }, netnames: {},
    cells: { ram: { type: '$mem_v2', parameters: {
      SIZE: '1', ABITS: '1', WIDTH: '10', INIT: '00', RD_PORTS: '11', WR_PORTS: '10',
      RD_CLK_ENABLE: '111', RD_CLK_POLARITY: '000', WR_CLK_ENABLE: '11', WR_CLK_POLARITY: '00',
      WR_PRIORITY_MASK: '0100', RD_TRANSPARENCY_MASK: '001100', RD_COLLISION_X_MASK: '110000',
      RD_INIT_VALUE: '010101', RD_ARST_VALUE: '111111', RD_SRST_VALUE: '000000', RD_CE_OVER_SRST: '010',
    }, port_directions: { RD_DATA: 'output' }, connections: {
      RD_DATA: y, RD_ADDR: ['0','0','0'], RD_CLK: [2,2,2], RD_EN: [11,11,11], RD_ARST: [3,3,3], RD_SRST: [4,4,4],
      WR_ADDR: ['0','0'], WR_CLK: [2,2], WR_EN: ['1','1','1','0'], WR_DATA: ['1','1','0','0'],
    } } },
  } } }, 'top');
  const sim = new Simulation(design, { end: 40, period: 10 });
  sim.setDelay('$mem_v2', 0);
  const [, arst, srst, output, en] = design.signals;
  sim.edit(en.id, 0, ['1'], 'end');
  sim.edit(en.id, 21, ['0'], 'end');
  sim.edit(srst.id, 22, ['1'], 'end');
  sim.edit(arst.id, 34, ['1'], 'step');
  sim.advance(40);
  assert.deepEqual([0,5,10,20,30,34,35].map(t => formatValue(sim.value(output.bits!, t), 'bin')),
    ['010101','010101','XX1000','XX1010','001000','111111','111111']);
});

await test('split and collected memories preserve initialization, writes and history across instances', async () => {
  const rtl = source(`module bank(input clk,we,input [1:0] a,input [7:0] d,output [7:0] y);
    reg [7:0] ram[0:3];
    initial begin ram[0]=8'h35; ram[1]=8'h81; end
    always @(posedge clk) if(we) ram[a]<=d;
    assign y=ram[a];
    endmodule
    module top(input clk,we,input [1:0] a,input [7:0] d,output [7:0] y,z);
    bank left(clk,we,a,d,y), right(clk,we,a,~d,z);
    endmodule`);
  for (const packed of [false, true]) {
    const script = ['read_slang -F inputs.f','hierarchy -check -auto-top','proc','write_json source.json',
      packed ? 'memory_collect' : 'opt_clean','write_json design.json'].join('\n');
    const result = await hdlJob([rtl], { ...options, script }, false);
    assert(result.ok && result.netlist, result.log);
    const design = compile(result.netlist, 'top', result.sourceNetlist);
    assert(design.cells.some(c => c.type === (packed ? '$mem_v2' : '$memrd_v2')));
    assert('path' in criticalPath(design, design.scopes[0], new Map()));
    const signal = (name: string) => design.signals.find(s => s.name === name)!;
    const sim = new Simulation(design, { end: 90, period: 10 });
    sim.setDelays(Object.fromEntries(design.cells.map(c => [c.type, 0])));
    const read = (name: string, time: number) => formatValue(sim.value(signal(name).bits!, time), 'hex');
    sim.edit(signal('d').id, 2, parseValue('42', 8, 'hex'), 'end');
    sim.edit(signal('we').id, 4, ['1'], 'period');
    sim.edit(signal('a').id, 31, ['1','0'], 'end');
    sim.advance(90);
    assert.equal(read('y', 1), '35');
    assert.equal(read('y', 6), '42');
    assert.equal(read('z', 6), 'BD');
    assert.equal(read('y', 40), '81');
    sim.edit(signal('we').id, 43, ['1'], 'period');
    sim.advance(90);
    assert.equal(read('y', 48), '42');
    sim.edit(signal('we').id, 43, ['0'], 'period');
    sim.advance(90);
    assert.equal(read('y', 48), '81');
    // memory_collect can leave an output buffer. Isolate the RAM read delay.
    sim.setDelays({ $buf: 0 });
    sim.advance(90);
    assert.equal(read('y', 40), '81');
    const ram = design.memories!.find(m => m.label === 'left.ram')!;
    assert(ram.native && ram.writable[1]);
    sim.replaceDeposits([{ id: ram.id, time: 42, index: 1, value: parseValue('0A', 8, 'hex') }]);
    sim.advance(90);
    assert.equal(read('y', 46), '81');
    assert.equal(read('y', 47), '0A');
    assert.equal(read('z', 47), '81');
    assert.equal(sim.memoryAt(42)!.get(ram.id)!.get(1)?.time, 42);
    sim.replaceDeposits([]);
    sim.advance(90);
    assert.equal(read('y', 47), '81');
    // The old cells use the same asynchronous read and full-word write ports.
    for (const part of design.cells) {
      if (part.type.startsWith('$meminit')) part.pins = part.pins.filter(pin => pin.name !== 'EN');
      if (part.type.startsWith('$mem')) part.type = part.type.replace('_v2', '');
    }
    const legacy = new Simulation(design, { end: 20, period: 10 });
    legacy.setDelays(Object.fromEntries(design.cells.map(c => [c.type, 0])));
    legacy.edit(signal('we').id, 0, ['1'], 'end');
    legacy.advance(20);
    assert.equal(formatValue(legacy.value(signal('y').bits!, 1), 'hex'), '35');
    assert.equal(formatValue(legacy.value(signal('z').bits!, 6), 'hex'), 'FF');
  }
});

await test('constant address lanes have zero arrival without launching critical paths', async () => {
  const fixture = source(`module align(input [7:0] addr, output [7:0] aligned);
    assign aligned = {addr[7:2], 2'b01};
    endmodule
    module top(input [7:0] a,b, output [7:0] dmem_addr);
    wire [7:0] result = a ^ b;
    align lsu(result, dmem_addr);
    endmodule`);
  for (const optimize of [true, false]) {
    const result = await hdlJob([fixture], { ...options, optimize }, false);
    assert(result.ok && result.netlist && result.top, result.log);
    const design = compile(result.netlist, result.top, result.sourceNetlist);
    const bus = design.signals.find(s => s.name === 'dmem_addr')!.bits!;
    const analysis = criticalPath(design, design.scopes[0], new Map());
    assert('path' in analysis);
    const ticks = analysis.path.ticks;
    assert(ticks > 0);
    assert.deepEqual(bus.map(b => typeof b === 'number' ? analysis.arrivals[b] : 0),
      [0, 0, ticks, ticks, ticks, ticks, ticks, ticks]);
    assert(['a', 'b'].includes(analysis.path.steps[0]));
    if (optimize) {
      design.constants = [];
      const disconnected = criticalPath(design, design.scopes[0], new Map());
      assert(typeof bus[0] === 'number');
      assert.equal(disconnected.arrivals[bus[0]], undefined);
    }
  }
});

await test('critical path traverses hierarchy, stops at storage and follows delay edits', async () => {
  const fixture = source(`module leaf(input q, b, output y);
    wire nq = ~q; assign y = nq & b; endmodule
    module top(input clk, a, b, output y, fast);
    reg q; always @(posedge clk) q <= fast;
    leaf u(q, b, y); assign fast = a ^ b; endmodule`);
  const result = await hdlJob([fixture], options, false);
  assert(result.ok && result.netlist && result.top, result.log);
  const design = compile(result.netlist, result.top);
  const root = design.scopes[0];
  const analyse = (delays: Map<string, number>, scope = root) => {
    const analysis = criticalPath(design, scope, delays);
    assert('path' in analysis);
    return analysis.path;
  };
  const path = analyse(new Map());
  assert.equal(path.ticks, 5, JSON.stringify({ steps: path.steps, types: design.cells.map(c => [c.name, c.type]) }));
  assert(path.parts.has(root.parts.find(p => p.child)!.id));
  const leaf = analyse(new Map(), design.scopes[1]);
  assert.equal(leaf.ticks, path.ticks);
  assert.deepEqual(leaf.steps, path.steps);
  assert.equal(leaf.links[0].from.part.name, 'q');
  assert.equal(leaf.links.at(-1)!.to.part.name, 'y');
  assert.equal(analyse(new Map([['$xor', 9]])).ticks, 9);
  assert.equal(analyse(new Map(design.cells.map(c => [c.type, 0]))).ticks, 0);
  // Inject combinational feedback into the XOR driving a capture input.
  const xor = design.cells.find(c => c.type === '$xor')!;
  const output = xor.pins.find(p => p.name === 'Y')!.bits;
  const bit = output[0];
  assert(typeof bit === 'number');
  assert.equal(criticalPath(design, root, new Map([['$xor', 1]])).arrivals[bit], 1);
  xor.pins.find(p => p.name === 'A')!.bits = output;
  const feedback = criticalPath(design, root, new Map());
  assert('message' in feedback && feedback.feedback);
  assert.equal(feedback.arrivals[bit], undefined);
  const { loop, endpoint } = feedback.feedback;
  assert.equal(loop[0], loop.at(-1));
  assert(loop.includes(xor.name + '.A') && loop.includes(xor.name + '.Y'));
  assert.equal(endpoint, 'fast');
});

await test('nested instances keep upstream arrivals and the output chosen by downstream logic', async () => {
  const fixture = source(`module leaf(input early, late, output y, other);
    assign y = early & late;
    assign other = ~late;
    endmodule
    module wrap(input a,b, output y,z);
    leaf u(a,b,y,z);
    endmodule
    module top(input a,b,c, output y,z,side);
    wire late = a ^ b;
    wire mid, unused;
    wrap target(c, late, mid, z);
    wrap sibling(c, late, side, unused);
    assign y = mid | c;
    endmodule`);
  const result = await hdlJob([fixture], options, false);
  assert(result.ok && result.netlist && result.top, result.log);
  const design = compile(result.netlist, result.top);
  const delays = new Map([['$xor', 7], ['$and', 2], ['$not', 4], ['$or', 6]]);
  const analyse = (label: string) => {
    const scope = design.scopes.find(s => s.label === label)!;
    const analysis = criticalPath(design, scope, delays);
    assert('path' in analysis);
    return analysis;
  };
  const top = analyse('top');
  assert.equal(top.path.ticks, 15);
  const leaf = analyse('top / target / u');
  assert.deepEqual(leaf.path.steps, top.path.steps);
  assert.equal(leaf.path.links[0].from.part.name, 'late');
  assert.equal(leaf.arrivals[leaf.path.links[0].bit], 7);
  assert.equal(leaf.path.links.at(-1)!.to.part.name, 'y');
  assert.equal(leaf.arrivals[leaf.path.links.at(-1)!.bit], 9);
  assert.equal(analyse('top / target').path.links[0].from.part.name, 'b');
  assert.equal(analyse('top / sibling / u').path.parts.size, 0);
  delays.set('$or', 1);
  assert.equal(analyse('top / target / u').path.links.at(-1)!.to.part.name, 'other');
});

await test('critical wire follows the selected fanout branch', () => {
  const a = { x: 1, y: 2 }, b = { x: 9, y: 2 };
  const joint = { x: 4, y: 2 }, c = { x: 4, y: 8 };
  const route: Route = { segments: [[a, b], [joint, c]], joints: [joint] };
  assert.deepEqual(routeBranch(route, a, c), [a, joint, c]);
  assert.deepEqual(routeBranch(route, a, b), [a, joint, b]);
});

await test('lint catalogue, argument validation, and preset boundaries', () => {
  assert.equal(rules.length, 250);
  assert.equal(new Set(rules.map(rule => rule.option)).size, 250);
  assert.equal(rules.filter(rule => rule.baseline !== 'ignore').length, 113);
  assert.equal(rules.filter(rule => rule.baseline === 'error').length, 41);
  assert.equal(rules.filter(rule => levelFor(defaultLint, rule) !== 'ignore').length, 169);
  rules.forEach((rule, i) => {
    assert.equal(rule.id, 'W' + String(i + 1).padStart(3, '0'));
    assert(rule.en && rule.zh);
    assert.notEqual(levelFor({ ...defaultLint, preset: 'all' }, rule), 'ignore');
  });
  assert.equal(Object.keys(diagnosticZh).length, 1008);
  assert.deepEqual(lintArgs({ ...defaultLint, preset: 'default' }), []);
  assert.deepEqual(lintArgs({ ...defaultLint, preset: 'all', mode: 'quick' }), ['--lint-only', '-Weverything']);
  assert.deepEqual(extraLintArgs('-Werror=implicit-net --error-limit 20 --compat=vcs --ignore-unknown-modules'),
    ['-Werror=implicit-net', '--error-limit', '20', '--compat=vcs', '--ignore-unknown-modules']);
  for (const arg of ['-Wall', '-Wbogus', '--error-limit', '--error-limit=2=3', '--diag-json a.json', '-F bad.f', '--ast-json=a', 'bad.sv']) {
    assert.throws(() => extraLintArgs(arg));
  }
  assert.equal(validConfig({ ...defaultLint, custom: { 'implicit-net': 'ignored' } }), false);
  assert.equal(validConfig({ ...defaultLint, mode: 'oops' }), false);
});

await test('default full strict lint, overrides, quick mode and localized diagnostics', async () => {
  const design = source(`module child(input wire [7:0] a, input wire [3:0] b, output wire z);
assign z = a[0] & b[0];
endmodule
module top(input wire signed [7:0] s, input wire [7:0] u, input wire [3:0] n,
 output wire [7:0] a,b,c,d,e, output wire [3:0] f, output wire lt, output logic [7:0] y);
assign a = (s >>> 1) + u;
assign b = u + n;
assign c = u & n;
assign d = n;
assign e = s >> 1;
assign f = u;
assign lt = s < u;
assign typo = n[0];
wire [4:0] nothing;
wire undriven;
always_comb if (undriven) y = u;
child i(.a(),.b(u),.z());
child j(.a(n));
child k(.b());
endmodule`);
  const check = (lint?: BuildOptions['lint']) => hdlJob([design], { ...options, lint }, true);
  const full = await check();
  assert(full.ok, full.log);
  for (const key of ['sign-conversion', 'unsigned-arith-shift', 'signed-logical-shift', 'arith-op-mismatch',
    'bitwise-op-mismatch', 'width-expand', 'width-trunc', 'port-width-expand', 'port-width-trunc',
    'sign-compare', 'implicit-net', 'unused-net', 'inferred-latch', 'undriven-net',
    'unconnected-input-port', 'empty-input-connection']) {
    const d = full.diagnostics.find(item => item.option === key);
    assert(d && d.id === 'test' && d.severity === 'warning', key + '\n' + full.log);
    assert.match(diagnosticMessage(d, 'zh-CN'), /[\u4e00-\u9fff]/);
    assert.equal(diagnosticMessage(d, 'en'), d.message + ' [-W' + key + ']');
  }
  const truncation = full.diagnostics.find(d => d.option === 'width-trunc')!;
  assert.equal(truncation.line, 11);
  assert.match(diagnosticMessage(truncation, 'zh-CN'), /8 位.*4 位/);
  assert.match(full.log, /implicit conversion truncates/);
  const quick = await check({ ...defaultLint, mode: 'quick' });
  assert(quick.diagnostics.some(d => d.option === 'width-trunc'));
  assert(!quick.diagnostics.some(d => d.option === 'unconnected-input-port'));
  const base = await check({ ...defaultLint, preset: 'default' });
  assert(!base.diagnostics.some(d => d.option === 'width-trunc'));
  const all = await check({ ...defaultLint, preset: 'all' });
  assert(all.diagnostics.some(d => d.option === 'empty-output-connection'));
  const custom = await check({ ...defaultLint, preset: 'custom',
    custom: { 'unconnected-input-port': 'ignore', 'width-trunc': 'error' }, extra: '-Wimplicit-net --error-limit 10' });
  assert(!custom.ok);
  assert(!custom.diagnostics.some(d => d.option === 'unconnected-input-port'));
  assert(custom.diagnostics.some(d => d.option === 'width-trunc' && d.severity === 'error'));
  assert(custom.diagnostics.some(d => d.option === 'implicit-net'));
  const invalid = await check({ ...defaultLint, extra: '--parse-only' });
  assert.equal(invalid.logMessage?.key, 'invalidLintArgument');
});

await test('default RTL checks retain slang severity and allow demoting multi-driver errors', async () => {
  const rtl = source(`module top #(parameter DEPTH=3) (input logic clk, d, input logic [1:0] sel, output logic y, q);
    always_comb begin
      y = d;
      case (sel)
        2'd1: y = 1'b0;
        2'd2: y = 1'b1;
      endcase
    end
    always_ff @(posedge clk) q <= d;
    always_ff @(negedge clk) q <= ~d;
  endmodule`);
  const result = await hdlJob([rtl], options, true);
  assert(!result.ok);
  assert(result.diagnostics.some(d => d.option === 'case-default'), result.log);
  assert(result.diagnostics.some(d => d.option === 'unused-parameter'), result.log);
  assert(result.diagnostics.some(d => d.option === 'multiple-always-assigns' && d.severity === 'error'));
  for (const level of ['warning', 'ignore'] as const) {
    const lint = { ...defaultLint, preset: 'custom' as const, custom: { 'multiple-always-assigns': level } };
    const changed = await hdlJob([rtl], { ...options, lint }, true);
    assert(changed.ok, changed.log);
    assert.equal(changed.diagnostics.some(d => d.option === 'multiple-always-assigns'), level === 'warning');
  }
});

await test('full lint follows top and parameter overrides, localized notes survive language changes', async () => {
  const param = source(`module top #(parameter W=4) (input wire [7:0] a, output wire [W-1:0] y);
assign y = a;
endmodule
module other; unknown inst(); endmodule`);
  const full = await hdlJob([param], { ...options, parameters: ['W=8'] }, true);
  assert(full.ok, full.log);
  assert(!full.diagnostics.some(d => d.option === 'width-trunc'), full.log);
  const withoutOverride = await hdlJob([param], options, true);
  assert(withoutOverride.diagnostics.some(d => d.option === 'width-trunc'), withoutOverride.log);
  const quick = await hdlJob([param], { ...options, lint: { ...defaultLint, mode: 'quick' } }, true);
  assert(quick.ok && !quick.diagnostics.some(d => d.option === 'width-trunc'), quick.log);
  const typo = await hdlJob([source('module top(input wire enable, output wire y); assign y = enabl; endmodule')], options, true);
  const error = typo.diagnostics.find(d => d.code === 'TypoIdentifier')!;
  assert(error, typo.log);
  assert.match(diagnosticMessage(error, 'zh-CN'), /未声明.*enabl.*enable/);
  assert.match(diagnosticMessage(error, 'en'), /did you mean/);
  assert(typo.diagnostics.some(d => d.severity === 'note' && diagnosticMessage(d, 'zh-CN') === '声明位置'));
  assert.equal(diagnosticMessage({ ...error, code: 'FutureCode' }, 'zh-CN'), error.message);
});

await test('fatal hierarchy and global top diagnostics keep severity and Chinese context', async () => {
  const recursive = await hdlJob([source('module top; top inst(); endmodule')], options, true);
  assert(!recursive.ok);
  const fatal = recursive.diagnostics.find(item => item.severity === 'error')!;
  assert(fatal, recursive.log);
  assert.match(diagnosticMessage(fatal, 'zh-CN'), /无限递归.*inst/);
  const global = await hdlJob([source('module leaf; endmodule')], options, true);
  assert(global.diagnostics.some(item => !item.id && item.severity === 'error' &&
    diagnosticMessage(item, 'zh-CN').includes('top')), global.log);
});

await test('real-time lint on an unsaved source with a space in its name', async () => {
  const result = await hdlJob([source('module top;\nwire =;\nendmodule')], options, true);
  assert.equal(result.ok, false, result.log);
  assert(result.diagnostics.some(diagnostic => diagnostic.id === 'test' && diagnostic.line === 2), result.log);
});

await test('full synthesis scripts replace the default flow and require both netlist outputs in order', async () => {
  const fixture = source('module top(input a, output y); assign y = a; endmodule');
  const rtl = synthesisScript(options);
  const gate = synthesisScript({ ...options, mode: 'gate' });
  assert.match(rtl, /^opt -keepdc$/m);
  assert.match(gate, /^synth -noabc -nofsm$/m);
  assert.equal(scriptProblem(rtl.replace('write_json source.json', '# write_json source.json')), 'source');
  assert.equal(scriptProblem(rtl + '\nwrite_json source.json'), 'source');
  assert.equal(scriptProblem('write_json design.json\nwrite_json source.json'), 'design');
  const invalid = { ...options, script: rtl.replace('write_json design.json', '') };
  assert.equal((await hdlJob([fixture], invalid, false)).logMessage?.key, 'scriptDesignRequired');
  assert((await hdlJob([fixture], invalid, true)).ok, 'lint must ignore synthesis scripts');
  const script = rtl.replace('opt -keepdc', 'log USER_SCRIPT\ncheck');
  const result = await hdlJob([fixture], { ...options, mode: 'gate', script }, false);
  assert(result.ok && result.sourceNetlist && result.netlist, result.log);
  assert.match(result.log, /^USER_SCRIPT$/m);
  assert.doesNotMatch(result.log, /^(?:synth|opt -keepdc)\b/m);
});

await test('synthesis templates generate simulatable netlists and balance chained gates', async () => {
  const chain = Array.from({ length: 16 }, (_, i) => `a[${i}]`).join(' & ');
  for (const template of ['rtl', 'rtlFull', 'gate', 'area', 'timing', 'arithmetic'] as const) {
    const rtl = template === 'rtl' || template === 'rtlFull';
    const config: BuildOptions = { ...options, mode: rtl ? 'rtl' : 'gate', template, abc: !rtl, observe: false };
    const disabled = synthesisScript({ ...config, abc: false, optimize: false });
    assert.doesNotMatch(disabled, rtl ? /^opt\b/m : /^abc\b/m);
    const timing = template === 'timing';
    const fixture = source(`module top(input [15:0] a, output [${timing ? 0 : 7}:0] y);
      assign y = ${timing ? chain : 'a[3:0] + a[7:4] + a[11:8] + a[15:12]'}; endmodule`);
    const result = await hdlJob([fixture], config, false);
    assert(result.ok && result.netlist && result.top, result.log);
    assert(result.log.includes(synthesisScript(config)), template);
    const design = compile(result.netlist, result.top, result.sourceNetlist);
    const sim = new Simulation(design, { end: 100, period: 10 });
    const signal = (name: string) => design.signals.find(s => s.name === name)!;
    sim.edit(signal('a').id, 0, parseValue('FFFF', 16, 'hex'), 'end');
    sim.advance(100);
    assert.equal(formatValue(sim.value(signal('y').bits!, 100), 'uint'), timing ? '1' : '60', template);
    if (timing) {
      const depths = [...result.log.matchAll(/Longest topological path in top \(length=(\d+)\)/g)].map(m => Number(m[1]));
      assert.equal(depths.length, 2, result.log);
      assert(depths[1] < depths[0] && depths[1] <= 4, `unbalanced AND chain: ${depths}`);
    }
  }
});

await test('verbose synthesis preserves the log ends and reports the real tool result', async () => {
  const fixture = source('module top(input a, output y); assign y = a; endmodule');
  const verbose = Array<string>(150).fill('help');
  const extraCommands = ['log LOG_HEAD', ...verbose, 'log LOG_MIDDLE', ...verbose, 'log LOG_TAIL'];
  const success = await hdlJob([fixture], { ...options, extraCommands }, false);
  assert.equal(success.ok, true, success.log.slice(-1000));
  assert(success.netlist?.modules.top);
  assert.equal(success.logMessage?.key, 'toolLogTruncated');
  assert.match(success.log, /^LOG_HEAD$/m);
  assert.doesNotMatch(success.log, /^LOG_MIDDLE$/m);
  assert.match(success.log, /^LOG_TAIL$/m);
  assert(success.log.length < 2_010_000);

  const failure = await hdlJob([fixture], {
    ...options, extraCommands: [...extraCommands, 'nonexistent_test_command'],
  }, false);
  assert.equal(failure.ok, false);
  assert.equal(failure.logMessage?.key, 'toolLogTruncated');
  assert.match(failure.log, /^ERROR: .*nonexistent_test_command/m);
});

const counter = source(`
module leaf (input logic a, b, output wire y);
  assign y = a & b;
endmodule
module top #(parameter W=4) (input logic clk, reset, go, drive, input logic [W-1:0] data,
  output logic [W-1:0] count, output wire [W-1:0] bus, output wire both);
  logic [W-1:0] next_count;
  leaf child(.a(go), .b(drive), .y(both));
  assign next_count = count + 1'b1;
  always_ff @(posedge clk or posedge reset) begin
    if (reset) count <= '0;
    else if (go) count <= next_count;
  end
  assign bus = drive ? data : 'z;
endmodule
`);
const get = (mode: BuildOptions['mode']) => hdlJob([counter], { ...options, mode, parameters: ['W=5'] }, false);

for (const mode of ['rtl', 'gate'] as const) await test(`${mode}: synthesize hierarchy and run counter, three-state bus, clock, delay and rewind`, async () => {
  const result = await get(mode);
  assert(result.ok && result.netlist && result.top, result.log);
  const design = compile(result.netlist, result.top, result.sourceNetlist);
  assert(design.scopes.length > 1, 'hierarchical instance missing');
  const sim = new Simulation(design, { end: 150, period: 10 });
  sim.setDelays(Object.fromEntries(design.cells.map(cell => [cell.type, 1])));
  const signal = (name: string) => {
    const signal = design.signals.find(item => item.name === name);
    assert(signal?.bits, name + ' is not observable');
    return signal;
  };
  const set = (name: string, time: number, value: string, duration: 'step' | 'period' | 'end' = 'end') => {
    const input = signal(name);
    return sim.edit(input.id, time, parseValue(value, input.width, 'bin'), duration);
  };
  const value = (name: string, time: number, radix: 'bin' | 'uint' = 'bin') => formatValue(sim.value(signal(name).bits!, time), radix);
  assert.equal(signal('count').width, 5);
  assert.equal(signal('clk').clock, true);
  assert.equal(set('clk', 0, '1'), undefined);
  assert.equal(set('count', 0, '1'), undefined);
  set('reset', 0, '1');
  set('reset', 2, '0');
  set('go', 2, '1');
  set('data', 2, '10101');
  set('drive', 30, '1');
  sim.advance(150);
  assert.equal(value('clk', 4), '0');
  assert.equal(value('clk', 5), '1');
  const triState = value('bus', 20);
  assert.equal(triState, 'ZZZZZ');
  assert.equal(value('bus', 45), '10101');
  assert.equal(value('both', 50), '1');
  assert.notEqual(value('count', 50), 'XXXXX');
  const oldPrefix = sim.wave(signal('count').bits!, 0, 70);
  assert.equal(set('go', 76, '0', 'period'), 70);
  assert.equal(sim.computed, 69);
  assert.deepEqual(sim.wave(signal('count').bits!, 0, 69), oldPrefix.filter(change => change.time <= 69));
  sim.advance(150);
  assert.equal(value('go', 69), '1');
  assert.equal(value('go', 70), '0');
  assert.equal(value('go', 79), '0');
  assert.equal(value('go', 80), '1');
  set('drive', 86, '0', 'step');
  sim.advance(150);
  assert.equal(value('drive', 85), '1');
  assert.equal(value('drive', 86), '0');
  assert.equal(value('drive', 87), '1');
  set('drive', 120, '0');
  set('drive', 110, '1');
  sim.advance(150);
  assert.equal(value('drive', 150), '1');
  assert.equal(value('bus', 149), '10101');
  sim.setClock(signal('clk').id, 20);
  sim.advance(150);
  assert.equal(value('clk', 5), '0');
  assert.equal(value('clk', 10), '1');
});

await test('cell delay and recomputation match uninterrupted simulation', async () => {
  const result = await hdlJob([source('module top(input a, b, output y); assign y = a & b; endmodule')], options, false);
  assert(result.ok && result.netlist && result.top, result.log);
  const design = compile(result.netlist, result.top);
  const signal = (name: string) => design.signals.find(signal => signal.name === name)!;
  const a = signal('a'); const b = signal('b'); const y = signal('y').bits!;
  const make = () => {
    const sim = new Simulation(design, { end: 180, period: 10 });
    sim.setDelay('$and', 4);
    sim.edit(a.id, 0, ['1'], 'end');
    return sim;
  };
  const sim = make();
  sim.advance(180);
  sim.edit(b.id, 73, ['1'], 'end');
  sim.advance(180);
  assert.equal(sim.value(y, 76)[0], '0');
  assert.equal(sim.value(y, 77)[0], '1');
  const uninterrupted = make();
  uninterrupted.edit(b.id, 73, ['1'], 'end');
  uninterrupted.advance(180);
  assert.deepEqual(sim.wave(y, 0, 180), uninterrupted.wave(y, 0, 180));
  sim.setDelays({ '$and': 0 });
  sim.advance(180);
  assert.equal(sim.value(y, 72)[0], '0');
  assert.equal(sim.value(y, 73)[0], '1');
  sim.setDelays({ '$and': 4 });
  sim.advance(180);
  assert.deepEqual(sim.wave(y, 0, 180), uninterrupted.wave(y, 0, 180));
});

await test('ABC gate mapping works with the selected toolchain', async () => {
  const result = await hdlJob([source('module top(input a, b, c, output y); assign y = ~((a & b) | c); endmodule')], {
    ...options, mode: 'gate', abc: true,
  }, false);
  assert(result.ok && result.netlist && result.top, result.log);
  const design = compile(result.netlist, result.top);
  const simulator = new Simulation(design, { end: 20, period: 10 });
  simulator.advance(20);
  const y = design.signals.find(signal => signal.name === 'y')!;
  assert.equal(simulator.value(y.bits!, 20)[0], '1');
});

if (process.env.VERILOG_IDE_COMPARE_ICARUS === '1') await test('zero-delay four-state combinational output agrees with Icarus Verilog', async () => {
  const rtl = "module top(input a, b, en, output y); assign y = en ? (a & b) : 1'bz; endmodule";
  const cases = [
    ['0', 'x', '1'], ['1', 'z', '1'], ['1', '1', '1'], ['1', '1', '0'], ['1', '1', 'x'], ['x', '0', '1'],
  ] as const;
  const workspace = await mkdtemp(join(tmpdir(), 'verilog-ide-compare-'));
  try {
    const drives = cases.map(([a, b, en]) => `a=1'b${a}; b=1'b${b}; en=1'b${en}; #1 $display("%b", y);`).join('\n');
    await writeFile(join(workspace, 'reference.sv'), `${rtl}\nmodule tb; reg a,b,en; wire y; top dut(a,b,en,y); initial begin ${drives} end endmodule\n`);
    execFileSync('iverilog', ['-g2012', '-s', 'tb', '-o', 'reference.vvp', 'reference.sv'], { cwd: workspace, windowsHide: true });
    const reference = execFileSync('vvp', ['reference.vvp'], { cwd: workspace, encoding: 'utf8', windowsHide: true }).trim().split(/\r?\n/);
    const result = await hdlJob([source(rtl)], options, false);
    assert(result.ok && result.netlist && result.top, result.log);
    const design = compile(result.netlist, result.top);
    const sim = new Simulation(design, { end: cases.length - 1, period: 2 });
    const signal = (name: string) => design.signals.find(signal => signal.name === name)!;
    for (const type of new Set(design.cells.map(cell => cell.type))) sim.setDelay(type, 0);
    for (const [time, bits] of cases.entries()) for (const [index, name] of ['a', 'b', 'en'].entries()) {
      sim.edit(signal(name).id, time, [bits[index]], 'step');
    }
    sim.advance(cases.length - 1);
    assert.deepEqual(cases.map((_, time) => sim.value(signal('y').bits!, time)[0]), reference);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

await test('idle inputs retain edit boundaries through rewind, reuse and reset', () => {
  const design = {
    root: 'top', scopes: [], cells: [], constants: [], initial: new Map(), bitCount: 2,
    signals: ['a', 'b'].map((id, bit) => ({ id, name: id, bits: [bit], width: 1,
      editable: true, signed: false, clock: false })),
  };
  const timing = { end: 120, period: 10 };
  const sim = new Simulation(design, timing);
  sim.edit('a', 35, ['1'], 'end');
  sim.advance(120);
  sim.edit('b', 48, ['1'], 'period');
  sim.edit('a', 49, ['x'], 'step');
  sim.advance(120);
  const expected = [[0, '00'], [35, '10'], [40, '11'], [49, 'x1'], [50, '10']];
  const wave = (s: Simulation) => s.wave([0, 1], 0, 120).map(c => [c.time, c.value.join('')]);
  assert.deepEqual(wave(sim), expected);
  const next = new Simulation(design, timing);
  next.reuseInputs(sim);
  next.advance(120);
  assert.deepEqual(wave(next), expected);
  next.setTiming(timing, true);
  next.advance(120);
  assert.deepEqual(wave(next), [[0, '00']]);
});

await test('indexed junctions split a reversed trunk once per marked branch', () => {
  const joints = Array.from({ length: 32 }, (_, i) => ({ x: i + 1, y: 3 }));
  const route: Route = { joints: [...joints].reverse(), segments: [[{ x: 33, y: 3 }, { x: 0, y: 3 }]] };
  for (const p of joints) route.segments.push([p, { x: p.x, y: 6 }]);
  route.segments.push([{ x: 12.5, y: 0 }, { x: 12.5, y: 5 }]);
  const paths = routePaths(route);
  assert.equal(paths.length, 66);
  assert.deepEqual(paths.filter(([a, b]) => a.y === b.y),
    Array.from({ length: 33 }, (_, x) => [{ x, y: 3 }, { x: x + 1, y: 3 }]));
  assert.deepEqual(paths.at(-1), route.segments.at(-1));
});

await test('merged bus traces agree with point reads across coincident edits and clock edges', () => {
  const design = {
    root: 'top', scopes: [], cells: [], constants: [], initial: new Map(), bitCount: 5,
    signals: ['a', 'clk', 'b', 'clk2', 'c'].map((id, bit) => ({ id, name: id, bits: [bit], width: 1,
      editable: true, signed: false, clock: id.startsWith('clk') })),
  };
  const sim = new Simulation(design, { end: 100, period: 10 });
  sim.setClock('clk2', 6);
  sim.edit('c', 15, ['1'], 'step');
  sim.edit('b', 15, ['z'], 'end');
  sim.edit('a', 15, ['x'], 'step');
  sim.advance(100);
  assert.deepEqual(sim.value([0, 1, 2, 3, 4], 15), ['x', '1', 'z', '1', '1']);
  const bits = [4, 2, 1, 'x' as const, 1, 0, 3, '0' as const];
  const samples = Array.from({ length: 77 }, (_, i) => ({ time: 13 + i, value: sim.value(bits, 13 + i) }));
  assert.deepEqual(sim.wave(bits, 13, 89), samples.filter(({ value }, i) =>
    !i || value.join('') !== samples[i - 1].value.join('')));
});

await test('bus aliases preserve declaration order and repeated local lanes after resolution', () => {
  const localBits = Array.from({ length: 10 }, (_, i) => i + 10);
  const bits = localBits.map(bit => bit % 5);
  const scope: Scope = { id: '["top"]', label: 'top', signalIds: [], parts: [
    { id: 'src', name: 'src', type: 'input', pins: [{ name: 'src', direction: 'output', bits, localBits }] },
    { id: 'dst', name: 'dst', type: 'output', pins: [{ name: 'dst', direction: 'input', bits: [0, 1], localBits: [10, 16] }] },
  ] };
  const signal = (name: string, lanes: number[]) => ({
    id: JSON.stringify(['top', name]), name, bits: lanes.map(bit => bit % 5), localBits: lanes, width: lanes.length,
    offset: 5, upto: true, editable: false, clock: false, signed: false,
  });
  const { nets } = diagramConnections(scope, [
    signal('data', localBits), signal('copy', localBits), signal('mixed', [10,11,12,13,16,15,16,17,18,19,10,10]),
  ]);
  const labels = (part: number) => nets.find(n => n.endpoints.some(e => e.part === part))!.aliases.map(a => a.label);
  assert.deepEqual(labels(0), ['data', 'copy']);
  assert.deepEqual(labels(1), ['data[8,14]', 'copy[8,14]', 'mixed[5,6,10,12,16]']);
});

await test('equidistant fanout sinks retain terminal order in dense and sparse routing', () => {
  for (const ys of [[5, 15], [15, 5]]) {
    const terminals: Terminal[] = [{ side: 'right', point: { x: 4, y: 10 } }];
    for (const y of ys) terminals.push({ side: 'left', point: { x: 24, y } });
    const [route] = routeNets(34, 25, [], [terminals]);
    assert.deepEqual(route.joints, [{ x: 23, y: ys[0] }]);
    assert.deepEqual(routeNets(34, 30000, [], [terminals]), [route]);
  }
});

await test('rewind restores pending Q, clock state and shared drivers after a deposit', () => {
  const memory: Memory = { id: 'ram', name: 'ram', label: 'ram', module: 'top', start: 0, width: 1,
    rom: false, initial: [['0']], ports: [], writable: [true], words: [[2]] };
  const make = () => {
    const sim = new Simulation({
      root: 'top', scopes: [], bitCount: 4, initial: new Map([[2, '0']]), memories: [memory],
      constants: [{ bit: 3, value: '1' }],
      signals: ['clk', 'd', 'bus'].map((id, i) => ({ id, name: id, bits: [i === 2 ? 3 : i], width: 1,
        editable: true, signed: false, clock: i === 0, direction: i === 2 ? 'inout' : 'input' })),
      cells: [{ id: 'ff', name: 'ff', type: '$dff', parameters: { CLK_POLARITY: '1' }, pins: [
        { name: 'CLK', bits: [0], direction: 'input' }, { name: 'D', bits: [1], direction: 'input' },
        { name: 'Q', bits: [2], direction: 'output' },
      ] }],
    }, { period: 60, end: 190 });
    sim.setDelay('$dff', 40);
    sim.edit('d', 0, ['1'], 'end');
    sim.edit('bus', 15, ['0'], 'end');
    sim.edit('bus', 80, ['z'], 'end');
    return sim;
  };
  const sim = make();
  // At checkpoints 31 and 63 the rising edge has queued Q=1 for time 70.
  sim.replaceDeposits([{ id: 'ram', index: 0, time: 66, value: ['0'] }]);
  while (sim.computed < 190) sim.advance(190, 7);
  assert.deepEqual(sim.value([2, 3], 70), ['0', 'x']);
  sim.replaceDeposits([]);
  sim.advance(190);
  assert.deepEqual(sim.value([2, 3], 70), ['1', 'x']);
  assert.deepEqual(sim.value([2, 3], 80), ['1', '1']);
  const fresh = make();
  fresh.advance(190);
  assert.deepEqual(sim.wave([0, 1, 2, 3], 0, 190), fresh.wave([0, 1, 2, 3], 0, 190));
});

await test('idle checkpoints replay independent clocks and step restores at their exact times', () => {
  const design = {
    root: 'top', scopes: [], bitCount: 3, initial: new Map(), cells: [], constants: [],
    signals: ['slow', 'fast', 'data'].map((id, i) => ({ id, name: id, bits: [i], width: 1,
      editable: true, signed: false, clock: i < 2 })),
  };
  const sim = new Simulation(design, { period: 400, end: 440 });
  sim.setClock('fast', 256);
  sim.advance(440);
  sim.edit('data', 99, ['1'], 'step');
  sim.advance(440);
  const samples = sim.wave([0, 1, 2], 0, 440);
  assert.deepEqual(samples.map(({ time, value }) => [time, value.join('')]), [
    [0, '000'], [99, '001'], [100, '000'], [128, '010'], [200, '110'],
    [256, '100'], [384, '110'], [400, '010'],
  ]);
});

await test('cursor samples see settled deltas and cancelled delayed events through rewind', () => {
  const sim = new Simulation({
    root: 'top', scopes: [], bitCount: 7, initial: new Map(), constants: [],
    signals: [{ id: 'd', name: 'd', bits: [0, 1], width: 2, editable: true, signed: false, clock: false }],
    cells: [
      { id: 'inv', name: 'inv', type: '$not', pins: [
        { name: 'A', bits: [0, 1], direction: 'input' }, { name: 'Y', bits: [2, 3], direction: 'output' },
      ] },
      { id: 'xor', name: 'xor', type: '$xor', pins: [
        { name: 'A', bits: [0, 1], direction: 'input' }, { name: 'B', bits: [2, 3], direction: 'input' },
        { name: 'Y', bits: [4, 5], direction: 'output' },
      ] },
      { id: 'out', name: 'out', type: '$reduce_or', pins: [
        { name: 'A', bits: [4, 5], direction: 'input' }, { name: 'Y', bits: [6], direction: 'output' },
      ] },
    ],
  }, { period: 10, end: 50 });
  sim.setDelays({ $not: 0, $xor: 0, $reduce_or: 2 });
  sim.edit('d', 35, ['1', '1'], 'end');
  sim.advance(50);
  // XOR is temporarily 00 until the inverter's zero-delay update settles.
  assert.equal(sim.valuesAt(35).join(''), '1100111');
  assert.deepEqual(sim.wave([6], 0, 50).map(c => [c.time, c.value[0]]), [[0, 'x'], [2, '1']]);
  sim.edit('d', 39, ['x', 'z'], 'end');
  sim.advance(50);
  assert.equal(sim.valuesAt(40).join(''), 'xzxxxx1');
  assert.equal(sim.valuesAt(41).join(''), 'xzxxxxx');
  for (let t = 0; t <= 50; t++) assert.deepEqual(sim.valuesAt(t), sim.value([0, 1, 2, 3, 4, 5, 6], t));
});
