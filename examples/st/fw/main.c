/* SPDX-License-Identifier: GPL-2.0-or-later */
/*
 * NUCLEO-G071RB / NUCLEO-L476RG debug demo: SysTick at 1 kHz, LD on PA5
 * toggled every 250 ms. Register-level, so it builds without the STM32Cube
 * HAL. Good spots for breakpoints: SysTick_Handler, led_toggle, the
 * `toggles` and `ticks` globals for watchpoints and Live Watch.
 */
#include <stdint.h>

#define REG(a)		(*(volatile uint32_t *)(a))

#if defined(STM32G0)
#define CPU_HZ		16000000u		/* HSI16 after reset */
#define RCC_GPIOEN	REG(0x40021034u)	/* RCC_IOPENR */
#define GPIOA		0x50000000u
#elif defined(STM32L4)
#define CPU_HZ		4000000u		/* MSI 4 MHz after reset */
#define RCC_GPIOEN	REG(0x4002104Cu)	/* RCC_AHB2ENR */
#define GPIOA		0x48000000u
#else
#error "define STM32G0 or STM32L4"
#endif

#define GPIOA_MODER	REG(GPIOA + 0x00u)
#define GPIOA_ODR	REG(GPIOA + 0x14u)
#define SYST_CSR	REG(0xE000E010u)
#define SYST_RVR	REG(0xE000E014u)
#define SYST_CVR	REG(0xE000E018u)

struct demo_state {
	uint32_t period_ms;
	uint32_t next_ms;
	uint8_t led_on;
};

volatile uint32_t ticks;
uint32_t toggles;
struct demo_state state = { .period_ms = 250 };

void SysTick_Handler(void)
{
	ticks++;
}

static void led_toggle(struct demo_state *s)
{
	s->led_on ^= 1u;
	GPIOA_ODR ^= 1u << 5;
	toggles++;
}

int main(void)
{
	RCC_GPIOEN |= 1u << 0;				/* GPIOA clock */
	GPIOA_MODER = (GPIOA_MODER & ~(3u << 10)) | (1u << 10); /* PA5 output */

	SYST_RVR = CPU_HZ / 1000u - 1u;
	SYST_CVR = 0;
	SYST_CSR = 7u;					/* core clock, IRQ, enable */

	state.next_ms = state.period_ms;
	for (;;) {
		if ((int32_t)(ticks - state.next_ms) >= 0) {
			state.next_ms += state.period_ms;
			led_toggle(&state);
		}
	}
}
