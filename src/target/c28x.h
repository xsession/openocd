/* SPDX-License-Identifier: GPL-2.0-or-later */

#ifndef OPENOCD_TARGET_C28X_H
#define OPENOCD_TARGET_C28X_H

#include "target.h"
#include "register.h"

#define C28X_MAX_HW_BREAKPOINTS 2
#define C28X_MAX_HW_WATCHPOINTS 2

struct c28x_common;

struct c28x_core_reg {
	struct c28x_common *c28x;
	unsigned int num;
	uint32_t ti_id;
	const char *name;
};

struct c28x_scan_ir {
	bool valid;
	uint32_t value;
};

struct c28x_common {
	struct target *target;
	struct reg_cache *core_cache;
	uint8_t *reg_values;
	struct c28x_core_reg *reg_info;

	char *gdb_arch;
	char *device_name;
	char *gel_file;
	uint32_t ti_proc_id;
	uint32_t icepick_port;
	bool icepick_port_valid;
	uint32_t xds110_memread_cmd;
	uint32_t xds110_memwrite_cmd;
	uint32_t status_value;
	uint8_t msr_value;
	uint32_t status_halt_mask;
	uint32_t status_run_mask;
	unsigned int status_dr_bits;
	unsigned int raw_data_dr_bits;
	bool transport_enabled;
	/* Boot ROM EMU_BMODE used when the CPU leaves reset (0x000B: flash). */
	uint16_t emu_bmode;

	struct c28x_scan_ir ir_idcode;
	struct c28x_scan_ir ir_status;
	struct c28x_scan_ir ir_halt;
	struct c28x_scan_ir ir_resume;
	struct c28x_scan_ir ir_step;
	struct c28x_scan_ir ir_reg_read;
	struct c28x_scan_ir ir_reg_write;
	struct c28x_scan_ir ir_mem_read16;
	struct c28x_scan_ir ir_mem_write16;
	struct c28x_scan_ir ir_bp_write;
	struct c28x_scan_ir ir_wp_write;
	struct c28x_scan_ir ir_bypass;

	bool hw_breakpoint_used[C28X_MAX_HW_BREAKPOINTS];
	bool hw_watchpoint_used[C28X_MAX_HW_WATCHPOINTS];
};

struct c28x_common *target_to_c28x(struct target *target);

/* F28069 native flash-kernel interface.  C28x flash addresses count
 * 16-bit words; data buffers are byte streams containing little-endian
 * 16-bit words.
 */
#define C28X_F28069_MB_BASE          0x10000u
#define C28X_F28069_MB_DATA          0x10u
#define C28X_F28069_DATA_WORDS       0x1000u
#define C28X_F28069_CMD_ERASE        1u
#define C28X_F28069_CMD_PROGRAM      2u
#define C28X_F28069_CMD_VERIFY       3u
#define C28X_F28069_CMD_PING         0x10u

int c28x_f28069_kernel_start(struct target *target, uint16_t *sequence);
int c28x_f28069_kernel_execute(struct target *target, uint16_t *sequence,
		uint16_t command, uint32_t address, uint32_t length, uint16_t aux,
		const uint8_t *data, uint32_t data_bytes);

#endif /* OPENOCD_TARGET_C28X_H */
