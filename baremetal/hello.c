#include "uart.h"
int main(void) {
  puts_("Hello from RISC-V on a GPU! This line was produced by a hart emulated in a WebGPU compute shader.\n");
  puts_("misa = "); unsigned misa; __asm__ volatile ("csrr %0, misa" : "=r"(misa)); puthex(misa); puts_("\n");
  return 0;
}
