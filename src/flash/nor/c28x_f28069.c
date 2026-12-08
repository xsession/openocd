// SPDX-License-Identifier: GPL-2.0-or-later

/*
 * Native TMS320F28069 flash driver.
 *
 * C28x is unusual in OpenOCD because one target address names one 16-bit
 * word, while image and GDB vFlash payload lengths count host bytes.  This
 * driver therefore treats bank base/offset/sector geometry as C28x word
 * addresses and write counts as byte-stream lengths containing little-endian
 * 16-bit words.  The flash memory-map intentionally uses the same word
 * addressing as TI/C2Prog C28x GDB servers.
 */

#ifdef HAVE_CONFIG_H
#include "config.h"
#endif

#include "imp.h"

#include <target/c28x.h>

#define C28X_F28069_FLASH_BASE  0x3d8000u
#define C28X_F28069_FLASH_SIZE  0x20000u /* 128 Ki words = 256 Ki host bytes */
#define C28X_F28069_SECTOR_SIZE 0x4000u  /* 16 Ki words per sector */

struct c28x_f28069_sector_desc {
	uint16_t mask;
	char name;
};

/* Flash bank sectors are ordered by increasing address: H through A. */
static const struct c28x_f28069_sector_desc c28x_f28069_sector_descs[] = {
	{ 0x80, 'H' },
	{ 0x40, 'G' },
	{ 0x20, 'F' },
	{ 0x10, 'E' },
	{ 0x08, 'D' },
	{ 0x04, 'C' },
	{ 0x02, 'B' },
	{ 0x01, 'A' },
};

FLASH_BANK_COMMAND_HANDLER(c28x_f28069_flash_bank_command)
{
	if (CMD_ARGC != 6)
		return ERROR_COMMAND_SYNTAX_ERROR;

	if (!target_to_c28x(bank->target)) {
		LOG_ERROR("c28x_f28069: bank target is not a C28x target");
		return ERROR_FAIL;
	}

	if (bank->base != C28X_F28069_FLASH_BASE || bank->size != C28X_F28069_FLASH_SIZE) {
		LOG_ERROR("c28x_f28069: expected base 0x%08x and word size 0x%08x",
			C28X_F28069_FLASH_BASE, C28X_F28069_FLASH_SIZE);
		return ERROR_FAIL;
	}

	return ERROR_OK;
}

static int c28x_f28069_probe(struct flash_bank *bank)
{
	if (bank->sectors)
		return ERROR_OK;

	bank->num_sectors = ARRAY_SIZE(c28x_f28069_sector_descs);
	bank->sectors = calloc(bank->num_sectors, sizeof(struct flash_sector));
	if (!bank->sectors) {
		bank->num_sectors = 0;
		return ERROR_FAIL;
	}

	for (unsigned int i = 0; i < bank->num_sectors; i++) {
		bank->sectors[i].offset = i * C28X_F28069_SECTOR_SIZE;
		bank->sectors[i].size = C28X_F28069_SECTOR_SIZE;
		bank->sectors[i].is_erased = -1;
		bank->sectors[i].is_protected = 0;
	}

	return ERROR_OK;
}

static int c28x_f28069_auto_probe(struct flash_bank *bank)
{
	return c28x_f28069_probe(bank);
}

static int c28x_f28069_kernel_begin(struct target *target, uint16_t *sequence)
{
	int retval;

	if (target->state != TARGET_HALTED) {
		retval = target_halt(target);
		if (retval == ERROR_OK)
			retval = target_wait_state(target, TARGET_HALTED, 3000);
		if (retval != ERROR_OK)
			return retval;
	}

	retval = c28x_f28069_kernel_start(target, sequence);
	if (retval != ERROR_OK)
		return retval;

	return c28x_f28069_kernel_execute(target, sequence,
		C28X_F28069_CMD_PING, 0, 0, 0, NULL, 0);
}

static int c28x_f28069_erase(struct flash_bank *bank, unsigned int first,
	unsigned int last)
{
	uint16_t mask = 0;
	uint16_t sequence = 0;
	int retval;

	if (first >= bank->num_sectors || last >= bank->num_sectors || first > last)
		return ERROR_FAIL;

	for (unsigned int i = first; i <= last; i++)
		mask |= c28x_f28069_sector_descs[i].mask;

	LOG_USER("c28x_f28069: erasing sector %c through %c (mask 0x%02x)",
		c28x_f28069_sector_descs[first].name,
		c28x_f28069_sector_descs[last].name, mask);

	retval = c28x_f28069_kernel_begin(bank->target, &sequence);
	if (retval != ERROR_OK)
		return retval;

	retval = c28x_f28069_kernel_execute(bank->target, &sequence,
		C28X_F28069_CMD_ERASE, 0, 0, mask, NULL, 0);
	if (retval == ERROR_OK) {
		for (unsigned int i = first; i <= last; i++)
			bank->sectors[i].is_erased = 1;
		LOG_USER("c28x_f28069: erase complete");
	}
	return retval;
}

static int c28x_f28069_write(struct flash_bank *bank, const uint8_t *buffer,
	uint32_t offset, uint32_t count)
{
	uint16_t sequence = 0;
	uint32_t written_words = 0;
	uint32_t total_words;
	int retval;

	if (!count)
		return ERROR_OK;
	if (count & 1) {
		LOG_ERROR("c28x_f28069: write count must be even because one C28x word is 16 bits");
		return ERROR_FAIL;
	}

	total_words = count / 2;
	if (offset > bank->size || total_words > bank->size - offset) {
		LOG_ERROR("c28x_f28069: write outside flash bank: word offset 0x%x words 0x%x bank size 0x%x",
			offset, total_words, bank->size);
		return ERROR_FLASH_DST_OUT_OF_BANK;
	}

	retval = c28x_f28069_kernel_begin(bank->target, &sequence);
	if (retval != ERROR_OK)
		return retval;

	while (written_words < total_words) {
		uint32_t chunk_words = total_words - written_words;
		if (chunk_words > C28X_F28069_DATA_WORDS)
			chunk_words = C28X_F28069_DATA_WORDS;

		uint32_t address = bank->base + offset + written_words;
		const uint8_t *chunk = buffer + written_words * 2;

		retval = c28x_f28069_kernel_execute(bank->target, &sequence,
			C28X_F28069_CMD_PROGRAM, address, chunk_words, 0,
			chunk, chunk_words * 2);
		if (retval != ERROR_OK)
			return retval;

		retval = c28x_f28069_kernel_execute(bank->target, &sequence,
			C28X_F28069_CMD_VERIFY, address, chunk_words, 0,
			chunk, chunk_words * 2);
		if (retval != ERROR_OK)
			return retval;

		written_words += chunk_words;
		LOG_USER("c28x_f28069: programmed and verified %" PRIu32 "/%" PRIu32 " words",
			written_words, total_words);
	}

	return ERROR_OK;
}


static int c28x_f28069_erase_check(struct flash_bank *bank)
{
	const unsigned int unit_bytes = target_addressable_unit_bytes(bank->target);
	const uint32_t sector_bytes = C28X_F28069_SECTOR_SIZE * unit_bytes;
	uint8_t *buffer = malloc(sector_bytes);
	int retval = ERROR_OK;

	if (!buffer)
		return ERROR_FAIL;

	for (unsigned int i = 0; i < bank->num_sectors; i++) {
		retval = target_read_buffer(bank->target,
			bank->base + bank->sectors[i].offset, sector_bytes, buffer);
		if (retval != ERROR_OK)
			break;

		bool erased = true;
		for (uint32_t j = 0; j < sector_bytes; j++) {
			if (buffer[j] != 0xff) {
				erased = false;
				break;
			}
		}
		bank->sectors[i].is_erased = erased;
	}

	free(buffer);
	return retval;
}

static int c28x_f28069_info(struct flash_bank *bank, struct command_invocation *cmd)
{
	command_print_sameline(cmd,
		"c28x_f28069 native JTAG flash kernel; addresses are 16-bit-word units");
	return ERROR_OK;
}

const struct flash_driver c28x_f28069_flash = {
	.name = "c28x_f28069",
	.usage = "flash bank <name> c28x_f28069 0x3d8000 0x20000 2 2 <target>",
	.commands = NULL,
	.flash_bank_command = c28x_f28069_flash_bank_command,
	.erase = c28x_f28069_erase,
	.write = c28x_f28069_write,
	.read = default_flash_read,
	.probe = c28x_f28069_probe,
	.auto_probe = c28x_f28069_auto_probe,
	.erase_check = c28x_f28069_erase_check,
	.info = c28x_f28069_info,
	.free_driver_priv = default_flash_free_driver_priv,
};
