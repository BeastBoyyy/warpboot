// Host side of a machine's console rings (same code for the reference and for GPU IO buffers).
import { IO, TX_BYTES, RX_BYTES } from './layout.ts';

/** Take all pending TX bytes of the machine whose rings start at word `base`. */
export function drainTx(io: Uint32Array, base = 0): Uint8Array {
  const head = io[base + IO.TX_HEAD], tail = io[base + IO.TX_TAIL], n = (head - tail) >>> 0;
  const out = new Uint8Array(n);
  for (let k = 0; k < n; k++) {
    const p = (tail + k) & (TX_BYTES - 1);
    out[k] = (io[base + IO.DATA + (p >>> 2)] >>> ((p & 3) * 8)) & 0xff;
  }
  io[base + IO.TX_TAIL] = head;
  return out;
}

/** Queue input bytes; returns how many fit. */
export function pushRx(io: Uint32Array, bytes: ArrayLike<number>, base = 0): number {
  let k = 0;
  for (; k < bytes.length; k++) {
    const head = io[base + IO.RX_HEAD];
    if (((head - io[base + IO.RX_TAIL]) >>> 0) >= RX_BYTES) break;
    const p = head & (RX_BYTES - 1), i = base + IO.DATA + TX_BYTES / 4 + (p >>> 2), sh = (p & 3) * 8;
    io[i] = (io[i] & ~(0xff << sh)) | ((bytes[k] & 0xff) << sh);
    io[base + IO.RX_HEAD] = head + 1;
  }
  return k;
}
