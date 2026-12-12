// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * dsPIC30F and dsPIC33F debugging through a PICkit 4 / ICD 4 (RI4) and the
 * Microchip debug executive (DE). The protocol follows MPLAB's dsPIC30F and
 * dsPIC33FJ debuggers (Debugger33FJ, Programmer30F, Programmer33FJ); the two
 * families differ only in the parameters of struct dspic_family:
 *
 *  - The DE lives in executive memory at PC 0x800000. It is programmed in
 *    test mode (ICSP), keeping whatever else that range holds (the user IDs
 *    at PC 0x8005c0-0x8005ff on dsPIC30F).
 *  - EnterDebugMode starts the DE; Halt, Run, SingleStep take no
 *    parameters; GetHaltStatus answers 0xaaaaaaaa when halted.
 *  - GetPC answers the PC in PC units; the PC is set by writing PCL/PCH
 *    (0x2e) with WriteRAM.
 *  - While halted the DE uses some core registers itself; their user values
 *    are saved from 0x808 on (see the remap tables).
 *  - Program memory is read with ReadProgmemDE and written one erase panel
 *    (32 words on dsPIC30F, 512 on dsPIC33F) at a time with WriteProgmemDE,
 *    in the packed 3-byte format.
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

/* Executive memory: the DE is linked at PC 0 and loaded here. */
#define DE_START_PC 0x800000U
#define CONFIG_START_PC 0xf80000U
#define READ_CHUNK_WORDS 640U	/* ReadProgmemDE words per transfer */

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
#define DE_SAVE_MAX 0x40U

#define HALT_MAGIC 0xaaaaaaaaU

/* Registers the halted DE borrows, and where it keeps the user's values
 * (the <remap> entries of the DE's descriptor in MPLAB's tool mediator). */
struct dspic_remap {
	uint16_t address;
	uint16_t saved;
};

#define DSPIC_REMAP_COMMON \
	{ 0x00, 0x808 }, { 0x02, 0x80a }, { 0x04, 0x80c }, { 0x06, 0x80e }, \
	{ 0x08, 0x810 }, { 0x0a, 0x812 },	/* W0-W5 */ \
	{ 0x18, 0x814 }, { 0x1a, 0x816 },	/* W12, W13 */ \
	{ 0x1e, 0x818 },			/* W15 */ \
	{ SFR_SPLIM, 0x81a }, { SFR_TBLPAG, 0x81c }, { SFR_SR, 0x81e }, \
	{ 0x764, 0x820 }, { 0x762, 0x822 }	/* NVMADRU, NVMADR */

static const struct dspic_remap dspic30_remap[] = { DSPIC_REMAP_COMMON };
static const struct dspic_remap dspic33f_remap[] = {
	DSPIC_REMAP_COMMON,
	{ 0x742, 0x83c },	/* OSCCON */
};

/* What differs between the families. PCs are in PC units (2 per word). */
struct dspic_family {
	const char *name;		/* log prefix */
	uint32_t de_words;		/* executive memory range erased and rewritten */
	uint32_t eedata_start_pc;	/* data EEPROM, empty range if none */
	uint32_t eedata_end_pc;
	uint32_t config_end_pc;		/* configuration words from CONFIG_START_PC */
	uint32_t ficd_pc;
	uint32_t ficd_bkbug;		/* 0: debug mode enabled, the DE can run */
	uint32_t panel_words;		/* row erase size: the unit of WriteProgmemDE */
	uint32_t row_words;		/* program row of WriteProgmem */
	const struct dspic_remap *remap;
	size_t remap_count;
};

static const struct dspic_family dspic30_family = {
	.name = "dspic30",
	.de_words = 0x300,		/* RIDE_02: 0x900 bytes */
	.eedata_start_pc = 0x7ffc00,
	.eedata_end_pc = 0x800000,
	.config_end_pc = 0xf8000e,
	.ficd_pc = 0xf8000c,
	.ficd_bkbug = 0x8000,
	.panel_words = 32,
	.row_words = 32,
	.remap = dspic30_remap,
	.remap_count = ARRAY_SIZE(dspic30_remap),
};

static const struct dspic_family dspic33f_family = {
	.name = "dspic33f",
	.de_words = 0x400,		/* PK3DE_01_A: 0xb00 bytes, two erase pages */
	.config_end_pc = 0xf80010,
	.ficd_pc = 0xf8000e,
	.ficd_bkbug = 0x80,
	.panel_words = 512,
	.row_words = 64,
	.remap = dspic33f_remap,
	.remap_count = ARRAY_SIZE(dspic33f_remap),
};

struct mchp_ri4_dspic30 {
	struct mchp_ri4_native *native;
	const struct dspic_family *family;
	uint32_t flash_end_pc;
	char *de_path;
	uint32_t de_version;
};

bool dspic_is_supported(const char *processor)
{
	return processor && (strncasecmp(processor, "dsPIC30F", 8) == 0 ||
		strncasecmp(processor, "dsPIC33FJ", 9) == 0);
}

/* End of program flash in PC units. dsPIC33FJ parts name their flash in KB
 * (dsPIC33FJ128MC802: 128 KB, 3 bytes per word, rounded up to an erase page:
 * PC 0x15800). dsPIC30F names do not; the parts tested are listed. */
static uint32_t dspic_flash_end(const char *processor, const struct dspic_family *family)
{
	if (strncasecmp(processor, "dsPIC33FJ", 9) == 0) {
		unsigned long kb = strtoul(processor + 9, NULL, 10);
		if (kb) {
			uint32_t words = kb * 1024 / 3;
			words = (words + family->panel_words - 1) / family->panel_words *
				family->panel_words;
			return 2 * words;
		}
	}
	return 0xb000;	/* dsPIC30F5011 */
}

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
	const char *processor, const char *debug_exec_path)
{
	if (!dspic_is_supported(processor))
		return ERROR_FAIL;
	struct mchp_ri4_dspic30 *dspic = calloc(1, sizeof(*dspic));
	if (!dspic)
		return ERROR_FAIL;
	dspic->native = native;
	dspic->family = strncasecmp(processor, "dsPIC33F", 8) == 0 ?
		&dspic33f_family : &dspic30_family;
	dspic->flash_end_pc = dspic_flash_end(processor, dspic->family);
	LOG_DEBUG("%s: %s, program flash up to PC 0x%06" PRIx32, dspic->family->name,
		processor, dspic->flash_end_pc);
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
	size_t row = dspic->family->row_words;
	size_t aligned = (count + row - 1) / row * row;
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
static int dspic30_de_image(struct mchp_ri4_dspic30 *dspic, uint32_t *words, bool *used_word)
{
	const uint32_t de_words = dspic->family->de_words;
	for (size_t i = 0; i < de_words; i++) {
		words[i] = 0xffffffU;
		used_word[i] = false;
	}

	struct image image;
	memset(&image, 0, sizeof(image));
	int result = image_open(&image, dspic->de_path, "ihex");
	if (result != ERROR_OK) {
		LOG_ERROR("%s: cannot open debug executive '%s'", dspic->family->name, dspic->de_path);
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
					pc >= DE_START_PC + 2 * de_words) {
				LOG_ERROR("%s: debug executive data outside executive memory "
					"(PC 0x%06" PRIx32 ")", dspic->family->name, pc);
				result = ERROR_FAIL;
				break;
			}
			words[(pc - DE_START_PC) / 2] = get_u32_le(data + off) & 0xffffffU;
			used_word[(pc - DE_START_PC) / 2] = true;
			used++;
		}
		free(data);
	}
	image_close(&image);
	if (result == ERROR_OK && !used) {
		LOG_ERROR("%s: debug executive '%s' is empty", dspic->family->name, dspic->de_path);
		result = ERROR_FAIL;
	}
	return result;
}

static int dspic30_load_de(struct mchp_ri4_dspic30 *dspic)
{
	const char *name = dspic->family->name;
	const uint32_t de_words = dspic->family->de_words;
	uint32_t *want = malloc(de_words * sizeof(*want));
	uint32_t *have = malloc(de_words * sizeof(*have));
	bool *used = malloc(de_words * sizeof(*used));
	int result = want && have && used ? ERROR_OK : ERROR_FAIL;
	if (result == ERROR_OK)
		result = dspic30_de_image(dspic, want, used);
	if (result == ERROR_OK)
		result = mchp_ri4_native_enter_programming(dspic->native);
	if (result != ERROR_OK)
		goto done;

	result = dspic30_icsp_read(dspic, DE_START_PC, have, de_words);
	if (result != ERROR_OK)
		goto leave;
	/* keep what the range holds besides the DE (user IDs on dsPIC30F) */
	for (size_t i = 0; i < de_words; i++)
		if (!used[i])
			want[i] = have[i];
	if (memcmp(want, have, de_words * sizeof(*want)) == 0) {
		LOG_INFO("%s: debug executive already programmed", name);
		goto leave;
	}

	LOG_INFO("%s: programming the debug executive", name);
	uint32_t erase[] = { DE_START_PC, de_words * 3 };
	result = mchp_ri4_native_script(dspic->native, "EraseTestmemRange",
		erase, ARRAY_SIZE(erase));
	if (result == ERROR_OK)
		result = dspic30_icsp_write(dspic, DE_START_PC, want, de_words);
	if (result == ERROR_OK)
		result = dspic30_icsp_read(dspic, DE_START_PC, have, de_words);
	if (result == ERROR_OK) {
		for (size_t i = 0; i < de_words; i++) {
			if (want[i] != have[i]) {
				LOG_ERROR("%s: debug executive verify failed at PC 0x%06zx: "
					"0x%06" PRIx32 " != 0x%06" PRIx32,
					name, DE_START_PC + 2 * i, have[i], want[i]);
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
	free(used);
	return result;
}

/* ---- debug mode ---- */

int dspic30_attach(struct mchp_ri4_dspic30 *dspic)
{
	int result = ERROR_OK;
	if (dspic->de_path)
		result = dspic30_load_de(dspic);
	else
		LOG_WARNING("%s: no -debug-exec given, assuming the executive is programmed",
			dspic->family->name);
	if (result != ERROR_OK)
		return result;
	result = mchp_ri4_native_script(dspic->native, "EnterDebugMode", NULL, 0);
	if (result != ERROR_OK) {
		LOG_ERROR("%s: the debug executive did not start. The flash image probably "
			"has debugging disabled (FICD BKBUG = 1) or selects another ICS pair. "
			"Program it with: mchp_ri4 program <target> app.hex verify",
			dspic->family->name);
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
		LOG_INFO("%s: debug executive version 0x%08" PRIx32, dspic->family->name,
			dspic->de_version);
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
	LOG_DEBUG("%s: halt status 0x%08" PRIx32, dspic->family->name, get_u32_le(reply));
	return ERROR_OK;
}

/* Halt and SingleStep return before the CPU is back in the executive; until
 * GetHaltStatus says so, the dsPIC33F DE answers no other command (a GetPC
 * right after SingleStep stalls the probe). MPLAB polls the same way. */
static int dspic30_wait_halted(struct mchp_ri4_dspic30 *dspic, const char *what)
{
	for (unsigned int tries = 0; tries < 200; tries++) {
		bool halted = false;
		int result = dspic30_is_halted(dspic, &halted);
		if (result != ERROR_OK)
			return result;
		if (halted)
			return ERROR_OK;
		alive_sleep(5);
	}
	LOG_ERROR("%s: the CPU did not stop after %s", dspic->family->name, what);
	return ERROR_TARGET_TIMEOUT;
}

int dspic30_halt(struct mchp_ri4_dspic30 *dspic)
{
	int result = mchp_ri4_native_script(dspic->native, "Halt", NULL, 0);
	return result == ERROR_OK ? dspic30_wait_halted(dspic, "Halt") : result;
}

int dspic30_run(struct mchp_ri4_dspic30 *dspic)
{
	return mchp_ri4_native_script(dspic->native, "Run", NULL, 0);
}

int dspic30_step(struct mchp_ri4_dspic30 *dspic)
{
	int result = mchp_ri4_native_script(dspic->native, "SingleStep", NULL, 0);
	if (result != ERROR_OK)
		return result;
	/* The DE answers over PGC/PGD in software: after a step it needs time
	 * to get back to its command loop, the longer the slower the CPU clock
	 * (a dsPIC33F on FRC runs at 3.7 MIPS). A command sent before that
	 * desynchronises the link and hangs the probe; GetHaltStatus does not
	 * ask the DE, so it cannot tell. */
	alive_sleep(20);
	return dspic30_wait_halted(dspic, "SingleStep");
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

static int dspic30_saved_for(const struct mchp_ri4_dspic30 *dspic, uint32_t address)
{
	const struct dspic_family *f = dspic->family;
	for (size_t i = 0; i < f->remap_count; i++)
		if (f->remap[i].address == (address & ~1U))
			return f->remap[i].saved + (address & 1U);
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
		remapped = dspic30_saved_for(dspic, address + i) >= 0;
	if (!remapped)
		return ERROR_OK;
	uint8_t saved[DE_SAVE_MAX];
	result = dspic30_ram_read(dspic, DE_SAVE_START, saved, sizeof(saved));
	if (result != ERROR_OK)
		return result;
	for (uint32_t i = 0; i < length; i++) {
		int s = dspic30_saved_for(dspic, address + i);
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
		int s = dspic30_saved_for(dspic, address + i);
		if (s >= 0) {
			int result = dspic30_ram_write(dspic, s, buffer + i, 1);
			if (result != ERROR_OK)
				return result;
			i++;
			continue;
		}
		uint32_t run = 1;
		while (i + run < length && dspic30_saved_for(dspic, address + i + run) < 0)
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
	const uint32_t panel_words = dspic->family->panel_words;
	uint8_t *packed = malloc(panel_words * 3);
	if (!packed)
		return ERROR_FAIL;
	dspic30_pack(words, panel_words, packed);
	uint32_t params[] = { panel_pc };
	int result = mchp_ri4_native_script_download(dspic->native, "WriteProgmemDE",
		params, ARRAY_SIZE(params), packed, panel_words * 3);
	free(packed);
	return result;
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
	const struct dspic_family *f = dspic->family;
	if (end_pc <= dspic->flash_end_pc)
		result = dspic30_de_read_words(dspic, first_pc, words, count);
	else if (f->eedata_end_pc > f->eedata_start_pc && first_pc >= f->eedata_start_pc &&
			end_pc <= f->eedata_end_pc)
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
	const char *name = dspic->family->name;
	if (first_pc >= CONFIG_START_PC) {
		LOG_WARNING("%s: configuration words are not written in debug mode "
			"(use mchp_ri4 program), skipped PC 0x%06" PRIx32, name, first_pc);
		return ERROR_OK;
	}
	if (end_pc > dspic->flash_end_pc) {
		LOG_ERROR("%s: write outside program flash at PC 0x%06" PRIx32, name, first_pc);
		return ERROR_TARGET_RESOURCE_NOT_AVAILABLE;
	}
	const uint32_t panel_words = dspic->family->panel_words;
	const uint32_t panel_pc = 2 * panel_words;
	uint32_t *words = malloc(panel_words * sizeof(*words));
	if (!words)
		return ERROR_FAIL;
	int result = ERROR_OK;
	for (uint32_t panel = first_pc / panel_pc * panel_pc;
			result == ERROR_OK && panel < end_pc; panel += panel_pc) {
		result = dspic30_de_read_words(dspic, panel, words, panel_words);
		if (result != ERROR_OK)
			break;
		bool changed = false;
		for (uint32_t w = 0; w < panel_words; w++) {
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
		if (changed)
			result = dspic30_de_write_panel(dspic, panel, words);
	}
	free(words);
	return result;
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
	size_t n = end > start ? (end - start) / 2 : 0;
	r->start_pc = start;
	r->end_pc = start + 2 * n;
	r->words = malloc((n ? n : 1) * sizeof(*r->words));
	r->used = calloc(n ? n : 1, sizeof(*r->used));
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
	const size_t row_words = dspic->family->row_words;
	size_t rows = (flash->end_pc - flash->start_pc) / 2 / row_words;
	for (size_t row = 0; row < rows;) {
		bool any = false;
		for (size_t i = 0; i < row_words && !any; i++)
			any = flash->used[row * row_words + i];
		if (!any) {
			row++;
			continue;
		}
		/* a run of rows that hold data, at most 16 rows per transfer */
		size_t first = row;
		while (row < rows && row - first < 16) {
			bool used = false;
			for (size_t i = 0; i < row_words && !used; i++)
				used = flash->used[row * row_words + i];
			if (!used)
				break;
			row++;
		}
		uint32_t pc = flash->start_pc + first * row_words * 2;
		size_t count = (row - first) * row_words;
		const uint32_t *words = flash->words + first * row_words;
		LOG_DEBUG("%s: program PC 0x%06" PRIx32 ", %zu words", dspic->family->name, pc, count);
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
					LOG_ERROR("%s: verify failed at PC 0x%06zx: 0x%06" PRIx32
						" != 0x%06" PRIx32, dspic->family->name, pc + 2 * i,
						check[i], words[i]);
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
				LOG_ERROR("%s: %s verify failed at PC 0x%06" PRIx32
					": wrote 0x%04x, read 0x%04x", dspic->family->name, script,
					pc + (uint32_t)(i & ~1U),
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
	bool verify, bool nodebug)
{
	const struct dspic_family *f = dspic->family;
	struct dspic30_region flash = { 0 }, eedata = { 0 }, config = { 0 };
	int result = dspic30_region_alloc(&flash, 0, dspic->flash_end_pc, 0xffffffU);
	if (result == ERROR_OK)
		result = dspic30_region_alloc(&eedata, f->eedata_start_pc, f->eedata_end_pc, 0xffffU);
	if (result == ERROR_OK)
		result = dspic30_region_alloc(&config, CONFIG_START_PC, f->config_end_pc, 0xffffU);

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
			LOG_ERROR("%s: image section at 0x%08" PRIx32 " is not word aligned "
				"(expected an XC16 .hex: 4 bytes per word at 2 * PC)", f->name, base);
			result = ERROR_FAIL;
		}
		for (uint32_t off = 0; result == ERROR_OK && off < got; off += 4) {
			uint32_t pc = (base + off) / 2;
			uint32_t word = get_u32_le(data + off) & 0xffffffU;
			if (!dspic30_region_put(&flash, pc, word) &&
					!dspic30_region_put(&eedata, pc, word & 0xffffU) &&
					!dspic30_region_put(&config, pc, word & 0xffffU)) {
				LOG_ERROR("%s: image word at PC 0x%06" PRIx32
					" is outside flash, EEPROM and configuration", f->name, pc);
				result = ERROR_FAIL;
			}
		}
		free(data);
	}
	if (result != ERROR_OK)
		goto done;

	/* As MPLAB does for a debug session: clear BKBUG so that the debug
	 * executive takes over the part; without it the DE never answers. */
	const size_t ficd = (f->ficd_pc - CONFIG_START_PC) / 2;
	if (!nodebug) {
		if (!config.used[ficd])
			dspic30_region_put(&config, f->ficd_pc, 0xffffU);
		config.words[ficd] &= ~f->ficd_bkbug;
		LOG_INFO("%s: FICD 0x%04" PRIx32 " (BKBUG cleared for debugging)", f->name,
			config.words[ficd]);
	} else if (config.used[ficd]) {
		LOG_INFO("%s: FICD 0x%04" PRIx32 " (as in the image)", f->name,
			config.words[ficd]);
	}

	result = mchp_ri4_native_enter_programming(dspic->native);
	if (result != ERROR_OK)
		goto done;
	LOG_INFO("%s: erasing the chip", f->name);
	uint32_t codeguard = 0;
	result = mchp_ri4_native_script(dspic->native, "EraseChip", &codeguard, 1);
	if (result == ERROR_OK) {
		LOG_INFO("%s: programming flash", f->name);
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
		LOG_INFO("%s: image programmed%s", f->name, verify ? " and verified" : "");
done:
	dspic30_region_free(&flash);
	dspic30_region_free(&eedata);
	dspic30_region_free(&config);
	return result;
}
