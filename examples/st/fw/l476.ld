/* SPDX-License-Identifier: GPL-2.0-or-later */
MEMORY
{
	FLASH (rx)  : ORIGIN = 0x08000000, LENGTH = 1024K
	RAM   (rwx) : ORIGIN = 0x20000000, LENGTH = 96K
}
INCLUDE common.ld
