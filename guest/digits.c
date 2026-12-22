// Classifies handwritten digits (lines of optdigits.tes: 64 pixels, then the true digit) with a small integer
// neural network. Prints every prediction and the number of correct ones.
#include <stdio.h>
#include "digits-model.h"

int main(int argc, char **argv) {
  FILE *f = fopen(argv[1], "r");
  if (argc < 2 || !f) return 2;
  int px[64], label, n = 0, good = 0;
  for (;;) {
    for (int i = 0; i < 64; i++) if (fscanf(f, "%d,", &px[i]) != 1) goto end;
    if (fscanf(f, "%d", &label) != 1) break;
    int h[HIDDEN], best = 0, top = -2147483647;
    for (int j = 0; j < HIDDEN; j++) {
      int s = b1[j];
      for (int i = 0; i < 64; i++) s += px[i] * w1[i * HIDDEN + j];
      h[j] = s > 0 ? s >> SHIFT : 0;
    }
    for (int k = 0; k < 10; k++) {
      int s = b2[k];
      for (int j = 0; j < HIDDEN; j++) s += h[j] * w2[j * 10 + k];
      if (s > top) { top = s; best = k; }
    }
    putchar('0' + best);
    n++; good += best == label;
  }
end:
  printf("\n%d of %d correct\n", good, n);
  return 0;
}
