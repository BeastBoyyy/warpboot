// Runs one Embench program (built locally from its own sources, not redistributed) and reports its self-check.
#include <stdio.h>
void initialise_benchmark(void); int benchmark(void); int verify_benchmark(int);
int main(void) {
  initialise_benchmark();
  int ok = verify_benchmark(benchmark());
  puts(ok ? "result correct" : "result WRONG");
  return !ok;
}
