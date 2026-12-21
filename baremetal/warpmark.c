/* warpmark: a small integer benchmark written for WarpBoot (list walking, matrix multiply, CRC, a state
   machine, division). Prints a checksum so the reference and the GPU can be compared, and the instruction
   count per iteration so hosts can convert wall time into IPS. */
#include "uart.h"

#define N 24
static int A[N][N], B[N][N], C[N][N];
struct node { struct node *next; int v; };
static struct node pool[256];

static unsigned crc32(const unsigned char *p, int n, unsigned c) {
  c = ~c;
  while (n--) { c ^= *p++; for (int k = 0; k < 8; k++) c = (c >> 1) ^ (0xEDB88320u & -(c & 1)); }
  return ~c;
}

static unsigned iteration(unsigned seed) {
  unsigned x = seed * 2654435761u + 1;
  for (int i = 0; i < N; i++) for (int j = 0; j < N; j++) { x = x * 1103515245u + 12345; A[i][j] = (int)(x >> 16) % 100 - 50; B[i][j] = (int)(x >> 8) % 64 - 32; }
  for (int i = 0; i < N; i++) for (int j = 0; j < N; j++) { int s = 0; for (int k = 0; k < N; k++) s += A[i][k] * B[k][j]; C[i][j] = s; }
  for (int i = 0; i < 256; i++) { x = x * 1103515245u + 12345; pool[i].v = (int)(x >> 10); pool[i].next = &pool[(i * 37 + 11) & 255]; }
  struct node *n = &pool[0]; int acc = 0;
  for (int i = 0; i < 2000; i++) { acc += n->v ^ i; n = n->next; }
  unsigned c = crc32((const unsigned char *)C, sizeof C, (unsigned)acc);
  int state = 0; const char *s = "WARPBOOT-RISC-V-ON-A-GPU-0123456789";
  for (int r = 0; r < 20; r++) for (const char *p = s; *p; p++) state = (state * 31 + *p) % 9973 + (*p >= '0' && *p <= '9' ? state / 7 : 0);
  unsigned q = 0; for (int i = 1; i < 300; i++) q += (c / (unsigned)i) % 1000 + (unsigned)(-acc / i);
  return c ^ (unsigned)state ^ q;
}

int main(void) {
  const int iters = 10;
#ifdef FOREVER  /* benchmark variant: never halts, one line per 10 iterations */
  for (unsigned round = 0;; round++) {
    unsigned sum = 0;
    for (int i = 0; i < iters; i++) sum ^= iteration((unsigned)i);
    puts_("warpmark round "); putu(round); puts_(" checksum "); puthex(sum); puts_("\n");
  }
#endif
  unsigned sum = 0, i0 = rdinstret();
  for (int i = 0; i < iters; i++) sum ^= iteration((unsigned)i);
  unsigned di = rdinstret() - i0;
  puts_("warpmark: "); putu(iters); puts_(" iterations, checksum "); puthex(sum);
  puts_(", "); putu(di / iters); puts_(" instructions/iteration\n");
  return sum == 0 ? 1 : 0;
}
