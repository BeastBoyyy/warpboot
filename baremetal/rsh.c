/* A tiny line monitor for the snapshot/determinism tests: echoes what it reads and, for each line, prints the
   line's FNV-1a hash and the cycle counter at the moment the line ended. The cycle value depends on exactly
   when each input byte reached the machine, so two runs agree only if their input timing is identical. */
#include "uart.h"
static int getc_(void) { while (!(UART[5] & 1)) {} return UART[0]; }
int main(void) {
  puts_("rsh ready\n");
  for (unsigned n = 1;; n++) {
    puts_("> ");
    unsigned h = 2166136261u;
    for (int c; (c = getc_()) != '\r' && c != '\n';) { putc_(c); h = (h ^ (unsigned)c) * 16777619u; }
    puts_("\nline "); putu(n); puts_(" hash "); puthex(h); puts_(" at cycle "); putu(rdcycle()); puts_("\n");
  }
}
