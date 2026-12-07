// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * dsPIC30F debugging through a PICkit 4 / ICD 4 (RI4) and the Microchip
 * debug executive (DE). The protocol follows MPLAB's dsPIC30F debugger:
 *
 *  - The DE lives in executive memory at PC 0x800000. It is programmed in
 *    test mode (ICSP), keeping the user IDs at PC 0x8005c0-0x8005ff.
 *  - EnterDebugMode starts the DE; Halt, Run, SingleStep take no
 *    parameters; GetHaltStatus answers 0xaaaaaaaa when halted.
 *  - GetPC answers the PC in PC units; the PC is set by writing PCL/PCH
 *    (0x2e) with WriteRAM.
 *  - While halted the DE uses some core registers itself; their user values
 *    are saved at 0x808-0x823 (see dspic30_remap).
 *  - Program memory is read with ReadProgmemDE and written one erase panel
 *    (32 words) at a time with WriteProgmemDE, in the packed 3-byte format.
 *  - Software breakpoints are BREAK (0xda4000); the PC has advanced past
 *    BREAK when the target halts on one.
 */

#ifdef HAVE_CONFIG_H
#include "config.h"
#endif

#include "mchp_ri4_dspic30.h"
#include "mchp_ri4_native.h"
#include "image.h"
#include "target.h"

#include <helper/log.h>
#include <helper/types.h>

#include <inttypes.h>
#include <stdlib.h>
#include <string.h>

/* Executive memory: DE image, and the user IDs inside the erased range. */
#define DE_START_PC 0x800000U
#define DE_WORDS 0x300U
#define USERID_START_PC 0x8005c0U
#define USERID_WORDS 0x20U

/* dsPIC30F5011 program memory map. */
#define FLASH_END_PC 0xb000U
#define EEDATA_START_PC 0x7ffc00U
#define EEDATA_END_PC 0x800000U
#define CONFIG_START_PC 0xf80000U
#define CONFIG_END_PC 0xf8000eU
#define FICD_PC 0xf8000cU
#define FICD_BKBUG 0x8000U	/* 0: debug mode enabled, the DE can run */

#define PANEL_WORDS 32U	/* row erase size */
#define PANEL_PC (PANEL_WORDS * 2U)
#define PANEL_BYTES (PANEL_WORDS * 3U)
#define ROW_WORDS 32U	/* program row */
#define READ_CHUNK_WORDS 640U	/* MPLAB reads 20 erase rows at once */

#define SFR_SPLIM 0x20U
#define SFR_PCL 0x2eU
#define SFR_TBLPAG 0x32U
#define SFR_PSVPAG 0x34U
#define SFR_RCOUNT 0x36U
#define SFR_DCOUNT 0x38U
#define SFR_SR 0x42U
#define SFR_CORCON 0x44U
#define SFR_MODCON 0x46U
#define SFR_DISICNT 0x52U
#define SFR_INTCON1 0x80U
#define CORE_SFR_BYTES 0x54U

#define DE_SAVE_START 0x808U
#define DE_SAVE_BYTES 0x1cU

#define HALT_MAGIC 0xaaaaaaaaU

struct mchp_ri4_dspic30 {
	struct mchp_ri4_native *native;
	char *de_path;
	uint32_t de_version;
};

/* Registers the halted DE borrows, and where it keeps the user's values. */
static const struct {
	uint16_t address;
	uint16_t saved;
} dspic30_remap[] = {
	{ 0x00, 0x808 }, { 0x02, 0x80a }, { 0x04, 0x80c }, { 0x06, 0x80e },
	{ 0x08, 0x810 }, { 0x0a, 0x812 },	/* W0-W5 */
	{ 0x18, 0x814 }, { 0x1a, 0x816 },	/* W12, W13 */
	{ 0x1e, 0x818 },			/* W15 */
	{ SFR_SPLIM, 0x81a }, { SFR_TBLPAG, 0x81c }, { SFR_SR, 0x81e },
	{ 0x764, 0x820 }, { 0x762, 0x822 },	/* NVMADRU, NVMADR */
};

static const struct {
	const char *name;
	uint8_t bits;
	uint16_t address;	/* data address for SFR-backed registers */
} dspic30_regs[DSPIC30_NUM_REGS] = {
	{ "w0", 16, 0x00 }, { "w1", 16, 0x02 }, { "w2", 16, 0x04 }, { "w3", 16, 0x06 },
	{ "w4", 16, 0x08 }, { "w5", 16, 0x0a }, { "w6", 16, 0x0c }, { "w7", 16, 0x0e },
	{ "w8", 16, 0x10 }, { "w9", 16, 0x12 }, { "w10", 16, 0x14 }, { "w11", 16, 0x16 },
	{ "w12", 16, 0x18 }, { "w13", 16, 0x1a }, { "w14", 16, 0x1c }, { "w15", 16, 0x1e },
	{ "pc", 32, 0 },
	{ "sr", 16, SFR_SR },
	{ "tblpag", 16, SFR_TBLPAG },
	{ "psvpag", 16, SFR_PSVPAG },
	{ "rcount", 16, SFR_RCOUNT },
	{ "dcount", 16, SFR_DCOUNT },
	{ "corcon", 16, SFR_CORCON },
	{ "disicnt", 16, SFR_DISICNT },
	{ "splim", 16, SFR_SPLIM },
	{ "intcon1", 16, SFR_INTCON1 },
	{ "isapc", 32, 0 },
	{ "modcon", 16, SFR_MODCON },
};

const char *dspic30_reg_name(unsigned int reg)
{
	return reg < DSPIC30_NUM_REGS ? dspic30_regs[reg].name : NULL;
}

unsigned int dspic30_reg_bits(unsigned int reg)
{
	return reg < DSPIC30_NUM_REGS ? dspic30_regs[reg].bits : 0;
}

static uint32_t get_u32_le(const uint8_t *p)
{
	return p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24;
}

/* Packed program data: two words w0, w1 as lo0 mid0 hi0 hi1 lo1 mid1. */
static void dspic30_pack(const uint32_t *words, size_t count, uint8_t *out)
{
	for (size_t i = 0; i < count; i += 2) {
		uint32_t a = words[i];
		uint32_t b = i + 1 < count ? words[i + 1] : 0xffffffU;
		uint8_t *p = out + i / 2 * 6;
		p[0] = a;
		p[1] = a >> 8;
		p[2] = a >> 16;
		p[3] = b >> 16;
		p[4] = b;
		p[5] = b >> 8;
	}
}

static void dspic30_unpack(const uint8_t *in, size_t count, uint32_t *words)
{
	for (size_t i = 0; i < count; i += 2) {
		const uint8_t *p = in + i / 2 * 6;
		words[i] = p[0] | p[1] << 8 | (uint32_t)p[2] << 16;
		if (i + 1 < count)
			words[i + 1] = p[4] | p[5] << 8 | (uint32_t)p[3] << 16;
	}
}

int dspic30_create(struct mchp_ri4_dspic30 **out, struct mchp_ri4_native *native,
	const char *debug_exec_path)
{
	struct mchp_ri4_dspic30 *dspic = calloc(1, sizeof(*dspic));
	if (!dspic)
		return ERROR_FAIL;
	dspic->native = native;
	if (debug_exec_path && *debug_exec_path) {
		dspic->de_path = strdup(debug_exec_path);
		if (!dspic->de_path) {
			free(dspic);
			return ERROR_FAIL;
		}
	}
	*out = dspic;
	return ERROR_OK;
}

void dspic30_free(struct mchp_ri4_dspic30 *dspic)
{
	if (!dspic)
		return;
	free(dspic->de_path);
	free(dspic);
}

/* ---- test mode (ICSP) program memory access ---- */

static int dspic30_icsp_read(struct mchp_ri4_dspic30 *dspic, uint32_t pc,
	uint32_t *words, size_t count)
{
	/* ReadProgmem works in whole rows */
	size_t aligned = (count + ROW_WORDS - 1) / ROW_WORDS * ROW_WORDS;
	uint8_t *packed = malloc(aligned * 3);
	uint32_t *all = malloc(aligned * sizeof(*all));
	if (!packed || !all) {
		free(packed);
		free(all);
		return ERROR_FAIL;
	}
	uint32_t params[] = { pc, aligned * 3 };
	int result = mchp_ri4_native_script_upload(dspic->native, "ReadProgmem",
		params, ARRAY_SIZE(params), packed, aligned * 3);
	if (result == ERROR_OK) {
		dspic30_unpack(packed, aligned, all);
		memcpy(words, all, count * sizeof(*words));
	}
	free(all);
	free(packed);
	return result;
}

static int dspic30_icsp_write(struct mchp_ri4_dspic30 *dspic, uint32_t pc,
	const uint32_t *words, size_t count)
{
	uint8_t *packed = malloc(count * 3 + 3);
	if (!packed)
		return ERROR_FAIL;
	dspic30_pack(words, count, packed);
	uint32_t params[] = { pc, count * 3 };
	int result = mchp_ri4_native_script_download(dspic->native, "WriteProgmem",
		params, ARRAY_SIZE(params), packed, count * 3);
	free(packed);
	return result;
}

/* Build the executive memory image: DE code, unused words erased, the
 * chip's own user IDs kept. */
static int dspic30_de_image(struct mchp_ri4_dspic30 *dspic, uint32_t *words)
{
	for (size_t i = 0; i < DE_WORDS; i++)
		words[i] = 0xffffffU;

	struct image image;
	memset(&image, 0, sizeof(image));
	int result = image_open(&image, dspic->de_path, "ihex");
	if (result != ERROR_OK) {
		LOG_ERROR("dspic30: cannot open debug executive '%s'", dspic->de_path);
		return result;
	}
	size_t used = 0;
	for (unsigned int s = 0; s < image.num_sections && result == ERROR_OK; s++) {
		uint32_t size = image.sections[s].size;
		uint8_t *data = malloc(size);
		size_t got = 0;
		if (!data) {
			result = ERROR_FAIL;
			break;
		}
		result = image_read_section(&image, s, 0, size, data, &got);
		/* The DE hex is linked at PC 0; executive memory starts at 0x800000. */
		uint32_t base = image.sections[s].base_address;
		if (base < 2 * DE_START_PC)
			base += 2 * DE_START_PC;
		for (uint32_t off = 0; result == ERROR_OK && off + 4 <= got; off += 4) {
			uint32_t pc = (base + off) / 2;
			if ((base + off) % 4 || pc < DE_START_PC ||
					pc >= USERID_START_PC) {
				LOG_ERROR("dspic30: debug executive data outside executive memory "
					"(PC 0x%06" PRIx32 ")", pc);
				result = ERROR_FAIL;
				break;
			}
			words[(pc - DE_START_PC) / 2] = get_u32_le(data + off) & 0xffffffU;
			used++;
		}
		free(data);
	}
	image_close(&image);
	if (result == ERROR_OK && !used) {
		LOG_ERROR("dspic30: debug executive '%s' is empty", dspic->de_path);
		result = ERROR_FAIL;
	}
	return result;
}

static int dspic30_load_de(struct mchp_ri4_dspic30 *dspic)
{
	uint32_t *want = malloc(DE_WORDS * sizeof(*want));
	uint32_t *have = malloc(DE_WORDS * sizeof(*have));
	int result = want && have ? ERROR_OK : ERROR_FAIL;
	if (result == ERROR_OK)
		result = dspic30_de_image(dspic, want);
	if (result == ERROR_OK)
		result = mchp_ri4_native_enter_programming(dspic->native);
	if (result != ERROR_OK)
		goto done;

	result = dspic30_icsp_read(dspic, DE_START_PC, have, DE_WORDS);
	if (result != ERROR_OK)
		goto leave;
	unsigned int uid = (USERID_START_PC - DE_START_PC) / 2;
	memcpy(want + uid, have + uid, USERID_WORDS * sizeof(*want));
	if (memcmp(want, have, DE_WORDS * sizeof(*want)) == 0) {
		LOG_INFO("dspic30: debug executive already programmed");
		goto leave;
	}

	LOG_INFO("dspic30: programming the debug executive");
	uint32_t erase[] = { DE_START_PC, DE_WORDS * 3 };
	result = mchp_ri4_native_script(dspic->native, "EraseTestmemRange",
		erase, ARRAY_SIZE(erase));
	if (result == ERROR_OK)
		result = dspic30_icsp_write(dspic, DE_START_PC, want, DE_WORDS);
	if (result == ERROR_OK)
		result = dspic30_icsp_read(dspic, DE_START_PC, have, DE_WORDS);
	if (result == ERROR_OK) {
		for (size_t i = 0; i < DE_WORDS; i++) {
			if (want[i] != have[i]) {
				LOG_ERROR("dspic30: debug executive verify failed at PC 0x%06zx: "
					"0x%06" PRIx32 " != 0x%06" PRIx32,
					DE_START_PC + 2 * i, have[i], want[i]);
				result = ERROR_FAIL;
				break;
			}
		}
	}
leave:
	{
		int exit_result = mchp_ri4_native_exit_programming(dspic->native);
		if (result == ERROR_OK)
			result = exit_result;
	}
done:
	free(want);
	free(have);
	return result;
}

/* ---- debug mode ---- */

int dspic30_attach(struct mchp_ri4_dspic30 *dspic)
{
	int result = ERROR_OK;
	if (dspic->de_path)
		result = dspic30_load_de(dspic);
	else
		LOG_WARNING("dspic30: no -debug-exec given, assuming the executive is programmed");
	if (result != ERROR_OK)
		return result;
	result = mchp_ri4_native_script(dspic->native, "EnterDebugMode", NULL, 0);
	if (result != ERROR_OK) {
		LOG_ERROR("dspic30: the debug executive did not start. The flash image probably "
			"has debugging disabled (FICD BKBUG = 1) or selects another ICS pair. "
			"Program it with: mchp_ri4 program <target> app.hex verify");
		return result;
	}
	uint8_t reply[8];
	size_t length = 0;
	result = mchp_ri4_native_script_reply(dspic->native, "GetVersionDE", NULL, 0,
		reply, sizeof(reply), &length);
	if (result != ERROR_OK)
		return result;
	if (length >= 4) {
		dspic->de_version = get_u32_le(reply);
		LOG_INFO("dspic30: debug executive version 0x%08" PRIx32, dspic->de_version);
	}
	return ERROR_OK;
}

int dspic30_is_halted(struct mchp_ri4_dspic30 *dspic, bool *halted)
{
	uint8_t reply[8];
	size_t length = 0;
	int result = mchp_ri4_native_script_reply(dspic->native, "GetHaltStatus",
		NULL, 0, reply, sizeof(reply), &length);
	if (result != ERROR_OK)
		return result;
	if (length < 4)
		return ERROR_FAIL;
	*halted = get_u32_le(reply) == HALT_MAGIC;
	return ERROR_OK;
}

int dspic30_halt(struct mchp_ri4_dspic30 *dspic)
{
	return mchp_ri4_native_script(dspic->native, "Halt", NULL, 0);
}

int dspic30_run(struct mchp_ri4_dspic30 *dspic)
{
	return mchp_ri4_native_script(dspic->native, "Run", NULL, 0);
}

int dspic30_step(struct mchp_ri4_dspic30 *dspic)
{
	return mchp_ri4_native_script(dspic->native, "SingleStep", NULL, 0);
}

int dspic30_get_pc(struct mchp_ri4_dspic30 *dspic, uint32_t *pc)
{
	/* GetPC sends its 3 bytes over the data channel, not in the status */
	uint8_t reply[4] = { 0 };
	int result = mchp_ri4_native_script_upload(dspic->native, "GetPC", NULL, 0,
		reply, 3);
	if (result != ERROR_OK)
		return result;
	*pc = (reply[0] | reply[1] << 8 | (uint32_t)reply[2] << 16) & 0x7ffffeU;
	return ERROR_OK;
}

int dspic30_set_pc(struct mchp_ri4_dspic30 *dspic, uint32_t pc)
{
	uint8_t data[4] = { pc, pc >> 8, pc >> 16, 0 };
	uint32_t params[] = { SFR_PCL, sizeof(data) };
	return mchp_ri4_native_script_download(dspic->native, "WriteRAM", params,
		ARRAY_SIZE(params), data, sizeof(data));
}

static int dspic30_ram_read(struct mchp_ri4_dspic30 *dspic, uint32_t address,
	uint8_t *data, uint32_t length)
{
	uint32_t params[] = { address, length };
	return mchp_ri4_native_script_upload(dspic->native, "ReadRAM", params,
		ARRAY_SIZE(params), data, length);
}

static int dspic30_ram_write(struct mchp_ri4_dspic30 *dspic, uint32_t address,
	const uint8_t *data, uint32_t length)
{
	uint32_t params[] = { address, length };
	return mchp_ri4_native_script_download(dspic->native, "WriteRAM", params,
		ARRAY_SIZE(params), data, length);
}

static int dspic30_saved_for(uint32_t address)
{
	for (size_t i = 0; i < ARRAY_SIZE(dspic30_remap); i++)
		if (dspic30_remap[i].address == (address & ~1U))
			return dspic30_remap[i].saved + (address & 1U);
	return -1;
}

/* Data memory as the user program sees it. */
static int dspic30_data_read(struct mchp_ri4_dspic30 *dspic, uint32_t address,
	uint8_t *buffer, uint32_t length)
{
	int result = dspic30_ram_read(dspic, address, buffer, length);
	if (result != ERROR_OK)
		return result;
	bool remapped = false;
	for (uint32_t i = 0; i < length && !remapped; i++)
		remapped = dspic30_saved_for(address + i) >= 0;
	if (!remapped)
		return ERROR_OK;
	uint8_t saved[DE_SAVE_BYTES];
	result = dspic30_ram_read(dspic, DE_SAVE_START, saved, sizeof(saved));
	if (result != ERROR_OK)
		return result;
	for (uint32_t i = 0; i < length; i++) {
		int s = dspic30_saved_for(address + i);
		if (s >= 0)
			buffer[i] = saved[s - DE_SAVE_START];
	}
	return ERROR_OK;
}

static int dspic30_data_write(struct mchp_ri4_dspic30 *dspic, uint32_t address,
	const uint8_t *buffer, uint32_t length)
{
	uint32_t i = 0;
	while (i < length) {
		int s = dspic30_saved_for(address + i);
		if (s >= 0) {
			int result = dspic30_ram_write(dspic, s, buffer + i, 1);
			if (result != ERROR_OK)
				return result;
			i++;
			continue;
		}
		uint32_t run = 1;
		while (i + run < length && dspic30_saved_for(address + i + run) < 0)
			run++;
		int result = dspic30_ram_write(dspic, address + i, buffer + i, run);
		if (result != ERROR_OK)
			return result;
		i += run;
	}
	return ERROR_OK;
}

int dspic30_read_regs(struct mchp_ri4_dspic30 *dspic, uint32_t values[DSPIC30_NUM_REGS])
{
	uint8_t sfr[CORE_SFR_BYTES];
	uint8_t intcon1[2];
	uint32_t pc = 0;
	int result = dspic30_data_read(dspic, 0, sfr, sizeof(sfr));
	if (result == ERROR_OK)
		result = dspic30_ram_read(dspic, SFR_INTCON1, intcon1, sizeof(intcon1));
	if (result == ERROR_OK)
		result = dspic30_get_pc(dspic, &pc);
	if (result != ERROR_OK)
		return result;
	for (unsigned int r = 0; r < DSPIC30_NUM_REGS; r++) {
		uint16_t a = dspic30_regs[r].address;
		if (r == DSPIC30_PC)
			values[r] = DSPIC30_PROGRAM_BASE + 2 * pc;
		else if (r == DSPIC30_ISAPC)
			values[r] = pc;
		else if (r == DSPIC30_INTCON1)
			values[r] = intcon1[0] | intcon1[1] << 8;
		else
			values[r] = sfr[a] | sfr[a + 1] << 8;
	}
	return ERROR_OK;
}

int dspic30_write_reg(struct mchp_ri4_dspic30 *dspic, unsigned int reg, uint32_t value)
{
	if (reg >= DSPIC30_NUM_REGS)
		return ERROR_FAIL;
	if (reg == DSPIC30_PC) {
		if (value < DSPIC30_PROGRAM_BASE)
			return ERROR_FAIL;
		return dspic30_set_pc(dspic, (value - DSPIC30_PROGRAM_BASE) / 2);
	}
	if (reg == DSPIC30_ISAPC)
		return dspic30_set_pc(dspic, value);
	uint8_t data[2] = { value, value >> 8 };
	return dspic30_data_write(dspic, dspic30_regs[reg].address, data, sizeof(data));
}

/* ---- program memory in debug mode ---- */

/* Read words [pc, pc + 2 * count) with ReadProgmemDE: 4-word granules that
 * never cross a 64K PC boundary. */
static int dspic30_de_read_words(struct mchp_ri4_dspic30 *dspic, uint32_t pc,
	uint32_t *words, size_t count)
{
	uint32_t first = pc & ~7U;
	uint32_t end = pc + 2 * count;
	uint32_t last = (end + 7U) & ~7U;
	size_t total = (last - first) / 2;
	uint32_t *all = malloc(total * sizeof(*all));
	uint8_t *packed = malloc(READ_CHUNK_WORDS * 3);
	int result = all && packed ? ERROR_OK : ERROR_FAIL;
	for (uint32_t at = first; result == ERROR_OK && at < last;) {
		uint32_t bound = (at + 0x10000U) & ~0xffffU;
		uint32_t stop = MIN(MIN(last, bound), at + 2 * READ_CHUNK_WORDS);
		uint32_t n = (stop - at) / 2;
		uint32_t params[] = { at, n * 3 };
		result = mchp_ri4_native_script_upload(dspic->native, "ReadProgmemDE",
			params, ARRAY_SIZE(params), packed, n * 3);
		if (result == ERROR_OK)
			dspic30_unpack(packed, n, all + (at - first) / 2);
		at = stop;
	}
	if (result == ERROR_OK)
		memcpy(words, all + (pc - first) / 2, count * sizeof(*words));
	free(packed);
	free(all);
	return result;
}

static int dspic30_de_read_eedata(struct mchp_ri4_dspic30 *dspic, uint32_t pc,
	uint32_t *words, size_t count)
{
	uint8_t *data = malloc(count * 2);
	if (!data)
		return ERROR_FAIL;
	uint32_t params[] = { pc, count * 2 };
	int result = mchp_ri4_native_script_upload(dspic->native, "ReadEEDataDE",
		params, ARRAY_SIZE(params), data, count * 2);
	for (size_t i = 0; result == ERROR_OK && i < count; i++)
		words[i] = data[2 * i] | data[2 * i + 1] << 8;
	free(data);
	return result;
}

/* Rewrite one erase panel with WriteProgmemDE. */
static int dspic30_de_write_panel(struct mchp_ri4_dspic30 *dspic, uint32_t panel_pc,
	const uint32_t *words)
{
	uint8_t packed[PANEL_BYTES];
	dspic30_pack(words, PANEL_WORDS, packed);
	uint32_t params[] = { panel_pc };
	return mchp_ri4_native_script_download(dspic->native, "WriteProgmemDE",
		params, ARRAY_SIZE(params), packed, sizeof(packed));
}

int dspic30_read_word(struct mchp_ri4_dspic30 *dspic, uint32_t pc, uint32_t *word)
{
	return dspic30_de_read_words(dspic, pc & ~1U, word, 1);
}

int dspic30_write_word(struct mchp_ri4_dspic30 *dspic, uint32_t pc, uint32_t word)
{
	uint8_t bytes[4] = { word, word >> 8, word >> 16, 0 };
	return dspic30_write(dspic, DSPIC30_PROGRAM_BASE + 2 * (pc & ~1U), bytes, 4);
}

static int dspic30_program_read(struct mchp_ri4_dspic30 *dspic, uint32_t address,
	uint8_t *buffer, uint32_t length)
{
	uint32_t offset = address - DSPIC30_PROGRAM_BASE;
	uint32_t first_pc = offset / 4 * 2;
	size_t count = (offset % 4 + length + 3) / 4;
	uint32_t end_pc = first_pc + 2 * count;
	uint32_t *words = malloc(count * sizeof(*words));
	if (!words)
		return ERROR_FAIL;
	int result;
	if (end_pc <= FLASH_END_PC)
		result = dspic30_de_read_words(dspic, first_pc, words, count);
	else if (first_pc >= EEDATA_START_PC && end_pc <= EEDATA_END_PC)
		result = dspic30_de_read_eedata(dspic, first_pc, words, count);
	else
		result = ERROR_TARGET_RESOURCE_NOT_AVAILABLE;
	if (result == ERROR_OK) {
		for (uint32_t i = 0; i < length; i++) {
			uint32_t at = offset % 4 + i;
			uint32_t w = words[at / 4];
			buffer[i] = at % 4 == 3 ? 0 : (uint8_t)(w >> (8 * (at % 4)));
		}
	}
	free(words);
	return result;
}

static int dspic30_program_write(struct mchp_ri4_dspic30 *dspic, uint32_t address,
	const uint8_t *buffer, uint32_t length)
{
	uint32_t offset = address - DSPIC30_PROGRAM_BASE;
	uint32_t end_pc = (offset + length + 3) / 4 * 2;
	uint32_t first_pc = offset / 4 * 2;
	if (first_pc >= CONFIG_START_PC) {
		LOG_WARNING("dspic30: configuration words are not written in debug mode "
			"(use mchp_ri4 program), skipped PC 0x%06" PRIx32, first_pc);
		return ERROR_OK;
	}
	if (end_pc > FLASH_END_PC) {
		LOG_ERROR("dspic30: write outside program flash at PC 0x%06" PRIx32, first_pc);
		return ERROR_TARGET_RESOURCE_NOT_AVAILABLE;
	}
	uint32_t words[PANEL_WORDS];
	for (uint32_t panel = first_pc & ~(PANEL_PC - 1); panel < end_pc; panel += PANEL_PC) {
		int result = dspic30_de_read_words(dspic, panel, words, PANEL_WORDS);
		if (result != ERROR_OK)
			return result;
		bool changed = false;
		for (uint32_t w = 0; w < PANEL_WORDS; w++) {
			uint32_t word_offset = 2 * panel + 4 * w;	/* bus offset of the word */
			for (unsigned int b = 0; b < 3; b++) {
				uint32_t at = word_offset + b;
				if (at < offset || at >= offset + length)
					continue;
				uint8_t value = buffer[at - offset];
				uint32_t updated = (words[w] & ~(0xffU << (8 * b))) |
					(uint32_t)value << (8 * b);
				if (updated != words[w]) {
					words[w] = updated;
					changed = true;
				}
			}
		}
		if (changed) {
			result = dspic30_de_write_panel(dspic, panel, words);
			if (result != ERROR_OK)
				return result;
		}
	}
	return ERROR_OK;
}

int dspic30_read(struct mchp_ri4_dspic30 *dspic, uint32_t address,
	uint8_t *buffer, uint32_t length)
{
	if (!length)
		return ERROR_OK;
	if (address + (uint64_t)length <= 0x10000U)
		return dspic30_data_read(dspic, address, buffer, length);
	if (address >= DSPIC30_PROGRAM_BASE)
		return dspic30_program_read(dspic, address, buffer, length);
	return ERROR_TARGET_RESOURCE_NOT_AVAILABLE;
}

int dspic30_write(struct mchp_ri4_dspic30 *dspic, uint32_t address,
	const uint8_t *buffer, uint32_t length)
{
	if (!length)
		return ERROR_OK;
	if (address + (uint64_t)length <= 0x10000U)
		return dspic30_data_write(dspic, address, buffer, length);
	if (address >= DSPIC30_PROGRAM_BASE)
		return dspic30_program_write(dspic, address, buffer, length);
	return ERROR_TARGET_RESOURCE_NOT_AVAILABLE;
}

/* ---- whole-image programming in test mode ---- */

struct dspic30_region {
	uint32_t start_pc;
	uint32_t end_pc;
	uint32_t *words;
	bool *used;
};

static bool dspic30_region_put(struct dspic30_region *r, uint32_t pc, uint32_t word)
{
	if (pc < r->start_pc || pc >= r->end_pc)
		return false;
	size_t i = (pc - r->start_pc) / 2;
	r->words[i] = word;
	r->used[i] = true;
	return true;
}

static int dspic30_region_alloc(struct dspic30_region *r, uint32_t start, uint32_t end,
	uint32_t blank)
{
	size_t n = (end - start) / 2;
	r->start_pc = start;
	r->end_pc = end;
	r->words = malloc(n * sizeof(*r->words));
	r->used = calloc(n, sizeof(*r->used));
	if (!r->words || !r->used)
		return ERROR_FAIL;
	for (size_t i = 0; i < n; i++)
		r->words[i] = blank;
	return ERROR_OK;
}

static void dspic30_region_free(struct dspic30_region *r)
{
	free(r->words);
	free(r->used);
}

static int dspic30_program_flash(struct mchp_ri4_dspic30 *dspic,
	struct dspic30_region *flash, bool verify)
{
	size_t rows = (flash->end_pc - flash->start_pc) / 2 / ROW_WORDS;
	for (size_t row = 0; row < rows;) {
		bool any = false;
		for (size_t i = 0; i < ROW_WORDS && !any; i++)
			any = flash->used[row * ROW_WORDS + i];
		if (!any) {
			row++;
			continue;
		}
		/* a run of rows that hold data, at most 16 rows per transfer */
		size_t first = row;
		while (row < rows && row - first < 16) {
			bool used = false;
			for (size_t i = 0; i < ROW_WORDS && !used; i++)
				used = flash->used[row * ROW_WORDS + i];
			if (!used)
				break;
			row++;
		}
		uint32_t pc = flash->start_pc + first * ROW_WORDS * 2;
		size_t count = (row - first) * ROW_WORDS;
		const uint32_t *words = flash->words + first * ROW_WORDS;
		LOG_DEBUG("dspic30: program PC 0x%06" PRIx32 ", %zu words", pc, count);
		int result = dspic30_icsp_write(dspic, pc, words, count);
		if (result != ERROR_OK)
			return result;
		if (verify) {
			uint32_t *check = malloc(count * sizeof(*check));
			if (!check)
				return ERROR_FAIL;
			result = dspic30_icsp_read(dspic, pc, check, count);
			for (size_t i = 0; result == ERROR_OK && i < count; i++) {
				if (check[i] != words[i]) {
					LOG_ERROR("dspic30: verify failed at PC 0x%06zx: 0x%06" PRIx32
						" != 0x%06" PRIx32, pc + 2 * i, check[i], words[i]);
					result = ERROR_FAIL;
				}
			}
			free(check);
			if (result != ERROR_OK)
				return result;
		}
	}
	return ERROR_OK;
}

static int dspic30_program_words16(struct mchp_ri4_dspic30 *dspic, const char *script,
	const char *readback, struct dspic30_region *r, bool verify, bool masked)
{
	size_t n = (r->end_pc - r->start_pc) / 2;
	size_t first = 0;
	while (first < n && !r->used[first])
		first++;
	if (first == n)
		return ERROR_OK;
	size_t last = n;
	while (!r->used[last - 1])
		last--;
	size_t count = last - first;
	uint32_t pc = r->start_pc + 2 * first;
	uint8_t *data = malloc(count * 2);
	uint8_t *check = malloc(count * 2);
	if (!data || !check) {
		free(data);
		free(check);
		return ERROR_FAIL;
	}
	for (size_t i = 0; i < count; i++) {
		data[2 * i] = r->words[first + i];
		data[2 * i + 1] = r->words[first + i] >> 8;
	}
	uint32_t params[] = { pc, count * 2 };
	int result = mchp_ri4_native_script_download(dspic->native, script, params,
		ARRAY_SIZE(params), data, count * 2);
	if (result == ERROR_OK && verify && readback) {
		result = mchp_ri4_native_script_upload(dspic->native, readback, params,
			ARRAY_SIZE(params), check, count * 2);
		/* configuration: unimplemented bits read 0, so accept a read-back
		 * whose 1 bits are a subset of the written word */
		for (size_t i = 0; result == ERROR_OK && i < count * 2; i++) {
			bool bad = masked ? (check[i] & ~data[i]) != 0 : check[i] != data[i];
			if (bad) {
				LOG_ERROR("dspic30: %s verify failed at PC 0x%06" PRIx32
					": wrote 0x%04x, read 0x%04x", script, pc + (uint32_t)(i & ~1U),
					data[i & ~1U] | data[i | 1U] << 8, check[i & ~1U] | check[i | 1U] << 8);
				result = ERROR_FAIL;
			}
		}
	}
	free(data);
	free(check);
	return result;
}

int dspic30_program_image(struct mchp_ri4_dspic30 *dspic, struct image *image,
	bool verify)
{
	struct dspic30_region flash = { 0 }, eedata = { 0 }, config = { 0 };
	int result = dspic30_region_alloc(&flash, 0, FLASH_END_PC, 0xffffffU);
	if (result == ERROR_OK)
		result = dspic30_region_alloc(&eedata, EEDATA_START_PC, EEDATA_END_PC, 0xffffU);
	if (result == ERROR_OK)
		result = dspic30_region_alloc(&config, CONFIG_START_PC, CONFIG_END_PC, 0xffffU);

	for (unsigned int s = 0; result == ERROR_OK && s < image->num_sections; s++) {
		uint32_t size = image->sections[s].size;
		uint32_t base = image->sections[s].base_address;
		uint8_t *data = malloc(size);
		size_t got = 0;
		if (!data) {
			result = ERROR_FAIL;
			break;
		}
		result = image_read_section(image, s, 0, size, data, &got);
		if (result == ERROR_OK && (base % 4 || got % 4)) {
			LOG_ERROR("dspic30: image section at 0x%08" PRIx32 " is not word aligned "
				"(expected an XC16 .hex: 4 bytes per word at 2 * PC)", base);
			result = ERROR_FAIL;
		}
		for (uint32_t off = 0; result == ERROR_OK && off < got; off += 4) {
			uint32_t pc = (base + off) / 2;
			uint32_t word = get_u32_le(data + off) & 0xffffffU;
			if (!dspic30_region_put(&flash, pc, word) &&
					!dspic30_region_put(&eedata, pc, word & 0xffffU) &&
					!dspic30_region_put(&config, pc, word & 0xffffU)) {
				LOG_ERROR("dspic30: image word at PC 0x%06" PRIx32
					" is outside flash, EEPROM and configuration", pc);
				result = ERROR_FAIL;
			}
		}
		free(data);
	}
	if (result != ERROR_OK)
		goto done;

	/* As MPLAB does for a debug session: clear BKBUG so that the debug
	 * executive takes over the part; without it the DE never answers. */
	if (!config.used[(FICD_PC - CONFIG_START_PC) / 2])
		dspic30_region_put(&config, FICD_PC, 0xffffU);
	config.words[(FICD_PC - CONFIG_START_PC) / 2] &= ~FICD_BKBUG;
	LOG_INFO("dspic30: FICD 0x%04" PRIx32 " (BKBUG cleared for debugging)",
		config.words[(FICD_PC - CONFIG_START_PC) / 2]);

	result = mchp_ri4_native_enter_programming(dspic->native);
	if (result != ERROR_OK)
		goto done;
	LOG_INFO("dspic30: erasing the chip");
	uint32_t codeguard = 0;
	result = mchp_ri4_native_script(dspic->native, "EraseChip", &codeguard, 1);
	if (result == ERROR_OK) {
		LOG_INFO("dspic30: programming flash");
		result = dspic30_program_flash(dspic, &flash, verify);
	}
	if (result == ERROR_OK)
		result = dspic30_program_words16(dspic, "WriteDataEEmem", "ReadDataEEmem",
			&eedata, verify, false);
	if (result == ERROR_OK)
		result = dspic30_program_words16(dspic, "WriteConfigmem", "ReadConfigmem",
			&config, verify, true);
	int exit_result = mchp_ri4_native_exit_programming(dspic->native);
	if (result == ERROR_OK)
		result = exit_result;
	if (result == ERROR_OK)
		LOG_INFO("dspic30: image programmed%s", verify ? " and verified" : "");
done:
	dspic30_region_free(&flash);
	dspic30_region_free(&eedata);
	dspic30_region_free(&config);
	return result;
}
