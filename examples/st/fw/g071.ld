/* SPDX-License-Identifier: GPL-2.0-or-later */
MEMORY
{
	FLASH (rx)  : ORIGIN = 0x08000000, LENGTH = 128K
	RAM   (rwx) : ORIGIN = 0x20000000, LENGTH = 36K
}
INCLUDE common.ld
