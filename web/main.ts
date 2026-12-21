import { getDevice, adapterInfo } from '../gpu/device.ts';

const status = document.getElementById('status')!;

async function start() {
  try {
    await getDevice();
    const info = await adapterInfo();
    status.textContent = `WebGPU ready: ${info.vendor} ${info.architecture}`;
  } catch (e) {
    status.textContent = (e as Error).message;
    status.classList.add('bad');
  }
}
start();
