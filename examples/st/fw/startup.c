/* SPDX-License-Identifier: GPL-2.0-or-later */
/* Minimal Cortex-M startup for the NUCLEO debug demo (no libc, no CMSIS). */
#include <stdint.h>

extern uint32_t _sidata, _sdata, _edata, _sbss, _ebss, _estack;
int main(void);
void SysTick_Handler(void);

void Reset_Handler(void)
{
	uint32_t *src = &_sidata, *dst = &_sdata;
	while (dst < &_edata)
		*dst++ = *src++;
	for (dst = &_sbss; dst < &_ebss; )
		*dst++ = 0;
	main();
	for (;;)
		;
}

void Default_Handler(void)
{
	for (;;)
		;
}

void HardFault_Handler(void) __attribute__((weak, alias("Default_Handler")));

__attribute__((section(".isr_vector"), used))
void (* const vectors[16])(void) = {
	(void (*)(void))&_estack,
	Reset_Handler,
	Default_Handler,	/* NMI */
	HardFault_Handler,
	Default_Handler, Default_Handler, Default_Handler, /* MemManage, BusFault, UsageFault (M4) */
	0, 0, 0, 0,
	Default_Handler,	/* SVCall */
	Default_Handler,	/* DebugMon */
	0,
	Default_Handler,	/* PendSV */
	SysTick_Handler,
};
