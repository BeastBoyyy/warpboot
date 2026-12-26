"""Describes WarpBoot to the official RISC-V tests (ACT 4): python config.py <riscv-arch-test checkout> <output directory> [c]
With `c`: a machine with the C extension (F_RVC in ref/layout.ts).

It starts from the tests' own files for the closest core (CVA6, 32 bit, runs Linux) and changes what is different here."""
import json, pathlib, re, sys

src, out = pathlib.Path(sys.argv[1]) / 'config/cores/cva6/fpga_linux_cv32a6', pathlib.Path(sys.argv[2])
RVC = sys.argv[3:] == ['c']
NAME = 'warpboot-c' if RVC else 'warpboot'
out.mkdir(parents=True, exist_ok=True)
RAM = 0x400000  # 4 MiB: many machines fit on the GPU

def sub(text, pattern, new):
    text, n = re.subn(pattern, new, text, flags=re.M)
    assert n, f'not found: {pattern}'
    return text

# ---- the RISC-V Unified Database file: extensions and parameters
t = (src / 'fpga_linux_cv32a6.yaml').read_text(encoding='utf8').replace('fpga_linux_cv32a6', NAME)
t = sub(t, r'^description:.*', f'description: WarpBoot, RV32IMA{"C" * RVC} with M, S and U mode, Sv32')
for e in ([] if RVC else ['C', 'Zca']) + 'B Zba Zbb Zbs Zbc Zbkc Zbkb Zbkx Zkn Zknd Zkne Zknh Zicbom'.split():
    t = sub(t, rf'^  - name: {e}\n    version:.*\n', '')
t = sub(t, r'^params:\n', ''.join(f'  - name: {e}\n    version: = 1.0.0\n' for e in 'Zicclsm Svade Sstvecd Sscounterenw Ssccptr'.split()) + 'params:\n')
t = sub(t, rf'^  (MUTABLE_MISA_[{"B" if RVC else "BC"}]|CACHE_BLOCK_SIZE|FORCE_UPGRADE_CBO_INVAL_TO_FLUSH|HPM_COUNTER\d_WIDTH|PMP_\w+|NUM_USABLE_PMP_ENTRIES|ARCH_ID_VALUE|IMP_ID_VALUE):.*\n', '')
t = sub(t, r'^  # Zicbom.*\n', '')
t = sub(t, r'^  HPM_EVENTS:\n(    - .*\n)+', '')  # there are no such counters
t = sub(t, r'^  HPM_COUNTER_EN:\n(    - .*\n)+', '  HPM_COUNTER_EN:\n' + '    - false\n' * 32)
t = sub(t, r'^  COUNTINHIBIT_EN:\n(    - .*\n)+', '  COUNTINHIBIT_EN:\n' + '    - false\n' * 32)
for k, v in {
    'MISALIGNED_LDST': 'true\n  MISALIGNED_MAX_ATOMICITY_GRANULE_SIZE: 0\n  MISALIGNED_SPLIT_STRATEGY: sequential_bytes',
    'MISALIGNED_LDST_EXCEPTION_PRIORITY': 'low', 'MEI_INTR_IMPL': 'true', 'TIME_CSR_IMPLEMENTED': 'true',
    'MARCHID_IMPLEMENTED': 'false', 'MIMPID_IMPLEMENTED': 'false', 'VENDOR_ID_BANK': '0', 'VENDOR_ID_OFFSET': '0',
    'MTVEC_BASE_ALIGNMENT_VECTORED': '4', 'STVEC_BASE_ALIGNMENT_VECTORED': '4', 'ASID_WIDTH': '0', 'NUM_PMP_ENTRIES': '0',
}.items():
    t = sub(t, rf'^  {k}:.*', f'  {k}: {v}')
(out / f'{NAME}.yaml').write_text(t, encoding='utf8')

# ---- the reference model (Sail)
t = re.sub(r'^\s*//.*$', '', (src / 'sail.json').read_text(encoding='utf8'), flags=re.M)
d = json.loads(re.sub(r',(\s*[}\]])', r'\1', t))
base, mem, plat, ext = d['base'], d['memory'], d['platform'], d['extensions']
base['writable_hpm_counters']['value'] = '0x0'
base['mcountinhibit']['writable_bits']['value'] = '0x0'
base['mtvec']['vectored']['base_alignment'] = base['stvec']['vectored']['base_alignment'] = 2
mem['asidlen'] = 0
mem['pmp'].update(grain=0, count=0, usable_count=0)
none, trap = {'None': None}, 'AlignmentException'
mem['misaligned']['exceptions'].update(load_store=none)
mem['misaligned']['byte_by_byte'] = True
mem['regions'] = [r for r in mem['regions'] if r['base']['value'] != '0x00010000']  # no ROM
for r in mem['regions']:
    r['attributes']['misaligned_exceptions'].update(load_store=none)
    if r['base']['value'] == '0x02000000': r['size']['value'] = '0x00010000'
    if r['base']['value'] == '0x10000000': r['size']['value'] = '0x00001000'  # whole pages only; the UART has 256 bytes
    if r['base']['value'] == '0x80000000': r['size']['value'] = hex(RAM)
plat.update(vendorid=0, archid=0, instructions_per_tick=1)
plat['clint']['size'] = 0x10000
plat['reservation']['reservation_set_size_exp'] = 2
for e in ([] if RVC else ['Zca']) + 'B Zicbom Zba Zbb Zbs Zbc Zbkb Zbkc Zbkx Zknd Zkne Zknh'.split(): ext[e]['supported'] = False
for e in 'Zicclsm Svade Sstvecd Sscounterenw Ssccptr'.split(): ext[e]['supported'] = True
(out / 'sail.json').write_text(json.dumps(d, indent=1), encoding='utf8')

# ---- linker script, compiler, and what a test does to print, stop and raise interrupts
(out / 'link.ld').write_text(sub((src / 'link.ld').read_text(encoding='utf8'), r'^RAM_LENGTH = .*', f'RAM_LENGTH = {RAM:#x};'), encoding='utf8')
(out / 'test_config.yaml').write_text((src / 'test_config.yaml').read_text(encoding='utf8').replace('fpga_linux_cv32a6', NAME), encoding='utf8')
t = (src / 'rvmodel_macros.h').read_text(encoding='utf8')
t = sub(t, r'^  sw   _R1, 0\(_R2\)  ', '  sb   _R1, 0(_R2)  ')
t = sub(t, r'^// #define RVMODEL_ACCESS_FAULT_ADDRESS.*', '#define RVMODEL_ACCESS_FAULT_ADDRESS 0x50000000')
# The console can always send, so its "ready to send" interrupt is a machine external interrupt on demand.
t = sub(t, r'^#endif // _RVMODEL_MACROS_H', '''#define RVMODEL_BOOT \\\\
  li t0, 0x0C000028; li t1, 1;     sw t1, 0(t0); /* PLIC: priority of the console */ \\\\
  li t0, 0x0C002000; li t1, 0x400; sw t1, 0(t0); /* for M-mode */
#define RVMODEL_SET_MEXT_INT(_R1, _R2) li _R1, 2; li _R2, 0x10000001; sb _R1, 0(_R2);
#define RVMODEL_CLR_MEXT_INT(_R1, _R2) li _R2, 0x10000001; sb zero, 0(_R2);

#endif // _RVMODEL_MACROS_H''')
(out / 'rvmodel_macros.h').write_text(t, encoding='utf8')
