// Offline companion to bench:rendering --lines, --incremental or --retained. No scripts or fonts fetched.
import { readFile, writeFile } from 'node:fs/promises';

const retained = process.argv.includes('--retained');
const incremental = retained || process.argv.includes('--incremental');
const file = retained ? 'output/retained' : incremental ? 'output/incremental' : 'output/lines';
const { samples, medians, environment } = JSON.parse(await readFile(file + '.json', 'utf8'));
const inputs = [...new Set(samples.map(d => d.input))];
const engines = retained ? ['svg', 'tiles', 'retained'] : incremental ? ['svg', 'wasm', 'tiles'] : ['svg', 'canvas', 'wasm'];
const labels = retained ? ['SVG', '第九阶段', '第十阶段']
  : incremental ? ['SVG', 'Rust 全量', 'Rust + Canvas'] : ['SVG', 'Canvas 2D', 'Rust/Wasm'];
const data = [];
for (const input of inputs) {
  const rows = [];
  for (const backend of engines) {
    const values = medians.find(d => d.input === input && d.backend === backend);
    if (!values) throw Error('Incomplete results for ' + input);
    const trials = samples.filter(d => d.input === input && d.backend === backend);
    const prefix = file + '-' + input + '-' + backend;
    const png = async suffix => 'data:image/png;base64,' + (await readFile(prefix + suffix + '.png')).toString('base64');
    const steps = retained ? trials.map(({ intervals, work, changes }) => ({ intervals, work, changes })) : undefined;
    rows.push({ ...values, steps, times: trials.map(d => d.firstMs), full: await png(''), detail: await png('-detail') });
  }
  data.push(rows);
}
const payload = JSON.stringify({ data, environment, labels }).replaceAll('<', '\\u003c');

await writeFile(file + '-report.html', `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Verilog IDE · 线路绘制方案对比</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f1f5f6;color:#142e42;font:15px/1.65 system-ui,"Noto Sans CJK SC",sans-serif;font-variant-numeric:tabular-nums}
main{max-width:1190px;margin:auto;padding:36px 24px}header,.row,nav{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}header{font-size:13px;letter-spacing:1px;border-bottom:1px solid #b9c7ce;padding-bottom:14px}
h1{font-size:clamp(23px,4vw,38px);line-height:1.3;margin:24px 0 8px}p{margin:8px 0 20px}h2{margin:0;font-size:18px}
section{background:white;padding:24px;border:1px solid #d7e1e5;border-radius:12px;margin-top:20px}small,footer{color:#4d6575;font-size:13px}small{display:block;margin-top:12px}footer{margin-top:18px}
button,select{font:inherit;font-size:14px;border:1px solid #b7c8d1;border-radius:6px;padding:6px 12px;background:white;color:inherit;cursor:pointer}
button:hover{border-color:#197e7a}button[aria-pressed=true]{background:#15344a;color:white;border-color:#15344a}
nav{justify-content:flex-start;gap:6px}#chart{margin-top:16px}.metric{display:grid;grid-template-columns:124px 1fr 120px 96px;align-items:center;gap:14px;margin-top:14px}
.track{height:18px;background:#eef3f5;border-radius:3px;overflow:hidden}.track i{display:block;height:100%}.metric span{text-align:right;font-size:14px}.metric span:last-child{color:#506877}
.scroll{overflow:auto}table{min-width:100%;border-collapse:collapse;text-align:right;font-size:14px;white-space:nowrap;margin:10px 0}
th,td{border-bottom:1px solid #e0e8ec;padding:8px}th{font-weight:500;color:#526c7a}td:first-child,th:first-child{text-align:left}
#shot{display:block;width:100%;margin-top:14px;border-radius:6px}#trials{margin-top:12px}
@media(max-width:650px){main{padding:18px 12px}section{padding:14px}.metric{grid-template-columns:100px 1fr 64px 56px;gap:6px}.metric span,.metric b,button,select{font-size:12px}button,select{padding:5px 7px}body{font-size:14px}}
</style>
<main><header><b>VERILOG IDE &nbsp; / &nbsp; ${retained ? '10' : incremental ? '09' : '08'}</b><span id="info"></span></header>
<h1>${retained ? '大电路的平移、信号刷新与仿真回放' : incremental ? '大电路总览的增量绘制与仿真回放' : '大电路总览的线路绘制对比'}</h1>
<p>${retained
  ? '第九阶段用 Rust 查找受影响的线路，再用 Canvas 局部重画。第十阶段还会复用高扇出线路的像素，并将简单元件的位置直接写入 SVG 轮廓。三组共用布局布线和局部详图。'
  : incremental
  ? '同一电路回放 12 步仿真波形。Rust 全量逐次计算整层像素，增量方案用 Rust 查找受影响的线路，再用 Canvas 重画。放大后均使用 SVG。'
  : '三种方案共用布局布线、元件、总线和点击区域。两种原型分别用 Canvas 2D 路径和 Rust/Wasm 软件光栅化绘制单比特导线及接点。局部放大后统一使用 SVG。'}</p>
<nav id="cases" aria-label="电路规模"></nav>
<section><div class="row"><h2 id="name"></h2><select id="metric" aria-label="对比指标"></select></div>
<div id="chart"></div><small>右侧为相对${retained ? '本轮第九阶段' : '本轮 SVG 对照组'}的增减幅度。耗时和内存越低越好，回调频率越高越好。</small>
<small id="trials"></small></section>
<section><h2>性能与画面差异</h2>
${incremental ? `<div class="scroll"><table><thead><tr><th>方案</th><th>12 步回放 ms</th><th>同步调用 ms</th><th>最慢一步 ms</th><th>含回放峰值 MiB</th></tr></thead><tbody id="replay"></tbody></table></div>
<small id="activity"></small>` : ''}
<div class="scroll"><table><thead><tr><th>方案</th><th>首屏 秒</th><th>峰值 MiB</th><th>平移 次/秒</th><th>缩放 次/秒</th><th>单比特 ms</th><th>全量 ms</th><th>放大 ms</th></tr></thead><tbody id="stats"></tbody></table></div>
<div class="scroll"><table><thead><tr><th>方案</th><th>SVG 节点数</th><th>低电平差异</th><th>高电平差异</th><th>局部差异</th></tr></thead><tbody id="quality"></tbody></table></div>
<small>单比特计时到下一次动画回调，全量刷新计时到颜色变化可见。差异指整张截图中任一 RGB 通道与同轮 SVG 相差至少 16 级的像素比例。各列独立取中位数。</small></section>
${retained ? `<section><div class="row"><h2>逐步回放</h2><nav>
<select id="trial" aria-label="采样轮次"></select>
<select id="timing" aria-label="逐步指标"><option value="intervals">到下一次回调</option><option value="work">同步调用</option></select>
</nav></div><div class="scroll"><table><thead id="step-head"></thead><tbody id="steps"></tbody></table></div>
<small id="cache"></small></section>` : ''}
<section><div class="row"><nav id="backends" aria-label="截图方案"></nav><select id="view" aria-label="截图视角"><option value="full">全图 · 低电平</option><option value="detail">局部 · 高电平</option></select></div>
<img id="shot" alt="第一轮电路图实测截图"><small id="caption"></small></section>
<footer>切换电路和指标可查看不同规模下的差异。每个样本使用独立 Electron 进程，轮换测试顺序。首屏包含网表整理、布局布线和截屏。平移和缩放按六步动画回调计算，实机表现随硬件与电路结构变化。</footer></main>
<script>
const {data,environment,labels:names}=${payload};
const byId=id=>document.getElementById(id);
const fmt=x=>x.toLocaleString('zh-CN',{maximumFractionDigits:2});
const baseline=${retained ? 1 : 0}, colors=['#567187','#07796d','#b06322'];
const fields={${incremental ? "replayMs:'12 步回放 (ms)',replaySyncMs:'回放同步调用 (ms)',worstFrameMs:'最慢一步 (ms)',replayPeakMiB:'含回放峰值 (MiB)'," : ''}firstMs:'首屏耗时 (s)',peakMiB:'峰值内存 (MiB)',svgMs:'构建图形 (ms)',denseVisibleMs:'全量刷新 (ms)',sparseFrameMs:'单比特刷新 (ms)',sparseMs:'单比特同步调用 (ms)',clickMs:'点击 (ms)',panFps:'平移 (次/秒)',zoomFps:'缩放 (次/秒)',zoomSettleMs:'缩放收尾 (ms)',detailMs:'放大至 1:1 (ms)',jumpMs:'长距离拖动 (ms)'};
let selected=data.length-1, engine=0;
byId('info').textContent='Electron '+environment.electron+' · '+(environment.gpu==='disabled_software'?'软件合成':environment.gpu)+' · 每组 '+data[0][0].times.length+' 轮';
function tabs(id,labels,choose){
  labels.forEach((label,i)=>{
    const b=document.createElement('button');
    b.textContent=label;
    b.onclick=()=>{choose(i);render()};
    byId(id).append(b);
  });
}
const title=d=>(d.input==='ram'?'RAM · ':'')+fmt(d.cells);
tabs('cases',data.map(rows=>title(rows[0])),i=>selected=i);
tabs('backends',names,i=>engine=i);
for(const [key,name] of Object.entries(fields)) byId('metric').add(new Option(name,key));
if(byId('trial')){
  data[0][0].steps.forEach((_,i)=>byId('trial').add(new Option('第 '+(i+1)+' 轮',i)));
  byId('trial').onchange=byId('timing').onchange=render;
  byId('metric').value='panFps';
}
function table(id,rows,cells){
  byId(id).innerHTML=rows.map((d,i)=>'<tr><td>'+names[i]+'</td><td>'+cells(d).join('</td><td>')+'</td></tr>').join('');
}
function render(){
  for(const [id,index] of [['cases',selected],['backends',engine]])
    [...byId(id).children].forEach((b,i)=>b.setAttribute('aria-pressed',String(i===index)));
  const rows=data[selected],key=byId('metric').value,max=Math.max(...rows.map(d=>d[key]));
  byId('name').textContent=title(rows[0])+' 个元件';
  byId('chart').innerHTML=rows.map((d,i)=>{
    const delta=100*(d[key]/rows[baseline][key]-1);
    const change=i!==baseline&&rows[baseline][key]?(delta>0?'+':'')+delta.toFixed(1)+'%':'—';
    return '<div class="metric"><b>'+names[i]+'</b><div class="track"><i style="width:'+(100*d[key]/(max||1))+'%;background:'+colors[i]+'"></i></div><span>'+fmt(d[key]/(key==='firstMs'?1000:1))+'</span><span>'+change+'</span></div>';
  }).join('');
  byId('trials').textContent='每轮首屏用时（秒）　'+rows.map((d,i)=>names[i]+' '+d.times.map(t=>(t/1000).toFixed(2)).join(' / ')).join('　');
  if(byId('replay')){
    table('replay',rows,d=>[d.replayMs,d.replaySyncMs,d.worstFrameMs,d.replayPeakMiB].map(fmt));
    byId('activity').textContent='回放计时至动画回调，含等待，不含仿真计算。'+names[2]+' 局部重画 '+rows[2].partialFrames+' 步。单独翻转输出一位时，重画 '+fmt(rows[2].sparseWires)+' 条单比特线路。'+(rows[2].input==='ram'?'RAM 输出总线由 SVG 更新。':'');
  }
  if(byId('steps')){
    const t=Number(byId('trial').value),mode=byId('timing').value;
    const changes=rows[0].steps[t].changes;
    const head=(name,values)=>'<tr><th>'+name+'</th>'+values.map(x=>'<th>'+x+'</th>').join('')+'</tr>';
    byId('step-head').innerHTML=head('步骤 (ms)',changes.map((_,i)=>i+1))+head('变化位数',changes.map(fmt));
    table('steps',rows,d=>d.steps[t][mode].map(fmt));
    const d=rows[2];
    byId('cache').textContent='第十阶段直接定位 '+fmt(d.flattened)+' 个元件。'+(d.baseCount?
      '缓存绘制顺序最前面的 '+d.baseCount+' 条线路，12 步中复用 '+d.reusedFrames+' 步（中位数）。':'没有符合缓存条件的线路。');
  }
  table('stats',rows,d=>[d.firstMs/1000,d.peakMiB,d.panFps,d.zoomFps,d.sparseFrameMs,d.denseVisibleMs,d.detailMs].map(fmt));
  table('quality',rows,d=>[fmt(d.nodes),...['initial','high','detail'].map(k=>d.backend==='svg'?'基线':d[k+'DiffPct'].toFixed(3)+'%')]);
  byId('shot').src=rows[engine][byId('view').value];
  byId('caption').textContent=names[engine]+' · 第一轮截图 · '+fmt(rows[0].wires)+' 条网络连线 · '+fmt(rows[0].dots)+' 个接点';
}
byId('metric').onchange=byId('view').onchange=render;
render();
</script></html>`);
