/* 8250 UART at 0x10000000 and the machine's cycle counter (time = steps). */
#pragma once
#define UART ((volatile unsigned char *)0x10000000)
static inline void putc_(char c) { while (!(UART[5] & 0x20)) {} UART[0] = c; }
static inline void puts_(const char *s) { while (*s) { if (*s == '\n') putc_('\r'); putc_(*s++); } }
static inline void putu(unsigned v) { char b[12]; int i = 0; do { b[i++] = '0' + v % 10; v /= 10; } while (v); while (i) putc_(b[--i]); }
static inline void puthex(unsigned v) { puts_("0x"); for (int i = 28; i >= 0; i -= 4) putc_("0123456789abcdef"[(v >> i) & 15]); }
static inline unsigned rdcycle(void) { unsigned v; __asm__ volatile ("csrr %0, mcycle" : "=r"(v)); return v; }
static inline unsigned rdinstret(void) { unsigned v; __asm__ volatile ("csrr %0, minstret" : "=r"(v)); return v; }
