/*
 * JTAG-controlled flash programming kernel for TI TMS320F28069.
 *
 * This is derived from Texas Instruments' C2000Ware serial flash kernel
 * examples, with the SCI transport replaced by a small memory mailbox that is
 * controlled through OpenOCD/JTAG.  It uses TI's software flash API library
 * linked into zero-wait-state SARAM, as recommended by the F2806x flash API
 * documentation.
 *
 * Copyright (c) 2009-2024 Texas Instruments Incorporated
 * Copyright (c) 2026 OpenOCD contributors
 *
 * Redistribution and use in source and binary forms, with or without
 * modification, are permitted provided that the following conditions are met:
 *
 * 1. Redistributions of source code must retain the above copyright notice.
 * 2. Redistributions in binary form must reproduce the above copyright notice.
 * 3. Neither the name of Texas Instruments nor the names of its contributors
 *    may be used to endorse or promote products derived from this software
 *    without specific prior written permission.
 *
 * THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
 * AND ANY EXPRESS OR IMPLIED WARRANTIES ARE DISCLAIMED.
 */

#include <stddef.h>
#include "F2806x_Device.h"
#include "F2806x_Examples.h"
#include "Flash2806x_API_Library.h"

/* The launchxl-f28069m uses a 10 MHz oscillator.  PLL x18 followed by /2
 * gives a 90 MHz SYSCLKOUT.  CPU_RATE must match before the flash API uses
 * SCALE_FACTOR for its timing loops. */
#define DSP28_PLLCR  18
#define DSP28_DIVSEL 2
#define CPU_RATE     11.111L

#define MAILBOX_BASE       0x10000u
#define MAILBOX_MAGIC      0xa55au
#define MAILBOX_VERSION    1u
#define MAILBOX_DATA_WORDS 0x1000u

#define MB_MAGIC      (*(volatile Uint16 *)(MAILBOX_BASE + 0x0u))
#define MB_VERSION    (*(volatile Uint16 *)(MAILBOX_BASE + 0x1u))
#define MB_COMMAND    (*(volatile Uint16 *)(MAILBOX_BASE + 0x2u))
#define MB_STATE      (*(volatile Uint16 *)(MAILBOX_BASE + 0x3u))
#define MB_RESULT     (*(volatile Uint16 *)(MAILBOX_BASE + 0x4u))
#define MB_ADDR_LO    (*(volatile Uint16 *)(MAILBOX_BASE + 0x5u))
#define MB_ADDR_HI    (*(volatile Uint16 *)(MAILBOX_BASE + 0x6u))
#define MB_LENGTH_LO  (*(volatile Uint16 *)(MAILBOX_BASE + 0x7u))
#define MB_LENGTH_HI  (*(volatile Uint16 *)(MAILBOX_BASE + 0x8u))
#define MB_AUX        (*(volatile Uint16 *)(MAILBOX_BASE + 0x9u))
#define MB_FAIL_LO    (*(volatile Uint16 *)(MAILBOX_BASE + 0xau))
#define MB_FAIL_HI    (*(volatile Uint16 *)(MAILBOX_BASE + 0xbu))
#define MB_EXPECTED   (*(volatile Uint16 *)(MAILBOX_BASE + 0xcu))
#define MB_ACTUAL     (*(volatile Uint16 *)(MAILBOX_BASE + 0xdu))
#define MB_SEQUENCE   (*(volatile Uint16 *)(MAILBOX_BASE + 0xeu))
#define MB_DATA       ((volatile Uint16 *)(MAILBOX_BASE + 0x10u))

#define CMD_ERASE   1u
#define CMD_PROGRAM 2u
#define CMD_VERIFY  3u
#define CMD_PING    0x10u

#define STATE_READY 0u
#define STATE_BUSY  1u
#define STATE_DONE  2u
#define STATE_ERROR 3u

#define RESULT_BAD_COMMAND 0x0cu

static Uint16 kernel_sequence;
static FLASH_ST flash_status;

static Uint32 mailbox_addr32(void)
{
	return ((Uint32)MB_ADDR_HI << 16) | MB_ADDR_LO;
}

static Uint32 mailbox_length32(void)
{
	return ((Uint32)MB_LENGTH_HI << 16) | MB_LENGTH_LO;
}

static void report_status(Uint16 result)
{
	MB_RESULT = result;
	MB_FAIL_LO = (Uint16)flash_status.FirstFailAddr;
	MB_FAIL_HI = (Uint16)(flash_status.FirstFailAddr >> 16);
	MB_EXPECTED = flash_status.ExpectedData;
	MB_ACTUAL = flash_status.ActualData;
	MB_SEQUENCE = ++kernel_sequence;
	MB_STATE = result == 0 ? STATE_DONE : STATE_ERROR;
	asm(" ESTOP0");
}

int main(void)
{
	DisableDog();
	IntOsc1Sel();
	InitPll(DSP28_PLLCR, DSP28_DIVSEL);
	DELAY_US(100);
	CsmUnlock();

	EALLOW;
	Flash_CPUScaleFactor = SCALE_FACTOR;
	Flash_CallbackPtr = NULL;
	EDIS;

	kernel_sequence = 0;
	MB_MAGIC = MAILBOX_MAGIC;
	MB_VERSION = MAILBOX_VERSION;
	MB_COMMAND = 0;
	MB_RESULT = 0;
	MB_SEQUENCE = 0;
	MB_STATE = STATE_READY;
	asm(" ESTOP0");

	for (;;) {
		Uint16 command = MB_COMMAND;
		Uint32 address;
		Uint32 length;
		Uint16 result = RESULT_BAD_COMMAND;

		if (!command)
			continue;
		MB_STATE = STATE_BUSY;
		address = mailbox_addr32();
		length = mailbox_length32();

		if (command == CMD_PING) {
			result = 0;
		} else if (command == CMD_ERASE) {
			result = Flash_Erase(MB_AUX, &flash_status);
		} else if (command == CMD_PROGRAM) {
			if (length >= 1 && length <= MAILBOX_DATA_WORDS)
				result = Flash_Program((Uint16 *)address, (Uint16 *)MB_DATA,
						       length, &flash_status);
		} else if (command == CMD_VERIFY) {
			if (length >= 1 && length <= MAILBOX_DATA_WORDS)
				result = Flash_Verify((Uint16 *)address, (Uint16 *)MB_DATA,
						      length, &flash_status);
		}

		MB_COMMAND = 0;
		report_status(result);
	}
}
