// Flattened device tree (DTB, version 17) writer, and the device tree of a WarpBoot machine. Written here
// so there is no dtc dependency and every machine can get its own memory size and bootargs.
import { MAP, UART_IRQ } from './layout.ts';

type Val = string | string[] | number | number[] | true;
export interface DtNode { name: string; props?: Record<string, Val>; children?: DtNode[] }

export function buildDtb(root: DtNode): Uint8Array {
  const struct: number[] = [];   // u32 words, big-endian when written
  const strings: number[] = [];
  const strOff = new Map<string, number>();
  const bytesToWords = (b: number[]) => { while (b.length % 4) b.push(0); for (let i = 0; i < b.length; i += 4) struct.push((b[i] << 24 | b[i + 1] << 16 | b[i + 2] << 8 | b[i + 3]) >>> 0); };
  const cstr = (s: string) => [...new TextEncoder().encode(s), 0];
  const nameOff = (k: string) => {
    if (!strOff.has(k)) { strOff.set(k, strings.length); strings.push(...cstr(k)); }
    return strOff.get(k)!;
  };
  const emit = (n: DtNode) => {
    struct.push(1); bytesToWords(cstr(n.name));
    for (const [k, v] of Object.entries(n.props ?? {})) {
      let data: number[];
      if (v === true) data = [];
      else if (typeof v === 'string') data = cstr(v);
      else if (Array.isArray(v) && typeof v[0] === 'string') data = (v as string[]).flatMap(cstr);
      else data = (Array.isArray(v) ? (v as number[]) : [v as number]).flatMap((c) => [c >>> 24, (c >>> 16) & 255, (c >>> 8) & 255, c & 255]);
      struct.push(3, data.length, nameOff(k)); bytesToWords(data);
    }
    for (const c of n.children ?? []) emit(c);
    struct.push(2);
  };
  emit(root);
  struct.push(9);
  const rsv = 40, structOff = rsv + 16, stringsOff = structOff + struct.length * 4, total = stringsOff + strings.length;
  const out = new Uint8Array((total + 3) & ~3);
  const dv = new DataView(out.buffer);
  [0xd00dfeed, out.length, structOff, stringsOff, rsv, 17, 16, 0, strings.length, struct.length * 4].forEach((v, i) => dv.setUint32(i * 4, v));
  struct.forEach((w, i) => dv.setUint32(structOff + i * 4, w));
  out.set(strings, stringsOff);
  return out;
}

export const TIMEBASE_HZ = 10_000_000; // guest time: one step = 100 ns

export function machineDt(ramBytes: number, bootargs: string, initrd?: [start: number, end: number], rvc = false): DtNode {
  const INTC = 1, PLIC = 2;
  return {
    name: '', props: { '#address-cells': 1, '#size-cells': 1, compatible: 'warpboot,rv32', model: 'WarpBoot RV32' },
    children: [
      { name: 'chosen', props: { bootargs, 'stdout-path': '/soc/serial@10000000', ...(initrd && { 'linux,initrd-start': initrd[0], 'linux,initrd-end': initrd[1] }) } },
      { name: `memory@${MAP.RAM.toString(16)}`, props: { device_type: 'memory', reg: [MAP.RAM, ramBytes] } },
      {
        name: 'cpus', props: { '#address-cells': 1, '#size-cells': 0, 'timebase-frequency': TIMEBASE_HZ },
        children: [{
          name: 'cpu@0',
          props: {
            device_type: 'cpu', reg: 0, status: 'okay', compatible: 'riscv', 'mmu-type': 'riscv,sv32',
            'riscv,isa': `rv32ima${rvc ? 'c' : ''}_zicsr_zifencei`, 'riscv,isa-base': 'rv32i',
            'riscv,isa-extensions': ['i', 'm', 'a', ...(rvc ? ['c'] : []), 'zicsr', 'zifencei', 'zicntr'],
          },
          children: [{ name: 'interrupt-controller', props: { '#interrupt-cells': 1, 'interrupt-controller': true, compatible: 'riscv,cpu-intc', phandle: INTC } }],
        }],
      },
      {
        name: 'soc', props: { '#address-cells': 1, '#size-cells': 1, compatible: 'simple-bus', ranges: true },
        children: [
          {
            name: `plic@${MAP.PLIC.toString(16)}`,
            props: {
              compatible: ['sifive,plic-1.0.0', 'riscv,plic0'], '#interrupt-cells': 1, '#address-cells': 0, 'interrupt-controller': true,
              reg: [MAP.PLIC, MAP.PLIC_SIZE], 'riscv,ndev': 31, 'interrupts-extended': [INTC, 11, INTC, 9], phandle: PLIC,
            },
          },
          {
            name: `serial@${MAP.UART.toString(16)}`,
            props: { compatible: 'ns16550a', reg: [MAP.UART, MAP.UART_SIZE], 'clock-frequency': 3686400, 'interrupt-parent': PLIC, interrupts: UART_IRQ },
          },
        ],
      },
    ],
  };
}
