// Building machines for the programs we run: riscv-tests ELFs (M-mode, tohost) and, later, Linux.
import { parseElf, loadInto } from './elf.ts';
import { Machine } from './machine.ts';
import { S, MAP, F_SBI, F_RVC } from './layout.ts';
import { buildDtb, machineDt } from './dtb.ts';

export const TEST_RAM = 1 << 20;

/** A reference machine with a riscv-tests ELF loaded: pc at entry, tohost watched. */
export function testMachine(elfBytes: Uint8Array, ramBytes = TEST_RAM, flags = 0): Machine {
  const elf = parseElf(elfBytes);
  const m = new Machine(ramBytes, flags);
  loadInto(elf, m.ram, MAP.RAM);
  m.s[S.PC] = elf.entry;
  m.s[S.TOHOST] = elf.symbols.get('tohost') ?? 0;
  return m;
}

/** /etc/inittab of the built-in BusyBox system that hands the console to `command` in the Alpine system below /alpine (scripts/fetch-alpine.mjs). */
export const ALPINE_INITTAB = (command: string) => `::sysinit:/bin/mount -t proc proc /alpine/proc
::sysinit:/bin/mount -t sysfs sysfs /alpine/sys
::sysinit:/bin/mount -t devtmpfs devtmpfs /alpine/dev
::sysinit:/bin/hostname warpboot
::sysinit:/usr/sbin/chroot /alpine /bin/busybox --install -s
::respawn:-/usr/sbin/chroot /alpine ${command}
`;

export const LINUX_RAM = 64 << 20;
export const DEFAULT_BOOTARGS = 'console=ttyS0 earlycon=sbi';

/**
 * A machine ready to boot a Linux `Image` (kernel + built-in initramfs) the way firmware would leave it:
 * S-mode at the image start, a0 = hart id, a1 = our DTB at the top of RAM, traps delegated to S like
 * OpenSBI does, SBI served by the machine itself. `initrd`: an extra cpio archive (ref/cpio.ts) the kernel unpacks
 * over the built-in one; it sits just below the DTB. `rvc`: with the C extension.
 */
export function linuxMachine(image: Uint8Array, ramBytes = LINUX_RAM, bootargs = DEFAULT_BOOTARGS, initrd?: Uint8Array, rvc = false): Machine {
  const m = new Machine(ramBytes, F_SBI | (rvc ? F_RVC : 0));
  const bytes = new Uint8Array(m.ram.buffer);
  bytes.set(image, 0);
  const DTB_ROOM = 8192, rdOff = initrd ? (ramBytes - DTB_ROOM - initrd.length) & ~4095 : 0;
  if (initrd) bytes.set(initrd, rdOff);
  const dtb = buildDtb(machineDt(ramBytes, bootargs, initrd && [MAP.RAM + rdOff, MAP.RAM + rdOff + initrd.length], rvc));
  const dtbOff = (ramBytes - dtb.length - 4096) & ~4095;
  bytes.set(dtb, dtbOff);
  const s = m.s;
  s[S.PC] = MAP.RAM;
  s[S.PRIV] = 1;
  s[10] = 0;
  s[11] = MAP.RAM + dtbOff;
  s[S.MEDELEG] = 0xb1ff;   // all exceptions except ecalls from S/M
  s[S.MIDELEG] = 0x222;    // S software, timer, external
  s[S.MCOUNTEREN] = 7;     // cycle, time, instret readable from S
  return m;
}
