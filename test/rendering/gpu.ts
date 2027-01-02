/// <reference types="@webgpu/types" />

// Only for the benchmark. Both APIs read the same Rust-generated coverage
// table. Sparse updates can upload a contiguous range of packed RGB words.
export interface Region { x: number; y: number; width: number; height: number }

export interface Compositor {
  adapter: string;
  software: boolean;
  build(spans: Uint32Array<ArrayBuffer>, count: number): void;
  draw(colors: Uint32Array<ArrayBuffer>, start?: number, region?: Region): void;
  drain(): Promise<void>;
  read(): Promise<Uint8Array>;
}

export function checkAdapter(description: string, fallback: boolean, software: boolean) {
  const emulated = fallback || /swiftshader|llvmpipe|lavapipe|softpipe|software|basic render|\bwarp\b/i.test(description);
  if (!description.trim() || /^unknown$/i.test(description.trim()) || emulated !== software)
    throw Error('Expected ' + (software ? 'software' : 'hardware') + ' adapter, got ' + (description || 'unknown'));
  return emulated;
}

// R32UI textures represent flat arrays in 2048-word rows. gl_FragCoord is
// bottom-up, while the Rust table is top-down. Match straight-alpha integer
// rounding in the original mode. Filtered strokes blend premultiplied
// values directly and reserve wire bit 23 for filled junctions.
const vertex = `#version 300 es
void main(){
  gl_Position=vec4(gl_VertexID==1 ? 3. : -1., gl_VertexID==2 ? 3. : -1., 0., 1.);
}`;
const fragment = (filtered: boolean) => `#version 300 es
const bool filtered=${filtered};
precision highp float;
precision highp int;
uniform highp usampler2D spans, colors;
uniform ivec2 size;
out vec4 pixel;
uint loadWord(highp usampler2D data, uint i){
  return texelFetch(data,ivec2(i & 2047u,i >> 11u),0).r;
}
void main(){
  uint i=uint((size.y-1-int(gl_FragCoord.y))*size.x+int(gl_FragCoord.x));
  uint end=loadWord(spans,i+1u);
  uvec3 rgb=uvec3(0);
  uint alpha=0u;
  for(uint j=loadWord(spans,i);j<end;++j){
    uint v=loadWord(spans,j), a=v>>24u;
    if(filtered){
      uint c=loadWord(colors,v & 0x7fffffu);
      uvec3 top=uvec3(c,c>>8u,c>>16u) & 255u;
      bool dotInk=(v & 0x800000u)!=0u;
      uint ink=dotInk?a:42u, scale=dotInk?256u:a+1u;
      a=ink*scale/256u;
      rgb=((top*ink+127u)/255u*scale)/256u+rgb*(256u-a)/256u;
      alpha=a+alpha*(256u-a)/256u;
      continue;
    }
    uint b=(alpha*(255u-a)+127u)/255u;
    uint c=loadWord(colors,v & 0xffffffu);
    uvec3 top=uvec3(c,c>>8u,c>>16u) & 255u;
    alpha=a+b;
    rgb=(top*a+rgb*b+alpha/2u)/alpha;
  }
  pixel=vec4(uvec4(filtered?rgb:(rgb*alpha+127u)/255u,alpha))/255.;
}`;

export function webgl(canvas: HTMLCanvasElement, software: boolean, optimized: boolean): Compositor {
  const context = canvas.getContext('webgl2', { antialias: false, depth: false, premultipliedAlpha: true, preserveDrawingBuffer: optimized });
  if (!context) throw Error('WebGL2 unavailable');
  const gl = context;
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  const adapter = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : '';
  checkAdapter(adapter, false, software);
  const program = gl.createProgram()!;
  for (const [kind, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment(optimized)]] as const) {
    const shader = gl.createShader(kind)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(shader) ?? 'Shader error');
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program) ?? 'Link error');
  gl.useProgram(program);
  gl.disable(gl.DITHER);
  const size = gl.getUniformLocation(program, 'size');
  const limit = gl.getParameter(gl.MAX_TEXTURE_SIZE);
  const textures = ['spans', 'colors'].map((name, unit) => {
    gl.uniform1i(gl.getUniformLocation(program, name), unit);
    return gl.createTexture();
  });
  function allocate(unit: number, length: number) {
    const rows = Math.max(1, Math.ceil(length / 2048));
    if (rows > limit) throw Error('WebGL2 coverage exceeds texture height');
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, textures[unit]);
    for (const param of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER])
      gl.texParameteri(gl.TEXTURE_2D, param, gl.NEAREST);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32UI, 2048, rows, 0, gl.RED_INTEGER, gl.UNSIGNED_INT, null);
  }
  function upload(data: Uint32Array<ArrayBuffer>) {
    const rows = data.length >> 11, extra = data.length & 2047;
    if (rows) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 2048, rows, gl.RED_INTEGER, gl.UNSIGNED_INT, data);
    if (extra) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, rows, extra, 1, gl.RED_INTEGER, gl.UNSIGNED_INT, data, rows * 2048);
  }
  return {
    adapter, software,
    build(spans, count) {
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform2i(size, canvas.width, canvas.height);
      allocate(0, spans.length);
      upload(spans);
      allocate(1, count);
    },
    draw(colors, start = 0, region) {
      if (!start) upload(colors);
      else {
        // A subrange can straddle a texture row. Never wrap an upload.
        for (let i = 0; i < colors.length;) {
          const x = (start + i) & 2047, count = Math.min(2048 - x, colors.length - i);
          gl.texSubImage2D(gl.TEXTURE_2D, 0, x, (start + i) >> 11, count, 1, gl.RED_INTEGER, gl.UNSIGNED_INT, colors, i);
          i += count;
        }
      }
      if (region) {
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(region.x, canvas.height - region.y - region.height, region.width, region.height);
      }
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      if (region) gl.disable(gl.SCISSOR_TEST);
    },
    async drain() {
      const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      if (!fence) throw Error('WebGL2 fence failed');
      gl.flush();
      try {
        for (;;) {
          const status = gl.clientWaitSync(fence, 0, 0);
          if (status === gl.WAIT_FAILED || gl.isContextLost()) throw Error('WebGL2 queue failure');
          if (status !== gl.TIMEOUT_EXPIRED) break;
          await new Promise(resolve => setTimeout(resolve, 1));
        }
      } finally { gl.deleteSync(fence); }
    },
    async read() {
      // In partial mode inspect the actual retained frame, never repair
      // missing pixels by redrawing before the audit.
      if (!optimized) gl.drawArrays(gl.TRIANGLES, 0, 3);
      const { width, height } = canvas;
      const bytes = new Uint8Array(width * height * 4);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
      if (gl.getError() !== gl.NO_ERROR || gl.isContextLost()) throw Error('WebGL2 readback failed');
      const topDown = new Uint8Array(bytes.length);
      for (let y = 0; y < height; y++)
        topDown.set(bytes.subarray(y * width * 4, (y + 1) * width * 4), (height - y - 1) * width * 4);
      return topDown;
    },
  };
}

const wgsl = `
override filtered: bool = false;
@group(0) @binding(0) var<storage,read> spans: array<u32>;
@group(0) @binding(1) var<storage,read> colors: array<u32>;
@group(0) @binding(2) var<uniform> width: u32;
@vertex fn vertex(@builtin(vertex_index) i:u32)->@builtin(position) vec4f {
  return vec4f(select(-1.,3.,i==1u),select(-1.,3.,i==2u),0.,1.);
}
@fragment fn fragment(@builtin(position) p:vec4f)->@location(0) vec4f {
  let i=u32(p.y)*width+u32(p.x);
  var rgb=vec3u(0u);
  var alpha=0u;
  let end=spans[i+1u];
  for(var j=spans[i];j<end;j++){
    let v=spans[j];
    let a=v>>24u;
    if(filtered){
      let c=colors[v & 0x7fffffu];
      let top=vec3u(c,c>>8u,c>>16u) & vec3u(255u);
      let dotInk=(v & 0x800000u)!=0u;
      let ink=select(42u,a,dotInk);
      let scale=select(a+1u,256u,dotInk);
      let opacity=ink*scale/256u;
      rgb=((top*ink+vec3u(127u))/255u*scale)/256u+rgb*(256u-opacity)/256u;
      alpha=opacity+alpha*(256u-opacity)/256u;
      continue;
    }
    let b=(alpha*(255u-a)+127u)/255u;
    let c=colors[v & 0xffffffu];
    let top=vec3u(c,c>>8u,c>>16u) & vec3u(255u);
    alpha=a+b;
    rgb=(top*a+rgb*b+vec3u(alpha/2u))/alpha;
  }
  if(filtered){return vec4f(vec4u(rgb,alpha))/255.;}
  return vec4f(vec4u((rgb*alpha+vec3u(127u))/255u,alpha))/255.;
}`;

export async function webgpu(canvas: HTMLCanvasElement, software: boolean, optimized: boolean): Promise<Compositor> {
  const gpu = await navigator.gpu?.requestAdapter();
  if (!gpu) throw Error('WebGPU adapter unavailable');
  const info = gpu.info;
  const adapter = [info.vendor, info.architecture, info.device, info.description].filter(Boolean).join(' ');
  checkAdapter(adapter, info.isFallbackAdapter, software);
  const device = await gpu.requestDevice();
  let failure: string | undefined;
  device.lost.then(reason => { failure = 'Device lost: ' + reason.message; });
  device.onuncapturederror = event => { failure = event.error.message; };
  const context = canvas.getContext('webgpu')!;
  const format = 'rgba8unorm';
  context.configure({ device, format, alphaMode: 'premultiplied',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | (optimized ? GPUTextureUsage.COPY_DST : 0) });
  const module = device.createShaderModule({ code: wgsl });
  const pipeline = await device.createRenderPipelineAsync({
    layout: 'auto', vertex: { module, entryPoint: 'vertex' },
    fragment: { module, entryPoint: 'fragment', constants: { filtered: Number(optimized) }, targets: [{ format }] },
  });
  let table: GPUBuffer, palette: GPUBuffer, group: GPUBindGroup;
  const width = device.createBuffer({ size: 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  // WebGPU swap textures expire between frames. Retain a separate layer
  // and copy it to the current canvas texture after each change.
  let layer: GPUTexture | undefined;
  function render(region?: Region, copy?: { buffer: GPUBuffer; bytesPerRow: number }) {
    if (failure) throw Error(failure);
    const encoder = device.createCommandEncoder();
    const texture = layer ?? context.getCurrentTexture();
    if (!copy || !layer) {
      const pass = encoder.beginRenderPass({ colorAttachments: [
        { view: texture.createView(), loadOp: region ? 'load' : 'clear', clearValue: [0, 0, 0, 0], storeOp: 'store' },
      ] });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      if (region) pass.setScissorRect(region.x, region.y, region.width, region.height);
      pass.draw(3);
      pass.end();
      if (layer) encoder.copyTextureToTexture({ texture }, { texture: context.getCurrentTexture() }, [canvas.width, canvas.height]);
    }
    if (copy) encoder.copyTextureToBuffer({ texture }, copy, [canvas.width, canvas.height]);
    device.queue.submit([encoder.finish()]);
  }
  return {
    adapter, software,
    build(spans, count) {
      if (Math.max(spans.byteLength, count * 4) > device.limits.maxStorageBufferBindingSize)
        throw Error('Coverage exceeds WebGPU storage buffer limit');
      if (optimized && (layer?.width !== canvas.width || layer?.height !== canvas.height)) {
        layer?.destroy();
        layer = device.createTexture({ format, size: [canvas.width, canvas.height],
          usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
      }
      table?.destroy();
      palette?.destroy();
      const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
      table = device.createBuffer({ size: spans.byteLength, usage });
      palette = device.createBuffer({ size: Math.max(4, count * 4), usage });
      device.queue.writeBuffer(table, 0, spans);
      device.queue.writeBuffer(width, 0, new Uint32Array([canvas.width]));
      group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0),
        entries: [table, palette, width].map((buffer, binding) => ({ binding, resource: { buffer } })) });
    },
    draw(colors, start = 0, region) {
      device.queue.writeBuffer(palette, start * 4, colors);
      render(region);
    },
    async drain() {
      await device.queue.onSubmittedWorkDone();
      if (failure) throw Error(failure);
    },
    async read() {
      const stride = canvas.width * 4, bytesPerRow = Math.ceil(stride / 256) * 256;
      const buffer = device.createBuffer({ size: bytesPerRow * canvas.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      try {
        render(undefined, { buffer, bytesPerRow });
        await buffer.mapAsync(GPUMapMode.READ);
        if (failure) throw Error(failure);
        const pixels = new Uint8Array(stride * canvas.height);
        const mapped = new Uint8Array(buffer.getMappedRange());
        for (let y = 0; y < canvas.height; y++)
          pixels.set(mapped.subarray(y * bytesPerRow, y * bytesPerRow + stride), y * stride);
        return pixels;
      } finally { buffer.destroy(); }
    },
  };
}
