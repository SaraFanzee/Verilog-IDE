/// <reference types="@webgpu/types" />

// Only for the benchmark. Both APIs read the same Rust-generated coverage
// table, and receive one packed RGB word per net on a signal update.
export interface Compositor {
  adapter: string;
  software: boolean;
  build(spans: Uint32Array<ArrayBuffer>, count: number): void;
  draw(colors: Uint32Array<ArrayBuffer>): void;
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
// rounding in overview.rs, then premultiply once for the browser compositor.
const vertex = `#version 300 es
void main(){
  gl_Position=vec4(gl_VertexID==1 ? 3. : -1., gl_VertexID==2 ? 3. : -1., 0., 1.);
}`;
const fragment = `#version 300 es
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
    uint v=loadWord(spans,j), a=v>>24u, b=(alpha*(255u-a)+127u)/255u;
    uint c=loadWord(colors,v & 0xffffffu);
    uvec3 top=uvec3(c,c>>8u,c>>16u) & 255u;
    alpha=a+b;
    rgb=(top*a+rgb*b+alpha/2u)/alpha;
  }
  pixel=vec4(uvec4((rgb*alpha+127u)/255u,alpha))/255.;
}`;

export function webgl(canvas: HTMLCanvasElement, software: boolean): Compositor {
  const context = canvas.getContext('webgl2', { antialias: false, depth: false, premultipliedAlpha: true });
  if (!context) throw Error('WebGL2 unavailable');
  const gl = context;
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  const adapter = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : '';
  checkAdapter(adapter, false, software);
  const program = gl.createProgram()!;
  for (const [kind, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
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
    draw(colors) {
      upload(colors);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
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
      // Draw again in the readback task as the default framebuffer is
      // discarded on presentation. Keep the submitted colors and geometry.
      gl.drawArrays(gl.TRIANGLES, 0, 3);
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
    let b=(alpha*(255u-a)+127u)/255u;
    let c=colors[v & 0xffffffu];
    let top=vec3u(c,c>>8u,c>>16u) & vec3u(255u);
    alpha=a+b;
    rgb=(top*a+rgb*b+vec3u(alpha/2u))/alpha;
  }
  return vec4f(vec4u((rgb*alpha+vec3u(127u))/255u,alpha))/255.;
}`;

export async function webgpu(canvas: HTMLCanvasElement, software: boolean): Promise<Compositor> {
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
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
  const module = device.createShaderModule({ code: wgsl });
  const pipeline = await device.createRenderPipelineAsync({
    layout: 'auto', vertex: { module, entryPoint: 'vertex' },
    fragment: { module, entryPoint: 'fragment', targets: [{ format }] },
  });
  let table: GPUBuffer, palette: GPUBuffer, group: GPUBindGroup;
  const width = device.createBuffer({ size: 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  function render(copy?: { buffer: GPUBuffer; bytesPerRow: number }) {
    if (failure) throw Error(failure);
    const encoder = device.createCommandEncoder();
    const texture = context.getCurrentTexture();
    const pass = encoder.beginRenderPass({ colorAttachments: [
      { view: texture.createView(), loadOp: 'clear', clearValue: [0, 0, 0, 0], storeOp: 'store' },
    ] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.draw(3);
    pass.end();
    if (copy) encoder.copyTextureToBuffer({ texture }, copy, [canvas.width, canvas.height]);
    device.queue.submit([encoder.finish()]);
  }
  return {
    adapter, software,
    build(spans, count) {
      if (Math.max(spans.byteLength, count * 4) > device.limits.maxStorageBufferBindingSize)
        throw Error('Coverage exceeds WebGPU storage buffer limit');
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
    draw(colors) {
      device.queue.writeBuffer(palette, 0, colors);
      render();
    },
    async drain() {
      await device.queue.onSubmittedWorkDone();
      if (failure) throw Error(failure);
    },
    async read() {
      const stride = canvas.width * 4, bytesPerRow = Math.ceil(stride / 256) * 256;
      const buffer = device.createBuffer({ size: bytesPerRow * canvas.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      try {
        render({ buffer, bytesPerRow });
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
