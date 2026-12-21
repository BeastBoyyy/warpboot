// M0 exit check: a no-op compute kernel runs on the real GPU in headless Chromium.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openPage } from './browser.ts';

test('GPU no-op kernel runs headless', async () => {
  const { browser, page } = await openPage();
  try {
    const r = await page.evaluate(async () => {
      const { getDevice, adapterInfo, readBuffer } = await import('/gpu/device.ts');
      const device = await getDevice();
      const buf = device.createBuffer({ size: 256 * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
      const module = device.createShaderModule({ code: `
        @group(0) @binding(0) var<storage, read_write> out: array<u32>;
        @compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) { out[id.x] = id.x * 3u + 1u; }` });
      const pipeline = device.createComputePipeline({ layout: 'auto', compute: { module, entryPoint: 'main' } });
      const bind = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: buf } }] });
      const enc = device.createCommandEncoder();
      const pass = enc.beginComputePass();
      pass.setPipeline(pipeline); pass.setBindGroup(0, bind); pass.dispatchWorkgroups(4); pass.end();
      device.queue.submit([enc.finish()]);
      const data = await readBuffer(device, buf);
      return { info: await adapterInfo(), ok: data.every((v, i) => v === i * 3 + 1) };
    });
    console.log('adapter', JSON.stringify(r.info));
    assert.equal(r.ok, true);
    if (process.env.WARPBOOT_SWIFTSHADER !== '1') assert.notEqual(r.info.architecture, 'swiftshader', 'running on the software fallback, not the GPU');
  } finally {
    await browser.close();
  }
});
