/* A small C program built with the Buildroot toolchain, run inside the guest (M5 check). */
#include <stdio.h>

int main(void) {
    unsigned sum = 0, count = 0;
    for (unsigned n = 2; n < 20000; n++) {
        unsigned p = 1;
        for (unsigned d = 2; d * d <= n; d++) if (n % d == 0) { p = 0; break; }
        if (p) { sum += n; count++; }
    }
    printf("hello from C on WarpBoot: %u primes below 20000, sum %u\n", count, sum);
    return 0;
}
