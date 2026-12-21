# Bare-metal entry: M-mode, stack at the top of RAM, call main, report its result through tohost.
  .section .text.init
  .globl _start
_start:
  la sp, __stack_top
  call main
  slli a0, a0, 1
  ori a0, a0, 1
  la t0, tohost
1:sw a0, 0(t0)
  j 1b

  .section .tohost, "aw"
  .align 3
  .globl tohost
tohost: .word 0, 0
