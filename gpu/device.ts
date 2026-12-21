// WebGPU device acquisition: ask for the adapter's real limits, not the defaults (§1).

export class NoWebGPU extends Error {}

export async function getDevice(): Promise<GPUDevice> {
  if (!('gpu' in navigator)) {
    throw new NoWebGPU('This browser has no WebGPU (navigator.gpu is missing). Use a recent Chrome or Edge, or enable WebGPU in Firefox/Safari.');
  }
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) throw new NoWebGPU('WebGPU is present but no adapter was found (GPU blocklisted or drivers missing).');
  const l = adapter.limits;
  const device = await adapter.requestDevice({
    requiredLimits: {
      maxStorageBufferBindingSize: l.maxStorageBufferBindingSize,
      maxBufferSize: l.maxBufferSize,
      maxStorageBuffersPerShaderStage: l.maxStorageBuffersPerShaderStage,
      maxComputeWorkgroupsPerDimension: l.maxComputeWorkgroupsPerDimension,
    },
  });
  device.lost.then((info) => console.error(`WebGPU device lost: ${info.reason} ${info.message}`));
  return device;
}

export async function adapterInfo(): Promise<Record<string, unknown>> {
  const a = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!a) return { adapter: null };
  const i = a.info;
  return {
    vendor: i.vendor, architecture: i.architecture, device: i.device, description: i.description,
    fallback: (a as any).isFallbackAdapter ?? false,
    maxStorageBufferBindingSize: a.limits.maxStorageBufferBindingSize,
    maxBufferSize: a.limits.maxBufferSize,
    userAgent: navigator.userAgent,
  };
}

/** Copy a GPU buffer to the host. */
export async function readBuffer(device: GPUDevice, src: GPUBuffer, size = src.size, offset = 0): Promise<Uint32Array> {
  const staging = device.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  const enc = device.createCommandEncoder();
  enc.copyBufferToBuffer(src, offset, staging, 0, size);
  device.queue.submit([enc.finish()]);
  await staging.mapAsync(GPUMapMode.READ);
  const out = new Uint32Array(staging.getMappedRange().slice(0));
  staging.destroy();
  return out;
}
