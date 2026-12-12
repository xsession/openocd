/* SPDX-License-Identifier: GPL-2.0-or-later */

/*
 * dsPIC30F and dsPIC33F debugging through a PICkit 4 / ICD 4 (RI4) and the
 * Microchip debug executive (DE).
 *
 * Addresses follow the GDB pic30 convention:
 *   0x00000000-0x0000ffff  data memory (SFRs and RAM)
 *   0x01000000 + 2 * PC     program memory, 4 bytes per instruction word
 *                           (3 instruction bytes and a zero phantom byte)
 */

#ifndef OPENOCD_TARGET_MCHP_RI4_DSPIC30_H
#define OPENOCD_TARGET_MCHP_RI4_DSPIC30_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

struct mchp_ri4_native;
struct mchp_ri4_dspic30;

#define DSPIC30_PROGRAM_BASE 0x01000000U
#define DSPIC30_BREAK_INSN 0xda4000U

/* GDB pic30 register numbers. */
enum dspic30_reg {
	DSPIC30_W0 = 0,
	DSPIC30_W15 = 15,
	DSPIC30_PC = 16,
	DSPIC30_SR,
	DSPIC30_TBLPAG,
	DSPIC30_PSVPAG,
	DSPIC30_RCOUNT,
	DSPIC30_DCOUNT,
	DSPIC30_CORCON,
	DSPIC30_DISICNT,
	DSPIC30_SPLIM,
	DSPIC30_INTCON1,
	DSPIC30_ISAPC,
	DSPIC30_MODCON,
	DSPIC30_NUM_REGS
};

/* dsPIC30F and dsPIC33FJ parts (the processor name decides the family). */
bool dspic_is_supported(const char *processor);
int dspic30_create(struct mchp_ri4_dspic30 **out, struct mchp_ri4_native *native,
	const char *processor, const char *debug_exec_path);
void dspic30_free(struct mchp_ri4_dspic30 *dspic);

const char *dspic30_reg_name(unsigned int reg);
unsigned int dspic30_reg_bits(unsigned int reg);

/* Program the debug executive if it differs, then enter debug mode (halted). */
int dspic30_attach(struct mchp_ri4_dspic30 *dspic);
int dspic30_is_halted(struct mchp_ri4_dspic30 *dspic, bool *halted);
int dspic30_halt(struct mchp_ri4_dspic30 *dspic);
int dspic30_run(struct mchp_ri4_dspic30 *dspic);
int dspic30_step(struct mchp_ri4_dspic30 *dspic);

/* PC in PC units (instruction words count 2). */
int dspic30_get_pc(struct mchp_ri4_dspic30 *dspic, uint32_t *pc);
int dspic30_set_pc(struct mchp_ri4_dspic30 *dspic, uint32_t pc);

/* All registers at once, GDB numbering, PC as bus address. */
int dspic30_read_regs(struct mchp_ri4_dspic30 *dspic, uint32_t values[DSPIC30_NUM_REGS]);
int dspic30_write_reg(struct mchp_ri4_dspic30 *dspic, unsigned int reg, uint32_t value);

int dspic30_read(struct mchp_ri4_dspic30 *dspic, uint32_t address,
	uint8_t *buffer, uint32_t length);
int dspic30_write(struct mchp_ri4_dspic30 *dspic, uint32_t address,
	const uint8_t *buffer, uint32_t length);

/* Read or replace one 24-bit program word at a PC (debug mode). */
int dspic30_read_word(struct mchp_ri4_dspic30 *dspic, uint32_t pc, uint32_t *word);
int dspic30_write_word(struct mchp_ri4_dspic30 *dspic, uint32_t pc, uint32_t word);

/* Erase the chip and program an image through ICSP (test mode).
 * Image addresses are Intel-HEX byte addresses (2 * PC, 4 bytes per word).
 * With nodebug the config words are written as the image has them; otherwise
 * FICD BKBUG is cleared so that the debug executive can run. */
struct image;
int dspic30_program_image(struct mchp_ri4_dspic30 *dspic, struct image *image,
	bool verify, bool nodebug);

#endif /* OPENOCD_TARGET_MCHP_RI4_DSPIC30_H */
