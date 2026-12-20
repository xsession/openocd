// SPDX-License-Identifier: GPL-2.0-or-later

/***************************************************************************
 *   TI C28x target support for OpenOCD                                    *
 *                                                                         *
 *   This target backend implements the OpenOCD target interface, C28x      *
 *   register model, C28x byte/word memory conversion, breakpoint and       *
 *   watchpoint bookkeeping, and a configurable JTAG scan transport layer.  *
 *                                                                         *
 *   TI's public C28x CPU documentation describes the architectural state   *
 *   and debug resources, but the private C28x debug-TAP transaction        *
 *   encoding used by CCS/XDS tools is not published in the public CPU      *
 *   reference.  For that reason the core debug operations below are routed *
 *   through explicit, user-configurable IR/DR scan descriptors.  The       *
 *   backend is complete as an OpenOCD target implementation and fails      *
 *   closed until a board file or a later silicon-specific driver supplies  *
 *   verified transport opcodes.                                            *
 ***************************************************************************/

#ifdef HAVE_CONFIG_H
#include "config.h"
#endif

#include <stdio.h>

#include <helper/binarybuffer.h>
#include <helper/command.h>
#include <helper/log.h>
#include <jtag/jtag.h>
#include <flash/nor/core.h>

#include "breakpoints.h"
#include "c28x.h"
#include "target_type.h"

#define C28X_DEFAULT_GDB_ARCH "tms320c28xx"
#define C28X_GDB_DATA_FEATURE "org.gnu.gdb.tms320c28xx.data"
#define C28X_GDB_ADDRESS_FEATURE "org.gnu.gdb.tms320c28xx.address"
#define C28X_GDB_CONTROL_FEATURE "org.gnu.gdb.tms320c28xx.control"
#define C28X_REG_BYTES 4
#define C28X_SOFT_BREAK_INSN 0x7625u /* ESTOP0 */

/* Reset through the watchdog: a debugger write bypasses EALLOW, and writing
 * WDCR with WDCHK != 101b resets the device at once (SPRUH18).  With TRST
 * high the boot ROM takes its boot mode from EMU_KEY/EMU_BMODE in M0 RAM. */
#define C28X_WDCR                0x7029u
#define C28X_EMU_KEY             0x0d00u
#define C28X_EMU_BMODE           0x0d01u
#define C28X_EMU_KEY_VALID       0x55aau
#define C28X_EMU_BMODE_WAIT      0x0002u
#define C28X_EMU_BMODE_FLASH     0x000bu
#define C28X_RESET_VECTOR        0x3fffc0u
#define C28X_RESET_SP            0x0400u
#define C28X_RESET_ST1           0x080bu

#define C28X_STATUS_DR_BITS_DEFAULT 32
#define C28X_RAW_DATA_DR_BITS_DEFAULT 32
#define C28X_STATUS_HALT_MASK_DEFAULT 0x1
#define C28X_STATUS_RUN_MASK_DEFAULT 0x2

/* TI SPRUF82 C28x ICEMaker scan protocol.
 *
 * The C28x does not use the normal JTAG DR path for debug transactions.
 * Every operation is a 38-bit IR-path scan: GPSR payload in bits 31:0 and
 * the six-bit instruction in EXSR bits 37:32. OpenOCD scans bit zero first,
 * so the combined integer layout is exactly (opcode << 32) | payload. */
#define C28X_IR_LEN              38
#define C28X_IR_SYS_ACC_W16      0x31u
#define C28X_IR_SYS_ACC_W32      0x32u
#define C28X_IR_SYS_ACC_WD       0x33u
#define C28X_IR_SYS_ACC_R16      0x35u
#define C28X_IR_SYS_ACC_R32      0x36u
#define C28X_IR_SYS_ACC_RDATA    0x37u
#define C28X_IR_LD_MF_REG_0      0x3bu
#define C28X_IR_LD_DMA_WD        0x3cu
#define C28X_IR_LD_MF_REG_1      0x3du
#define C28X_IR_DC_STRBS         0x3eu
#define C28X_IR_BYPASS           0x3fu

#define C28X_DC_STRBS_DCONID     0xaau
#define C28X_DC_STRBS_CJXSM      (1u << 15)
#define C28X_DC_STRBS_CFXSM      (1u << 14)
#define C28X_DC_STRBS_CRDY_ACT   (1u << 13)
#define C28X_DC_STRBS_CRES_ACT   (1u << 12)
#define C28X_DC_STRBS_CCLK_ACT   (1u << 11)
#define C28X_DC_STRBS_CTLR_ACT   (1u << 10)
#define C28X_MF0_SYNC_LD         (1u << 31)
#define C28X_MF0_EXE_LD          (1u << 15)
#define C28X_MF0_DINT            (1u << 10)
#define C28X_MF0_QUAL_LD         (1u << 7)
#define C28X_MF0_CND_MASK_RUDE   (3u << 5)
#define C28X_MF0_DFR_RESET       0x1fu
#define C28X_MF0_EXE_HALT        (0u << 8)
#define C28X_MF0_EXE_STEP        (1u << 8)
#define C28X_MF0_EXE_COND        (2u << 8)

#define C28X_SSR_RSM_SHIFT       24
#define C28X_SSR_RSM_MASK        (3u << C28X_SSR_RSM_SHIFT)
#define C28X_SSR_DCON            (1u << 9)
#define C28X_SSR_SYNC_LOSS       (1u << 19)
#define C28X_SSR_ONE             (1u << 0)

#define C28X_MU_NO_ID            (1u << 30)
#define C28X_MU_MUHP             (1u << 29)
#define C28X_MU_MUHPI            (1u << 28)
#define C28X_MU_MUDBG            (1u << 27)
#define C28X_MU_MUCYC_PROGRAM    (0u << 24)
#define C28X_MU_MUCYC_DATA       (1u << 24)
#define C28X_MU_MUCYC_REGISTER   (2u << 24)
#define C28X_MU_MUCYC_DATA_MAX   (5u << 24)

/* Corrected register indexes from TI's public SPRUF82 errata/FAQ. */
#define C28X_IDX_XAR0            0u
#define C28X_IDX_SP              14u
#define C28X_IDX_IC              320u
/* 15 reads AR7; RPC (22-bit) is 16, checked on an F28069 at a known call. */
#define C28X_IDX_RPC             16u
#define C28X_IDX_ACC             224u
#define C28X_IDX_P               256u
#define C28X_IDX_XT              160u
#define C28X_IDX_ST0             192u
#define C28X_IDX_ST1             11u
#define C28X_IDX_IER             12u
#define C28X_IDX_IFR             13u
#define C28X_IDX_DBGIER          9u
#define C28X_IDX_DP              10u

/* CCS-derived TI C28x register ID table.
 *
 * Source package: Code Composer Studio ccs_base.zip
 *   - common/targetdb/cpus/c28xx.xml
 *   - common/targetdb/drivers/TI_reg_ids/TMS320C28XX_regids.xml
 *
 * The OpenOCD register cache below exposes the architectural core registers
 * in TI register-ID order.  The full TI register-ID table is kept separately
 * so transport code and diagnostics can use CCS-compatible IDs for analysis
 * units, debug registers, subregisters, and memory-mapped FPU registers. */
#define C28X_TI_PROCID              0x5000A3F8u
#define C28X_XDS110_MEMREAD_CMD     0x33u
#define C28X_XDS110_MEMWRITE_CMD    0x34u

/*
 * CCS native-driver constants recovered from the uploaded ccs_base package.
 *
 * Sources in the package:
 *   - emulation/drivers/tixds28x.dvr export table and static call graph
 *   - common/uscif/jscxds110.dll export table
 *
 * These are not C28x architectural register IDs.  They are the operation IDs
 * passed by TI's exported GTI_* functions to the native TRG_call dispatcher.
 * OpenOCD cannot link against or redistribute that proprietary dispatcher, but
 * keeping the IDs here makes the target backend exact with respect to the
 * recoverable CCS ABI and allows hardware validation code to compare every
 * OpenOCD operation against the CCS driver behavior.
 */
#define C28X_GTI_OP_READREG         0x05u
#define C28X_GTI_OP_WRITEREG        0x06u
#define C28X_GTI_OP_RUN             0x0du
#define C28X_GTI_OP_STEP            0x0eu
#define C28X_GTI_OP_HALT            0x0fu
#define C28X_GTI_OP_FREE_RUN        0x16u
#define C28X_GTI_OP_RUN_TO_ADDR     0x17u
#define C28X_GTI_OP_BLOCK_READ      0x41u
#define C28X_GTI_OP_BLOCK_WRITE     0x42u
#define C28X_GTI_OP_STATUS          0x5au

#define C28X_GTI_FLAG_REALTIME      (1u << 15)
#define C28X_GTI_FLAG_SINGLE_STEP   (1u << 12)
#define C28X_GTI_FLAG_FORCE_RUN     (1u << 16)


struct c28x_reg_desc {
	const char *name;
	uint32_t ti_id;
	uint32_t bits;
	const char *group;
};

struct c28x_ti_regid_desc {
	const char *name;
	int32_t ti_id;
	uint32_t address;
	unsigned int page;
};

struct c28x_gti_op_desc {
	const char *name;
	uint32_t opcode;
	const char *packet;
	const char *source;
};

static const struct c28x_gti_op_desc c28x_gti_ops[] = {
	{ "readreg", C28X_GTI_OP_READREG,
		"arg0=TI register id; out pointer receives 32-bit value",
		"tixds28x.dvr: GTI_READREG -> TRG_call(0x05)" },
	{ "writereg", C28X_GTI_OP_WRITEREG,
		"arg0=TI register id; arg1 points to 32-bit value",
		"tixds28x.dvr: GTI_WRITEREG -> TRG_call(0x06)" },
	{ "run", C28X_GTI_OP_RUN,
		"flags at packet offset 0x18; realtime flag is bit15",
		"tixds28x.dvr: GTI_RUN/GTI_RUN_EX -> TRG_call(0x0d)" },
	{ "step", C28X_GTI_OP_STEP,
		"flags at packet offset 0x18; realtime bit15; single-step bit12; step count field set to 1",
		"tixds28x.dvr: GTI_STEP -> TRG_call(0x0e)" },
	{ "halt", C28X_GTI_OP_HALT,
		"flags at packet offset 0x18; realtime bit15 when requested",
		"tixds28x.dvr: GTI_HALT -> TRG_call(0x0f)" },
	{ "free_run", C28X_GTI_OP_FREE_RUN,
		"run-family operation selected from GTI_RUN_EX flags",
		"tixds28x.dvr: GTI_RUN_EX flag path -> TRG_call(0x16)" },
	{ "run_to_addr", C28X_GTI_OP_RUN_TO_ADDR,
		"run-family operation selected from GTI_RUN_EX flags",
		"tixds28x.dvr: GTI_RUN_EX flag path -> TRG_call(0x17)" },
	{ "block_read", C28X_GTI_OP_BLOCK_READ,
		"addr/count/size packet; 16-byte unit multiplier; optional byte-size half-count path",
		"tixds28x.dvr: GTI_READMEM -> TRG_call(0x41)" },
	{ "block_write", C28X_GTI_OP_BLOCK_WRITE,
		"addr/count/size packet; 16-byte unit multiplier; optional read-back verify path",
		"tixds28x.dvr: GTI_WRITEMEM -> TRG_call(0x42)" },
	{ "status", C28X_GTI_OP_STATUS,
		"status packet pointer returned through packet field at offset 0x20",
		"tixds28x.dvr: GTI_RUN_EX status preflight -> TRG_call(0x5a)" },
};

enum c28x_regnum {
	C28X_REG_PC,
	C28X_REG_SP,
	C28X_REG_ACC,
	C28X_REG_P,
	C28X_REG_XT,
	C28X_REG_ST0,
	C28X_REG_ST1,
	C28X_REG_XAR0,
	C28X_REG_XAR1,
	C28X_REG_XAR2,
	C28X_REG_XAR3,
	C28X_REG_XAR4,
	C28X_REG_XAR5,
	C28X_REG_XAR6,
	C28X_REG_XAR7,
	C28X_REG_IER,
	C28X_REG_IFR,
	C28X_REG_DP,
	C28X_REG_DBGIER,
	C28X_REG_RPC,
	C28X_REG_RPTC,
	C28X_NUM_REGS,
};

static const struct c28x_reg_desc c28x_reg_descs[C28X_NUM_REGS] = {
	[C28X_REG_PC] = { "PC", 0, 32, "general" },
	[C28X_REG_SP] = { "SP", 1, 16, "general" },
	[C28X_REG_ACC] = { "ACC", 2, 32, "general" },
	[C28X_REG_P] = { "P", 3, 32, "general" },
	[C28X_REG_XT] = { "XT", 4, 32, "general" },
	[C28X_REG_ST0] = { "ST0", 5, 16, "general" },
	[C28X_REG_ST1] = { "ST1", 6, 16, "general" },
	[C28X_REG_XAR0] = { "XAR0", 7, 32, "general" },
	[C28X_REG_XAR1] = { "XAR1", 8, 32, "general" },
	[C28X_REG_XAR2] = { "XAR2", 9, 32, "general" },
	[C28X_REG_XAR3] = { "XAR3", 10, 32, "general" },
	[C28X_REG_XAR4] = { "XAR4", 11, 32, "general" },
	[C28X_REG_XAR5] = { "XAR5", 12, 32, "general" },
	[C28X_REG_XAR6] = { "XAR6", 13, 32, "general" },
	[C28X_REG_XAR7] = { "XAR7", 14, 32, "general" },
	[C28X_REG_IER] = { "IER", 15, 16, "system" },
	[C28X_REG_IFR] = { "IFR", 16, 16, "system" },
	[C28X_REG_DP] = { "DP", 17, 16, "system" },
	[C28X_REG_DBGIER] = { "DBGIER", 18, 16, "system" },
	[C28X_REG_RPC] = { "RPC", 19, 32, "system" },
	[C28X_REG_RPTC] = { "RPTC", 20, 16, "system" },
};

static const struct c28x_ti_regid_desc c28x_ti_regids[] = {
	{ "IC", 0, 0x0, 0 },
	{ "PC", 0, 0x0, 0 },
	{ "SP", 1, 0x0, 0 },
	{ "FP", 1, 0x0, 0 },
	{ "ACC", 2, 0x0, 0 },
	{ "P", 3, 0x0, 0 },
	{ "XT", 4, 0x0, 0 },
	{ "ST0", 5, 0x0, 0 },
	{ "ST1", 6, 0x0, 0 },
	{ "XAR0", 7, 0x0, 0 },
	{ "XAR1", 8, 0x0, 0 },
	{ "XAR2", 9, 0x0, 0 },
	{ "XAR3", 10, 0x0, 0 },
	{ "XAR4", 11, 0x0, 0 },
	{ "XAR5", 12, 0x0, 0 },
	{ "XAR6", 13, 0x0, 0 },
	{ "XAR7", 14, 0x0, 0 },
	{ "RB", -1, 0xf00, 1 },
	{ "STF", -1, 0xf02, 1 },
	{ "R0L", -1, 0xf10, 1 },
	{ "R0H", -1, 0xf12, 1 },
	{ "R1L", -1, 0xf14, 1 },
	{ "R1H", -1, 0xf16, 1 },
	{ "R2L", -1, 0xf18, 1 },
	{ "R2H", -1, 0xf1a, 1 },
	{ "R3L", -1, 0xf1c, 1 },
	{ "R3H", -1, 0xf1e, 1 },
	{ "R4L", -1, 0xf20, 1 },
	{ "R4H", -1, 0xf22, 1 },
	{ "R5L", -1, 0xf24, 1 },
	{ "R5H", -1, 0xf26, 1 },
	{ "R6L", -1, 0xf28, 1 },
	{ "R6H", -1, 0xf2a, 1 },
	{ "R7L", -1, 0xf2c, 1 },
	{ "R7H", -1, 0xf2e, 1 },
	{ "IER", 15, 0x0, 0 },
	{ "IFR", 16, 0x0, 0 },
	{ "DP", 17, 0x0, 0 },
	{ "DBGIER", 18, 0x0, 0 },
	{ "RPC", 19, 0x0, 0 },
	{ "RPTC", 20, 0x0, 0 },
	{ "ACU_SEL", 40, 0x0, 0 },
	{ "DCU_SEL", 41, 0x0, 0 },
	{ "ECU_SEL", 42, 0x0, 0 },
	{ "ACUPSA_L32", 43, 0x0, 0 },
	{ "ACUPSA_M08", 44, 0x0, 0 },
	{ "ACUPSA_CNTL", 45, 0x0, 0 },
	{ "ACUPSA", 46, 0x0, 0 },
	{ "ACUHWBPEVT_MASK", 47, 0x0, 0 },
	{ "ACUHWBPEVT_REF", 48, 0x0, 0 },
	{ "ACUHWBPEVT_CNTL", 49, 0x0, 0 },
	{ "ACUHWBPEVT", 50, 0x0, 0 },
	{ "ACUBUSEVT_MASK", 51, 0x0, 0 },
	{ "ACUBUSEVT_REF", 52, 0x0, 0 },
	{ "ACUBUSEVT_CNTL", 53, 0x0, 0 },
	{ "ACUBUSEVT", 54, 0x0, 0 },
	{ "ACUBENCHMARK_L32", 55, 0x0, 0 },
	{ "ACUBENCHMARK_M08", 56, 0x0, 0 },
	{ "ACUBENCHMARK_CNTL", 57, 0x0, 0 },
	{ "ACUBENCHMARK", 58, 0x0, 0 },
	{ "ACU32CNT_CNT", 59, 0x0, 0 },
	{ "ACU32CNT_MATCH", 60, 0x0, 0 },
	{ "ACU32CNT_CNTL", 61, 0x0, 0 },
	{ "ACU32CNT", 62, 0x0, 0 },
	{ "ACU16CNT1_CNT", 63, 0x0, 0 },
	{ "ACU16CNT2_CNT", 64, 0x0, 0 },
	{ "ACU16CNT1_MATCH", 65, 0x0, 0 },
	{ "ACU16CNT2_MATCH", 66, 0x0, 0 },
	{ "ACU16CNT_CNTL", 67, 0x0, 0 },
	{ "ACU16CNT", 68, 0x0, 0 },
	{ "ACUDMA_ADDR", 69, 0x0, 0 },
	{ "ACUDMA_DATA", 70, 0x0, 0 },
	{ "ACUDMA_CNTL", 71, 0x0, 0 },
	{ "ACUDMA", 72, 0x0, 0 },
	{ "DCUPSA_L32", 73, 0x0, 0 },
	{ "DCUPSA_M08", 74, 0x0, 0 },
	{ "DCUPSA_CNTL", 75, 0x0, 0 },
	{ "DCUPSA", 76, 0x0, 0 },
	{ "DCUHWBPEVT_MASK", 77, 0x0, 0 },
	{ "DCUHWBPEVT_REF", 78, 0x0, 0 },
	{ "DCUHWBPEVT_CNTL", 79, 0x0, 0 },
	{ "DCUHWBPEVT", 80, 0x0, 0 },
	{ "DCU2BUSEVT_MASK", 81, 0x0, 0 },
	{ "DCU2BUSEVT_REF", 82, 0x0, 0 },
	{ "DCU2BUSEVT_CNTL", 83, 0x0, 0 },
	{ "DCU2BUSEVT", 84, 0x0, 0 },
	{ "DCUBUSEVT_MASK", 85, 0x0, 0 },
	{ "DCUBUSEVT_REF", 86, 0x0, 0 },
	{ "DCUBUSEVT_CNTL", 87, 0x0, 0 },
	{ "DCUBUSEVT", 88, 0x0, 0 },
	{ "ECU_CNTL", 89, 0x0, 0 },
	{ "ECU", 90, 0x0, 0 },
	{ "ECU_EMU0", 93, 0x0, 0 },
	{ "ECU_EMU1", 94, 0x0, 0 },
	{ "ANASTOP", 92, 0x0, 0 },
	{ "ANA_ENABLE", 316, 0x0, 0 },
	{ "PSTRT_XINTF", 100, 0x0, 0 },
	{ "PEND_XINTF", 101, 0x0, 0 },
	{ "DSTRT_XINTF", 102, 0x0, 0 },
	{ "DEND_XINTF", 103, 0x0, 0 },
	{ "MCTL_XINTF", 104, 0x0, 0 },
	{ "XDTIMING0", 105, 0x0, 0 },
	{ "XDTIMING1", 106, 0x0, 0 },
	{ "XDTIMING2", 107, 0x0, 0 },
	{ "XDTIMING3", 108, 0x0, 0 },
	{ "XDTIMING4", 109, 0x0, 0 },
	{ "XPTIMING0", 110, 0x0, 0 },
	{ "XPTIMING1", 111, 0x0, 0 },
	{ "XINTFCNF0", 112, 0x0, 0 },
	{ "XINTFCNF1", 113, 0x0, 0 },
	{ "XINTFCNF2", 114, 0x0, 0 },
	{ "EMU_ENABLE", 115, 0x0, 0 },
	{ "SIDLE", 117, 0x0, 0 },
	{ "VMAP_IN", 118, 0x0, 0 },
	{ "M0M1MAP_IN", 119, 0x0, 0 },
	{ "PROTSTART", -1, 0x884, 1 },
	{ "PROTRANGE", -1, 0x885, 1 },
	{ "ENPROT", -1, 0x880, 1 },
	{ "AL", 200, 0x0, 0 },
	{ "AH", 201, 0x0, 0 },
	{ "PL", 202, 0x0, 0 },
	{ "PH", 203, 0x0, 0 },
	{ "SXM", 204, 0x0, 0 },
	{ "OVM", 205, 0x0, 0 },
	{ "V", 210, 0x0, 0 },
	{ "PM", 211, 0x0, 0 },
	{ "INTM", 213, 0x0, 0 },
	{ "PAGE0", 215, 0x0, 0 },
	{ "TL", 241, 0x0, 0 },
	{ "T", 242, 0x0, 0 },
	{ "XAR0L", 224, 0x0, 0 },
	{ "XAR0H", 225, 0x0, 0 },
	{ "XAR1L", 226, 0x0, 0 },
	{ "XAR1H", 227, 0x0, 0 },
	{ "XAR2L", 228, 0x0, 0 },
	{ "XAR2H", 229, 0x0, 0 },
	{ "XAR3L", 230, 0x0, 0 },
	{ "XAR3H", 231, 0x0, 0 },
	{ "XAR4L", 232, 0x0, 0 },
	{ "XAR4H", 233, 0x0, 0 },
	{ "XAR5L", 234, 0x0, 0 },
	{ "XAR5H", 235, 0x0, 0 },
	{ "XAR6L", 220, 0x0, 0 },
	{ "XAR6H", 221, 0x0, 0 },
	{ "XAR7L", 222, 0x0, 0 },
	{ "XAR7H", 223, 0x0, 0 },
	{ "AR0", 7, 0x0, 0 },
	{ "AR1", 8, 0x0, 0 },
	{ "AR2", 9, 0x0, 0 },
	{ "AR3", 10, 0x0, 0 },
	{ "AR4", 11, 0x0, 0 },
	{ "AR5", 12, 0x0, 0 },
	{ "AR6", 13, 0x0, 0 },
	{ "AR7", 14, 0x0, 0 },
	{ "DECODE2", 250, 0x0, 0 },
	{ "READ1", 251, 0x0, 0 },
	{ "READ2", 252, 0x0, 0 },
	{ "EXECUTE", 253, 0x0, 0 },
	{ "WRITE", 254, 0x0, 0 },
	{ "D2_INSTR", 255, 0x0, 0 },
	{ "R1_INSTR", 256, 0x0, 0 },
	{ "R2_INSTR", 257, 0x0, 0 },
	{ "EX_INSTR", 258, 0x0, 0 },
	{ "WR_INSTR", 259, 0x0, 0 },
	{ "CLK", 300, 0x0, 0 },
	{ "RUNCOUNT", 300, 0x0, 0 },
	{ "XDS_STAT", 302, 0x0, 0 },
	{ "XDS_DFR", 303, 0x0, 0 },
	{ "XDS_DBGM", 304, 0x0, 0 },
	{ "XDS_HPI", 305, 0x0, 0 },
	{ "XDS_IDMATCH", 306, 0x0, 0 },
	{ "XDS_PREEMPT", 307, 0x0, 0 },
	{ "XDS_MFREG1", 308, 0x0, 0 },
	{ "XDS_DCSTRBS", 309, 0x0, 0 },
	{ "XDS_ANASEIZE", 310, 0x0, 0 },
	{ "XDS_DFRCHANGE", 311, 0x0, 0 },
	{ "XDS_CLKFIX", 312, 0x0, 0 },
	{ "XDS_DLFIFOSZ", 313, 0x0, 0 },
	{ "XDS_MSGFIFOSZ", 314, 0x0, 0 },
	{ "XDS_RTDX_ENABLE", 315, 0x0, 0 },
};

struct c28x_f28069_kernel_block {
	uint32_t dest;
	uint32_t words;
	const uint8_t *data;
};

#include "c28x_f28069_flash_kernel.inc"

struct c28x_common *target_to_c28x(struct target *target)
{
	return target ? target->arch_info : NULL;
}

static int c28x_transport_required(struct target *target, const char *op)
{
	struct c28x_common *c28x = target_to_c28x(target);

	if (!target || !target->tap) {
		LOG_ERROR("C28x %s requires a JTAG TAP", op);
		return ERROR_FAIL;
	}

	if (!c28x || !c28x->transport_enabled) {
		LOG_ERROR("C28x %s requires verified C28x debug transport opcodes. "
			"Use 'c28x transport enable' and 'c28x ir ...' only with silicon-verified values.", op);
		return ERROR_FAIL;
	}

	return ERROR_OK;
}

static int c28x_irscan_payload_ex(struct target *target, uint8_t opcode,
		uint32_t payload, uint32_t *captured, uint8_t *msr)
{
	uint8_t out[sizeof(uint64_t)] = { 0 };
	uint8_t in[sizeof(uint64_t)] = { 0 };
	struct scan_field field = {
		.num_bits = C28X_IR_LEN,
		.out_value = out,
		.in_value = in,
	};

	buf_set_u32(out, 0, 32, payload);
	buf_set_u32(out, 32, 6, opcode);
	/* CAPTURE_IR in the C28x ICEMaker loads MSR/status rather than the
	 * standard JTAG 01 sentinel.  Use the no-verify primitive for all
	 * silicon-specific scans; scan integrity is checked by MSR/DTYPE. */
	jtag_add_ir_scan_noverify(target->tap, &field, TAP_IDLE);
	jtag_add_runtest(16, TAP_IDLE);
	int retval = jtag_execute_queue();
	if (retval != ERROR_OK)
		return retval;

	if (captured)
		*captured = buf_get_u32(in, 0, 32);
	if (msr)
		*msr = (uint8_t)buf_get_u32(in, 32, 6);
	return ERROR_OK;
}

static int c28x_irscan_payload(struct target *target, uint8_t opcode,
		uint32_t payload, uint32_t *captured)
{
	return c28x_irscan_payload_ex(target, opcode, payload, captured, NULL);
}

static int c28x_scan_write(struct target *target, uint8_t opcode, uint32_t payload);

static int c28x_scan_force_jxsm_ready(struct target *target)
{
	/* SPRUF82: CJXSM forces the JXSM back to its ready state and clears
	 * itself, but CFXSM latches the FXSM into FX_RDY and must be written
	 * back with a zero to release the hold.  Both state machines wedge in
	 * their intermediate states (FX_RDY=0, JX_RDY=0 in SSR) if a scan is
	 * interrupted or a memory-unit command is accepted while the CPU is in
	 * EXE_CONT, so recovery requires the full assert-then-release pair. */
	int retval = c28x_scan_write(target, C28X_IR_DC_STRBS,
		C28X_DC_STRBS_CJXSM | C28X_DC_STRBS_CFXSM |
		C28X_DC_STRBS_CRDY_ACT | C28X_DC_STRBS_CRES_ACT |
		C28X_DC_STRBS_CCLK_ACT | C28X_DC_STRBS_CTLR_ACT |
		C28X_DC_STRBS_DCONID);
	if (retval != ERROR_OK)
		return retval;
	return c28x_scan_write(target, C28X_IR_DC_STRBS,
		C28X_DC_STRBS_CJXSM | C28X_DC_STRBS_CRDY_ACT |
		C28X_DC_STRBS_CRES_ACT | C28X_DC_STRBS_CCLK_ACT |
		C28X_DC_STRBS_CTLR_ACT | C28X_DC_STRBS_DCONID);
}

/* SYS_ACC_R with zz=11 is the passive readback form.  The MSR captured by
 * that scan reports whether the preceding memory-unit command was accepted;
 * if CFAIL is set, reissue the real read command rather than repeating only
 * the passive scan (TI E2E 727895). */
static int c28x_scan_read_command(struct target *target, uint8_t opcode,
		uint32_t address, uint32_t *data)
{
	uint32_t value = 0;
	uint8_t msr = 0;
	int retval;

	/* Hardware-validated protocol (F28M35x, XDS100v2):
	 * - Every scan of the same SYS_ACC_R opcode reissues the read when the
	 *   memory unit accepts it, so one read command leaves a trailing
	 *   in-flight read behind whose result surfaces during the NEXT read
	 *   operation.
	 * - The memory unit processes commands FIFO, so at most one foreign
	 *   (stale, different-address) result can ever be pending, and it is
	 *   always the FIRST memory-word capture of the new operation.
	 * - Since every scan reissues the identical idempotent read, correct
	 *   data keeps reappearing.  Therefore: discard the first DTYPE=001
	 *   capture unconditionally (foreign or not) and accept the second;
	 *   it is guaranteed to be this operation's data.  CFAIL only means
	 *   the scan-in command was rejected while the unit was busy.
	 */
	bool first_word_consumed = false;
	for (unsigned int attempt = 0; attempt < 16; attempt++) {
		if (attempt == 8)
			c28x_scan_force_jxsm_ready(target);
		retval = c28x_irscan_payload_ex(target, opcode, address,
				&value, &msr);
		if (retval != ERROR_OK)
			return retval;
		if (((msr >> 3) & 0x7) == 1) {
			if (first_word_consumed) {
				*data = value;
				/* An accepted read is reissued and leaves one trailing memory-unit
				 * operation behind.  End every interlocked read with non-memory
				 * scans so a following write does not start while that trailing
				 * read is still occupying the unit. */
				for (unsigned int drain = 0; drain < 2; drain++) {
					retval = c28x_irscan_payload_ex(target, C28X_IR_BYPASS, 0,
							NULL, NULL);
					if (retval != ERROR_OK)
						return retval;
				}
				return ERROR_OK;
			}
			first_word_consumed = true;
		}
	}

	LOG_ERROR("C28x readback did not return a memory-unit word (MSR=0x%02x, GPSR=0x%08" PRIx32 ")",
		msr, value);
	return ERROR_FAIL;
}

/* MSR:CFAIL means "the command scanned in while this status was scanned
 * out will fail because JXSM is not ready" (SPRUF82 3.2.6).  Data is loaded
 * first with SYS_ACC_W zz=11, then the address scan commits the write.  Do
 * not keep scanning memory-unit opcodes while waiting for the unit to become
 * ready: every accepted memory scan can reissue work and keep the unit busy.
 * Instead use a non-memory BYPASS scan as the status witness.  Its capture
 * reports the fate of the immediately preceding WD or write-address scan and
 * simultaneously gives the memory unit idle time to complete. */
static int c28x_scan_write_command(struct target *target, uint8_t opcode,
		uint32_t address, uint32_t data)
{
	uint32_t captured = 0;
	uint8_t msr = 0;
	int retval;

	for (unsigned int attempt = 0; attempt < 8; attempt++) {
		retval = c28x_irscan_payload_ex(target, C28X_IR_SYS_ACC_WD, data,
			&captured, NULL);
		if (retval != ERROR_OK)
			return retval;
		retval = c28x_irscan_payload_ex(target, C28X_IR_BYPASS, 0,
			&captured, &msr);
		if (retval != ERROR_OK)
			return retval;
		if (msr & 1)
			continue;

		retval = c28x_irscan_payload_ex(target, opcode, address,
			&captured, NULL);
		if (retval != ERROR_OK)
			return retval;
		retval = c28x_irscan_payload_ex(target, C28X_IR_BYPASS, 0,
			&captured, &msr);
		if (retval != ERROR_OK)
			return retval;
		if (!(msr & 1)) {
			/* Give the committed write additional non-memory time before the
			 * next independent memory operation. */
			for (unsigned int drain = 0; drain < 2; drain++) {
				retval = c28x_irscan_payload_ex(target, C28X_IR_BYPASS, 0,
					&captured, NULL);
				if (retval != ERROR_OK)
					return retval;
			}
			return ERROR_OK;
		}
	}

	LOG_ERROR("C28x memory-unit write was not accepted (MSR=0x%02x)", msr);
	return ERROR_FAIL;
}

static int c28x_scan_write(struct target *target, uint8_t opcode, uint32_t payload)
{
	return c28x_irscan_payload(target, opcode, payload, NULL);
}

static int c28x_drscan(struct target *target, unsigned int bits,
		uint64_t out_value, uint64_t *in_value)
{
	uint8_t out[DIV_ROUND_UP(64, 8)] = { 0 };
	uint8_t in[DIV_ROUND_UP(64, 8)] = { 0 };

	if (bits == 0 || bits > 64)
		return ERROR_COMMAND_ARGUMENT_INVALID;

	buf_set_u64(out, 0, bits, out_value);
	struct scan_field field = {
		.num_bits = bits,
		.out_value = out,
		.in_value = in,
	};

	jtag_add_dr_scan(target->tap, 1, &field, TAP_IDLE);
	int retval = jtag_execute_queue();
	if (retval != ERROR_OK)
		return retval;
	if (in_value)
		*in_value = buf_get_u64(in, 0, bits);
	return ERROR_OK;
}

static int c28x_scan_idcode(struct target *target, uint32_t *idcode)
{
	uint32_t status = 0;
	int retval = c28x_irscan_payload(target, C28X_IR_BYPASS, 0, &status);
	if (retval != ERROR_OK)
		return retval;
	*idcode = status;
	return ERROR_OK;
}

static int c28x_scan_status(struct target *target, uint32_t *status)
{
	struct c28x_common *c28x = target_to_c28x(target);
	uint32_t value = 0;
	int retval;

	retval = c28x_transport_required(target, "status read");
	if (retval != ERROR_OK)
		return retval;
	/* GPSR capture content depends on the IR left behind by the previous
	 * scan.  The first BYPASS scan re-synchronizes the instruction to
	 * BYPASS; the second capture is then guaranteed to be the SSR. */
	retval = c28x_irscan_payload(target, C28X_IR_BYPASS, 0, NULL);
	if (retval != ERROR_OK)
		return retval;
	uint8_t msr = 0;
	retval = c28x_irscan_payload_ex(target, C28X_IR_BYPASS, 0, &value, &msr);
	if (retval != ERROR_OK)
		return retval;

	c28x->status_value = value;
	c28x->msr_value = msr;
	if (status)
		*status = value;
	return ERROR_OK;
}

static int c28x_execute_directive(struct target *target, uint32_t directive,
		bool interrupts_enabled);
static int c28x_clear_sync_loss(struct target *target);

static int c28x_debug_connect(struct target *target)
{
	struct c28x_common *c28x = target_to_c28x(target);
	uint32_t status = 0;
	int retval;

	retval = c28x_scan_write(target, C28X_IR_DC_STRBS, C28X_DC_STRBS_DCONID);
	if (retval != ERROR_OK)
		return retval;

	/* Do NOT write MF_REG_0 here: after reset the CPU free-runs in EXE_CONT,
	 * which continuously reasserts SYNC_LOSS.  An MF_REG_0 load in that state
	 * cannot synchronize across the clock domains and wedges JXSM permanently
	 * (observed on F28M35x hardware: JX_RDY never returns).  The first
	 * execution-control write must be the halt directive, which also carries
	 * the qualifier/DFR/sync initialization; see c28x_execute_directive().
	 * DC_STRBS strobes are safe while running: clear stale activity flags and
	 * force JXSM back to its ready state.  DCONID must be rewritten on every
	 * DC_STRBS update to stay connected. */
	retval = c28x_scan_force_jxsm_ready(target);
	if (retval != ERROR_OK)
		return retval;

	retval = c28x_scan_status(target, &status);
	if (retval != ERROR_OK)
		return retval;
	if (!(status & C28X_SSR_DCON)) {
		LOG_ERROR("C28x debugger-connect scan was not acknowledged (SSR=0x%08" PRIx32 ")", status);
		return ERROR_FAIL;
	}
	bool was_running = !(c28x->msr_value & 2);

	/* Synchronize execution control before declaring the target examined.
	 * Reset and EXE_CONT both latch SYNC_LOSS.  While that bit is latched the
	 * execution-control payload of MF_REG_0 can be dropped, so the reliable
	 * order is: issue EXE_HALT, wait for the run state machine to accept it,
	 * clear SYNC_LOSS in a separate MF_REG_0 write, then verify that it stays
	 * clear.  The scans themselves provide the JTAG/functional clock-domain
	 * crossing time; repeated verification is necessary because the bit is
	 * visible through synchronizer logic rather than a same-clock register. */
	bool halted = false;
	for (unsigned int attempt = 0; attempt < 16 && !halted; attempt++) {
		retval = c28x_execute_directive(target, C28X_MF0_EXE_HALT, false);
		if (retval != ERROR_OK)
			return retval;

		for (unsigned int wait = 0; wait < 8; wait++) {
			retval = c28x_scan_status(target, &status);
			if (retval != ERROR_OK)
				return retval;
			if ((status & C28X_SSR_RSM_MASK) == 0) {
				halted = true;
				break;
			}
		}
	}

	if (!halted) {
		LOG_ERROR("C28x execution control did not accept halt during debug synchronization (SSR=0x%08" PRIx32 ", MSR=0x%02x)",
			status, c28x->msr_value);
		return ERROR_FAIL;
	}

	bool sync_clear = false;
	for (unsigned int attempt = 0; attempt < 32; attempt++) {
		retval = c28x_clear_sync_loss(target);
		if (retval != ERROR_OK)
			return retval;

		for (unsigned int wait = 0; wait < 4; wait++) {
			retval = c28x_scan_status(target, &status);
			if (retval != ERROR_OK)
				return retval;
			if (!(status & C28X_SSR_SYNC_LOSS)) {
				sync_clear = true;
				break;
			}
		}
		if (sync_clear)
			break;
	}

	if (!sync_clear) {
		LOG_ERROR("C28x SYNC_LOSS could not be cleared after debug synchronization (SSR=0x%08" PRIx32 ")", status);
		return ERROR_FAIL;
	}

	/* Preserve the pre-connect execution state.  EXE_COND is safe here: only
	 * EXE_CONT, reset, or ABORTI synthesize a synchronization loss.  Verify the
	 * bit after the run directive so a reset propagating from the master
	 * subsystem is reported instead of being mistaken for a successful attach. */
	if (was_running) {
		retval = c28x_execute_directive(target, C28X_MF0_EXE_COND, true);
		if (retval != ERROR_OK)
			return retval;
		for (unsigned int wait = 0; wait < 8; wait++) {
			retval = c28x_scan_status(target, &status);
			if (retval != ERROR_OK)
				return retval;
			if ((status & C28X_SSR_RSM_MASK) == (2u << C28X_SSR_RSM_SHIFT))
				break;
		}
		if (status & C28X_SSR_SYNC_LOSS) {
			LOG_ERROR("C28x SYNC_LOSS reasserted when execution was restored (SSR=0x%08" PRIx32 ")", status);
			return ERROR_FAIL;
		}
		target->state = TARGET_RUNNING;
		target->debug_reason = DBG_REASON_NOTHALTED;
	}
	if (!(status & C28X_SSR_ONE))
		LOG_WARNING("C28x SSR sanity bit is clear (SSR=0x%08" PRIx32 ")", status);
	return ERROR_OK;
}

static int c28x_execute_directive(struct target *target, uint32_t directive,
		bool interrupts_enabled)
{
	/* Do NOT combine SYNC_LD with the execution directive: the sync-loss
	 * clear resets the clock-domain synchronization logic and can drop the
	 * execution-control payload of the same write.  The documented working
	 * order is execution directive first, sync clear as a separate write
	 * after the run state machine has accepted it (E2E 1032907). */
	uint32_t mf0 = C28X_MF0_EXE_LD | C28X_MF0_QUAL_LD |
		C28X_MF0_CND_MASK_RUDE | C28X_MF0_DFR_RESET | directive;
	if (interrupts_enabled)
		mf0 |= C28X_MF0_DINT;
	return c28x_scan_write(target, C28X_IR_LD_MF_REG_0, mf0);
}

static int c28x_clear_sync_loss(struct target *target)
{
	/* SYNC_LD with SYNC_LOSS(bit30)=0 clears any outstanding sync loss. */
	return c28x_scan_write(target, C28X_IR_LD_MF_REG_0, C28X_MF0_SYNC_LD);
}

static uint32_t c28x_mu_address(unsigned int mucyc, uint32_t address)
{
	return C28X_MU_NO_ID | C28X_MU_MUHP | C28X_MU_MUHPI | C28X_MU_MUDBG |
		mucyc | (address & 0x00ffffff);
}

static void c28x_fill_scan_out(uint8_t *out, uint8_t opcode, uint32_t payload)
{
	memset(out, 0, sizeof(uint64_t));
	buf_set_u32(out, 0, 32, payload);
	buf_set_u32(out, 32, 6, opcode);
}

static uint8_t c28x_scan_msr(const uint8_t *in)
{
	return (uint8_t)buf_get_u32(in, 32, 6);
}

/* Write a contiguous block of 16-bit words with fewer USB round trips than
 * the fully interlocked single-word helper.  Each word uses two write-data
 * scans, two write-address scans, and one non-memory BYPASS scan.  Repeated
 * memory-unit scans are idempotent (same data and address), so at least one
 * accepted copy is sufficient.  Because MSR capture lags the scan whose
 * acceptance it reports, the captures form a pipeline:
 *
 *   WD1 capture -> WD0 fate
 *   W0  capture -> WD1 fate
 *   W1  capture -> W0  fate
 *   BYP capture -> W1  fate
 *
 * This makes small writes reliable as well as large ones: a single busy/retry
 * scan does not either go unnoticed or cause an unnecessary fallback.  Any
 * word with no accepted data-load or commit phase is rewritten through the
 * slow interlocked path. */
#define C28X_WRITE_BATCH_WORDS 8
#define C28X_WRITE_SCANS_PER_WORD 5
#define C28X_WRITE_BATCH_SCANS (C28X_WRITE_BATCH_WORDS * C28X_WRITE_SCANS_PER_WORD + 1)

static int c28x_transport_write_mem16_batch(struct target *target,
		uint32_t word_addr, const uint8_t *buffer, uint32_t words)
{
	uint8_t out[C28X_WRITE_BATCH_SCANS][sizeof(uint64_t)];
	uint8_t in[C28X_WRITE_BATCH_SCANS][sizeof(uint64_t)];
	struct scan_field fields[C28X_WRITE_BATCH_SCANS];
	uint32_t done = 0;
	int retval;

	while (done < words) {
		uint32_t batch = words - done;
		if (batch > C28X_WRITE_BATCH_WORDS)
			batch = C28X_WRITE_BATCH_WORDS;

		memset(fields, 0, sizeof(fields));

		fields[0].num_bits = C28X_IR_LEN;
		fields[0].out_value = out[0];
		fields[0].in_value = in[0];
		c28x_fill_scan_out(out[0], C28X_IR_BYPASS, 0);
		jtag_add_ir_scan_noverify(target->tap, &fields[0], TAP_IDLE);
		jtag_add_runtest(16, TAP_IDLE);

		for (uint32_t i = 0; i < batch; i++) {
			uint32_t scan = 1 + i * C28X_WRITE_SCANS_PER_WORD;
			uint16_t value = (uint16_t)buffer[(done + i) * 2] |
				((uint16_t)buffer[(done + i) * 2 + 1] << 8);

			for (unsigned int j = 0; j < C28X_WRITE_SCANS_PER_WORD; j++) {
				fields[scan + j].num_bits = C28X_IR_LEN;
				fields[scan + j].out_value = out[scan + j];
				fields[scan + j].in_value = in[scan + j];
			}

			c28x_fill_scan_out(out[scan], C28X_IR_SYS_ACC_WD, value);
			jtag_add_ir_scan_noverify(target->tap, &fields[scan], TAP_IDLE);
			jtag_add_runtest(16, TAP_IDLE);

			c28x_fill_scan_out(out[scan + 1], C28X_IR_SYS_ACC_WD, value);
			jtag_add_ir_scan_noverify(target->tap, &fields[scan + 1], TAP_IDLE);
			jtag_add_runtest(16, TAP_IDLE);

			c28x_fill_scan_out(out[scan + 2], C28X_IR_SYS_ACC_W16,
				c28x_mu_address(C28X_MU_MUCYC_DATA, word_addr + done + i));
			jtag_add_ir_scan_noverify(target->tap, &fields[scan + 2], TAP_IDLE);
			jtag_add_runtest(16, TAP_IDLE);

			c28x_fill_scan_out(out[scan + 3], C28X_IR_SYS_ACC_W16,
				c28x_mu_address(C28X_MU_MUCYC_DATA, word_addr + done + i));
			jtag_add_ir_scan_noverify(target->tap, &fields[scan + 3], TAP_IDLE);
			jtag_add_runtest(16, TAP_IDLE);

			c28x_fill_scan_out(out[scan + 4], C28X_IR_BYPASS, 0);
			jtag_add_ir_scan_noverify(target->tap, &fields[scan + 4], TAP_IDLE);
			jtag_add_runtest(16, TAP_IDLE);
		}

		retval = jtag_execute_queue();
		if (retval != ERROR_OK)
			return retval;

		for (uint32_t i = 0; i < batch; i++) {
			uint32_t scan = 1 + i * C28X_WRITE_SCANS_PER_WORD;
			uint8_t wd0_status = c28x_scan_msr(in[scan + 1]);
			uint8_t wd1_status = c28x_scan_msr(in[scan + 2]);
			uint8_t w0_status = c28x_scan_msr(in[scan + 3]);
			uint8_t w1_status = c28x_scan_msr(in[scan + 4]);
			bool wd_accepted = !(wd0_status & 1) || !(wd1_status & 1);
			bool committed = !(w0_status & 1) || !(w1_status & 1);

			if (!wd_accepted || !committed) {
				uint16_t value = (uint16_t)buffer[(done + i) * 2] |
					((uint16_t)buffer[(done + i) * 2 + 1] << 8);
				LOG_DEBUG("C28x batched write fallback at 0x%08" PRIx32
					" (WD MSR=0x%02x/0x%02x commit MSR=0x%02x/0x%02x)",
					word_addr + done + i, wd0_status, wd1_status,
					w0_status, w1_status);
				retval = c28x_scan_write_command(target, C28X_IR_SYS_ACC_W16,
					c28x_mu_address(C28X_MU_MUCYC_DATA, word_addr + done + i), value);
				if (retval != ERROR_OK)
					return retval;
			}
		}
		done += batch;
	}
	return ERROR_OK;
}

static uint32_t c28x_reg_scan_index(unsigned int regnum)
{
	switch (regnum) {
	case C28X_REG_PC:
		return C28X_IDX_IC;
	case C28X_REG_SP:
		return C28X_IDX_SP;
	case C28X_REG_ACC:
		return C28X_IDX_ACC;
	case C28X_REG_P:
		return C28X_IDX_P;
	case C28X_REG_XT:
		return C28X_IDX_XT;
	case C28X_REG_ST0:
		return C28X_IDX_ST0;
	case C28X_REG_ST1:
		return C28X_IDX_ST1;
	case C28X_REG_XAR0:
	case C28X_REG_XAR1:
	case C28X_REG_XAR2:
	case C28X_REG_XAR3:
	case C28X_REG_XAR4:
	case C28X_REG_XAR5:
	case C28X_REG_XAR6:
	case C28X_REG_XAR7:
		return C28X_IDX_XAR0 + regnum - C28X_REG_XAR0;
	case C28X_REG_IER:
		return C28X_IDX_IER;
	case C28X_REG_IFR:
		return C28X_IDX_IFR;
	case C28X_REG_DP:
		return C28X_IDX_DP;
	case C28X_REG_DBGIER:
		return C28X_IDX_DBGIER;
	case C28X_REG_RPC:
		return C28X_IDX_RPC;
	default:
		return UINT32_MAX;
	}
}

static int c28x_transport_read_reg(struct target *target, unsigned int regnum,
		uint32_t *value)
{
	uint32_t index = c28x_reg_scan_index(regnum);
	uint32_t width;
	uint32_t data = 0;
	int retval;

	if (index == UINT32_MAX || regnum >= C28X_NUM_REGS)
		return ERROR_COMMAND_ARGUMENT_INVALID;
	width = c28x_reg_descs[regnum].bits;
	retval = c28x_transport_required(target, "register read");
	if (retval != ERROR_OK)
		return retval;

	retval = c28x_scan_read_command(target,
		width > 16 ? C28X_IR_SYS_ACC_R32 : C28X_IR_SYS_ACC_R16,
		c28x_mu_address(C28X_MU_MUCYC_REGISTER, index), &data);
	if (retval != ERROR_OK)
		return retval;

	*value = data;
	return ERROR_OK;
}

static int c28x_transport_write_reg(struct target *target, unsigned int regnum,
		uint32_t value)
{
	uint32_t index = c28x_reg_scan_index(regnum);
	uint32_t width;
	int retval;

	if (index == UINT32_MAX || regnum >= C28X_NUM_REGS)
		return ERROR_COMMAND_ARGUMENT_INVALID;
	width = c28x_reg_descs[regnum].bits;
	retval = c28x_transport_required(target, "register write");
	if (retval != ERROR_OK)
		return retval;

	return c28x_scan_write_command(target,
		width > 16 ? C28X_IR_SYS_ACC_W32 : C28X_IR_SYS_ACC_W16,
		c28x_mu_address(C28X_MU_MUCYC_REGISTER, index), value);
}

static int c28x_check_really_halted(struct target *target, const char *op);

static int c28x_transport_read_mem16(struct target *target, uint32_t word_addr,
		uint16_t *value)
{
	uint32_t data = 0;
	int retval;

	retval = c28x_transport_required(target, "16-bit memory read");
	if (retval != ERROR_OK)
		return retval;
	retval = c28x_check_really_halted(target, "16-bit memory read");
	if (retval != ERROR_OK)
		return retval;
	retval = c28x_scan_read_command(target, C28X_IR_SYS_ACC_R16,
		c28x_mu_address(C28X_MU_MUCYC_DATA, word_addr), &data);
	if (retval != ERROR_OK)
		return retval;

	*value = (uint16_t)data;
	return ERROR_OK;
}

/* Batched reads replicate the single-word FIFO protocol with four scans per
 * word.  The first memory-unit word captured for an address is discarded
 * because it can be the trailing result of the preceding read; the second is
 * the first word guaranteed to belong to the requested address.  Scans are
 * queued in one batch, so this remains much faster than the round-trip-per-scan
 * implementation even though it uses conservative repetition.  Any word that
 * does not produce two memory-unit captures is reread through the slow
 * interlocked path. */
#define C28X_READ_BATCH_WORDS 8
#define C28X_READ_SCANS_PER_WORD 4
#define C28X_READ_BATCH_DRAIN_SCANS 2
#define C28X_READ_BATCH_SCANS 	(C28X_READ_BATCH_WORDS * C28X_READ_SCANS_PER_WORD + C28X_READ_BATCH_DRAIN_SCANS)

static int c28x_transport_read_mem16_batch(struct target *target,
		uint32_t word_addr, uint8_t *buffer, uint32_t words)
{
	uint8_t out[C28X_READ_BATCH_SCANS][sizeof(uint64_t)];
	uint8_t in[C28X_READ_BATCH_SCANS][sizeof(uint64_t)];
	struct scan_field fields[C28X_READ_BATCH_SCANS];
	uint32_t done = 0;
	int retval;

	while (done < words) {
		uint32_t batch = words - done;
		if (batch > C28X_READ_BATCH_WORDS)
			batch = C28X_READ_BATCH_WORDS;

		memset(fields, 0, sizeof(fields));
		for (uint32_t i = 0; i < batch; i++) {
			for (unsigned int j = 0; j < C28X_READ_SCANS_PER_WORD; j++) {
				uint32_t scan = i * C28X_READ_SCANS_PER_WORD + j;
				fields[scan].num_bits = C28X_IR_LEN;
				fields[scan].out_value = out[scan];
				fields[scan].in_value = in[scan];
				c28x_fill_scan_out(out[scan], C28X_IR_SYS_ACC_R16,
					c28x_mu_address(C28X_MU_MUCYC_DATA, word_addr + done + i));
				jtag_add_ir_scan_noverify(target->tap, &fields[scan], TAP_IDLE);
				jtag_add_runtest(16, TAP_IDLE);
			}
		}
		for (unsigned int j = 0; j < C28X_READ_BATCH_DRAIN_SCANS; j++) {
			uint32_t scan = batch * C28X_READ_SCANS_PER_WORD + j;
			fields[scan].num_bits = C28X_IR_LEN;
			fields[scan].out_value = out[scan];
			fields[scan].in_value = in[scan];
			c28x_fill_scan_out(out[scan], C28X_IR_BYPASS, 0);
			jtag_add_ir_scan_noverify(target->tap, &fields[scan], TAP_IDLE);
			jtag_add_runtest(16, TAP_IDLE);
		}

		retval = jtag_execute_queue();
		if (retval != ERROR_OK)
			return retval;

		for (uint32_t i = 0; i < batch; i++) {
			uint16_t memory_words[C28X_READ_SCANS_PER_WORD];
			unsigned int memory_count = 0;

			for (unsigned int j = 0; j < C28X_READ_SCANS_PER_WORD; j++) {
				uint32_t scan = i * C28X_READ_SCANS_PER_WORD + j;
				uint8_t msr = c28x_scan_msr(in[scan]);
				if (((msr >> 3) & 0x7) == 1)
					memory_words[memory_count++] =
						(uint16_t)buf_get_u32(in[scan], 0, 32);
			}

			uint16_t value;
			if (memory_count >= 2) {
				value = memory_words[1];
			} else {
				LOG_DEBUG("C28x batched read fallback at 0x%08" PRIx32
					" (memory captures=%u)",
					word_addr + done + i, memory_count);
				retval = c28x_transport_read_mem16(target,
						word_addr + done + i, &value);
				if (retval != ERROR_OK)
					return retval;
			}
			buffer[(done + i) * 2] = (uint8_t)(value & 0xff);
			buffer[(done + i) * 2 + 1] = (uint8_t)(value >> 8);
		}
		done += batch;
	}
	return ERROR_OK;
}

static int c28x_transport_write_mem16(struct target *target, uint32_t word_addr,
		uint16_t value)
{
	int retval;

	retval = c28x_transport_required(target, "16-bit memory write");
	if (retval != ERROR_OK)
		return retval;
	return c28x_scan_write_command(target, C28X_IR_SYS_ACC_W16,
		c28x_mu_address(C28X_MU_MUCYC_DATA, word_addr), value);
}

static int c28x_core_reg_get(struct reg *reg)
{
	struct c28x_core_reg *reg_info = reg->arch_info;
	struct c28x_common *c28x = reg_info->c28x;
	uint32_t value = 0;

	if (c28x->target->state != TARGET_HALTED) {
		LOG_DEBUG("C28x register %s requested while target is not halted", reg->name);
		return ERROR_TARGET_NOT_HALTED;
	}

	int retval = c28x_transport_read_reg(c28x->target, reg_info->ti_id, &value);
	if (retval != ERROR_OK)
		return retval;

	buf_set_u32(reg->value, 0, reg->size, value);
	reg->valid = true;
	reg->dirty = false;
	return ERROR_OK;
}

static int c28x_core_reg_set(struct reg *reg, uint8_t *buf)
{
	struct c28x_core_reg *reg_info = reg->arch_info;
	struct c28x_common *c28x = reg_info->c28x;
	uint32_t value;

	if (c28x->target->state != TARGET_HALTED)
		return ERROR_TARGET_NOT_HALTED;

	value = buf_get_u32(buf, 0, reg->size);
	int retval = c28x_transport_write_reg(c28x->target, reg_info->ti_id, value);
	if (retval != ERROR_OK)
		return retval;

	buf_set_u32(reg->value, 0, reg->size, value);
	reg->valid = true;
	reg->dirty = false;
	return ERROR_OK;
}

static const struct reg_arch_type c28x_reg_type = {
	.get = c28x_core_reg_get,
	.set = c28x_core_reg_set,
};

static enum reg_type c28x_gdb_reg_type(unsigned int regnum)
{
	return c28x_reg_descs[regnum].bits == 16 ? REG_TYPE_INT16 : REG_TYPE_INT32;
}

static const char *c28x_gdb_feature(unsigned int regnum)
{
	switch (regnum) {
	case C28X_REG_ACC:
	case C28X_REG_P:
	case C28X_REG_XT:
		return C28X_GDB_DATA_FEATURE;
	case C28X_REG_XAR0:
	case C28X_REG_XAR1:
	case C28X_REG_XAR2:
	case C28X_REG_XAR3:
	case C28X_REG_XAR4:
	case C28X_REG_XAR5:
	case C28X_REG_XAR6:
	case C28X_REG_XAR7:
		return C28X_GDB_ADDRESS_FEATURE;
	default:
		return C28X_GDB_CONTROL_FEATURE;
	}
}

static void c28x_free_reg_cache_storage(struct reg_cache *cache)
{
	if (!cache)
		return;

	if (cache->reg_list) {
		for (unsigned int i = 0; i < cache->num_regs; i++) {
			free(cache->reg_list[i].feature);
			free(cache->reg_list[i].reg_data_type);
		}
		free(cache->reg_list);
	}
	free(cache);
}

static struct reg_cache *c28x_build_reg_cache(struct target *target)
{
	struct c28x_common *c28x = target_to_c28x(target);
	struct reg_cache *cache = calloc(1, sizeof(*cache));
	struct reg *regs = calloc(C28X_NUM_REGS, sizeof(*regs));
	struct c28x_core_reg *info = calloc(C28X_NUM_REGS, sizeof(*info));
	uint8_t *values = calloc(C28X_NUM_REGS, C28X_REG_BYTES);

	if (!cache || !regs || !info || !values) {
		free(cache);
		free(regs);
		free(info);
		free(values);
		return NULL;
	}

	cache->name = "C28x registers";
	cache->num_regs = C28X_NUM_REGS;
	cache->reg_list = regs;

	for (unsigned int i = 0; i < C28X_NUM_REGS; i++) {
		info[i].c28x = c28x;
		info[i].num = i;
		info[i].ti_id = c28x_reg_descs[i].ti_id;
		info[i].name = c28x_reg_descs[i].name;

		regs[i].name = c28x_reg_descs[i].name;
		regs[i].number = i;
		regs[i].size = c28x_reg_descs[i].bits;
		regs[i].value = values + i * C28X_REG_BYTES;
		regs[i].dirty = false;
		regs[i].valid = false;
		regs[i].exist = true;
		regs[i].hidden = false;
		regs[i].caller_save = !strcmp(c28x_reg_descs[i].group, "general");
		regs[i].group = c28x_reg_descs[i].group;
		regs[i].arch_info = &info[i];
		regs[i].type = &c28x_reg_type;

		regs[i].feature = calloc(1, sizeof(struct reg_feature));
		regs[i].reg_data_type = calloc(1, sizeof(struct reg_data_type));
		if (!regs[i].feature || !regs[i].reg_data_type) {
			c28x_free_reg_cache_storage(cache);
			free(info);
			free(values);
			return NULL;
		}
		regs[i].feature->name = c28x_gdb_feature(i);
		regs[i].reg_data_type->type = c28x_gdb_reg_type(i);
	}

	c28x->core_cache = cache;
	c28x->reg_values = values;
	c28x->reg_info = info;
	return cache;
}

static bool c28x_memory_ready(struct target *target)
{
	return target->state == TARGET_HALTED;
}

/* Memory-unit register reads never complete while the CPU pipeline is
 * running; they are accepted once and then wedge the unit with CFAIL set.
 * Verify the real run state through SSR before issuing memory-unit work. */
static int c28x_check_really_halted(struct target *target, const char *op)
{
	uint32_t status = 0;
	int retval = c28x_scan_status(target, &status);

	if (retval != ERROR_OK)
		return retval;
	if ((status & C28X_SSR_RSM_MASK) != 0) {
		LOG_DEBUG("C28x %s requested while CPU not halted (SSR=0x%08" PRIx32 ")",
			op, status);
		return ERROR_TARGET_NOT_HALTED;
	}
	return ERROR_OK;
}

/* Classic C28x analysis units are memory-mapped in low data memory
 * (SPRA820).  WP0 is at 0x848 and WP1 is at 0x828.  JTAG accesses use
 * the maximum-data-memory MUCYC encoding so the memory unit can reach the
 * analysis-register block rather than ordinary unimplemented data space. */
#define C28X_AU0_BASE             0x0848
#define C28X_AU1_BASE             0x0828
#define C28X_AU_MASK_OFFSET       0x0
#define C28X_AU_REF_OFFSET        0x2
#define C28X_AU_EVT_CNTL_OFFSET   0x6
#define C28X_AU_EVT_ID_OFFSET     0x7
#define C28X_AU_OWNER_DEBUGGER    0x8000
#define C28X_AU_OWNER_MASK        0xc000
#define C28X_AU_CNTL_CLAIM        0x0001
#define C28X_AU_CNTL_RELEASE      0x0000

static uint32_t c28x_analysis_base(unsigned int slot);
static int c28x_analysis_read16(struct target *target, uint32_t address,
		uint16_t *value);

static enum target_debug_reason c28x_halt_reason(struct target *target)
{
	/* A completed single-shot analysis watchpoint changes its resource
	 * control state from enabled (2) to complete (3). */
	for (struct watchpoint *wp = target->watchpoints; wp; wp = wp->next) {
		if (!wp->is_set || wp->number >= C28X_MAX_HW_WATCHPOINTS)
			continue;
		uint16_t control = 0;
		uint32_t base = c28x_analysis_base(wp->number);
		if (c28x_analysis_read16(target, base + C28X_AU_EVT_CNTL_OFFSET,
					&control) == ERROR_OK && (control & 3) == 3)
			return DBG_REASON_WATCHPOINT;
	}

	/* ESTOP0 does not increment PC on C28x.  The scan status does not expose
	 * a useful software-breakpoint cause bit, so identify the common case by
	 * comparing the halted PC with the active software breakpoint list.  The
	 * same PC comparison also identifies analysis-unit hardware breakpoints. */
	if (target->breakpoints) {
		uint32_t pc = 0;
		if (c28x_transport_read_reg(target, C28X_REG_PC, &pc) == ERROR_OK &&
				breakpoint_find(target, pc))
			return DBG_REASON_BREAKPOINT;
	}
	return DBG_REASON_DBGRQ;
}

static int c28x_poll(struct target *target)
{
	struct c28x_common *c28x = target_to_c28x(target);
	enum target_state previous_state = target->state;
	uint32_t status = 0;
	int retval;

	if (!c28x || !c28x->transport_enabled)
		return ERROR_OK;

	retval = c28x_scan_status(target, &status);
	if (retval != ERROR_OK)
		return retval;

	switch ((status & C28X_SSR_RSM_MASK) >> C28X_SSR_RSM_SHIFT) {
	case 0:
	case 1:
		target->state = TARGET_HALTED;
		if (previous_state != TARGET_HALTED)
			target->debug_reason = c28x_halt_reason(target);
		break;
	case 2:
	case 3:
		target->state = TARGET_RUNNING;
		target->debug_reason = DBG_REASON_NOTHALTED;
		break;
	default:
		target->state = TARGET_UNKNOWN;
		target->debug_reason = DBG_REASON_UNDEFINED;
		break;
	}

	/* OpenOCD's GDB server is driven by target events, not merely by the
	 * cached target state.  Without this transition callback a target that
	 * halts after 'continue' is visible to polling but the pending RSP reply
	 * is never emitted. */
	if (target->state == TARGET_HALTED &&
			(previous_state == TARGET_RUNNING ||
			 previous_state == TARGET_DEBUG_RUNNING ||
			 previous_state == TARGET_RESET)) {
		register_cache_invalidate(target->reg_cache);
		retval = target_call_event_callbacks(target, TARGET_EVENT_HALTED);
		if (retval != ERROR_OK)
			return retval;
	}

	return ERROR_OK;
}

static int c28x_arch_state(struct target *target)
{
	struct c28x_common *c28x = target_to_c28x(target);

	LOG_USER("target halted due to %s, C28x status=0x%08" PRIx32,
		debug_reason_name(target), c28x ? c28x->status_value : 0);
	return ERROR_OK;
}

static int c28x_halt(struct target *target)
{
	struct c28x_common *c28x = target_to_c28x(target);
	int retval;

	if (target->state == TARGET_HALTED)
		return ERROR_OK;

	retval = c28x_transport_required(target, "halt");
	if (retval != ERROR_OK)
		return retval;
	retval = c28x_execute_directive(target, C28X_MF0_EXE_HALT, false);
	if (retval != ERROR_OK)
		return retval;

	bool stopped = false;
	for (unsigned int attempt = 0; attempt < 64; attempt++) {
		uint32_t status = 0;
		retval = c28x_scan_status(target, &status);
		if (retval != ERROR_OK)
			return retval;
		/* RSM only reflects the *commanded* execution state (SPRUF82); the
		 * CPU has truly stopped only when MSR:STOPPED is set.  MSR bit2
		 * is RTMODE, not a stopped indication.  Issuing memory-unit
		 * commands before STOPPED wedges JXSM/FXSM. */
		if ((status & C28X_SSR_RSM_MASK) == 0) {
			stopped = true;
			break;
		}
		if (attempt == 63) {
			LOG_ERROR("C28x did not enter halt state (SSR=0x%08" PRIx32 ", MSR=0x%02x)",
				status, c28x->msr_value);
			return ERROR_FAIL;
		}
		/* While SYNC_LOSS is latched, execution-control writes are ignored
		 * entirely (observed on F28M35x hardware after free-running the
		 * CPU: SSR bit19 set, MF0 writes dropped, RSM stuck at EXE_CONT).
		 * Clear it first and only then reissue the halt directive. */
		if (status & C28X_SSR_SYNC_LOSS) {
			int rc = c28x_clear_sync_loss(target);
			if (rc != ERROR_OK)
				return rc;
		}
		if ((attempt & 3) == 3) {
			int rc = c28x_execute_directive(target, C28X_MF0_EXE_HALT, false);
			if (rc != ERROR_OK)
				return rc;
		}
	}
	if (stopped)
		c28x_clear_sync_loss(target);

	target->state = TARGET_HALTED;
	target->debug_reason = DBG_REASON_DBGRQ;
	register_cache_invalidate(target->reg_cache);
	return target_call_event_callbacks(target, TARGET_EVENT_HALTED);
}

static int c28x_step_internal(struct target *target, bool current, target_addr_t address);
static int c28x_add_soft_breakpoint(struct target *target, struct breakpoint *bp);
static int c28x_remove_soft_breakpoint(struct target *target, struct breakpoint *bp);
static int c28x_analysis_program(struct target *target, unsigned int slot,
		uint32_t reference, uint32_t mask, uint16_t control);
static int c28x_analysis_release(struct target *target, unsigned int slot);

static uint16_t c28x_analysis_bp_control(unsigned int slot)
{
	return slot == 0 ? 0x0422 : 0x042a;
}

static uint16_t c28x_analysis_wp_control(enum watchpoint_rw rw, unsigned int slot)
{
	if (rw == WPT_WRITE)
		return slot == 0 ? 0x0c2a : 0x0c3a;
	return slot == 0 ? 0x1426 : 0x1432;
}

static int c28x_analysis_rearm_watchpoints(struct target *target)
{
	for (struct watchpoint *wp = target->watchpoints; wp; wp = wp->next) {
		if (!wp->is_set || wp->number >= C28X_MAX_HW_WATCHPOINTS)
			continue;

		uint16_t control = 0;
		uint32_t base = c28x_analysis_base(wp->number);
		int retval = c28x_analysis_read16(target,
				base + C28X_AU_EVT_CNTL_OFFSET, &control);
		if (retval != ERROR_OK)
			return retval;
		if ((control & 3) != 3)
			continue;

		uint32_t words = wp->length / 2;
		retval = c28x_analysis_program(target, wp->number,
				(uint32_t)wp->address, words - 1,
				c28x_analysis_wp_control(wp->rw, wp->number));
		if (retval != ERROR_OK)
			return retval;
	}
	return ERROR_OK;
}

static int c28x_resume(struct target *target, bool current, target_addr_t address,
		bool handle_breakpoints, bool debug_execution)
{
	struct reg *pc;
	target_addr_t resume_pc = address;
	int retval;

	retval = c28x_transport_required(target, "resume");
	if (retval != ERROR_OK)
		return retval;

	if (!current) {
		pc = register_get_by_name(target->reg_cache, "PC", true);
		if (!pc)
			return ERROR_FAIL;
		uint8_t buf[4] = { 0 };
		buf_set_u32(buf, 0, 32, address);
		retval = c28x_core_reg_set(pc, buf);
		if (retval != ERROR_OK)
			return retval;
	} else {
		uint32_t value = 0;
		retval = c28x_transport_read_reg(target, C28X_REG_PC, &value);
		if (retval != ERROR_OK)
			return retval;
		resume_pc = value;
	}

	/* ESTOP0 does not increment PC.  Analysis breakpoints also stop before
	 * their instruction executes.  In either case, resuming with breakpoint
	 * handling requires one step with the breakpoint disabled; otherwise the
	 * breakpoint immediately re-triggers at the same PC and 'continue' can
	 * never make forward progress. */
	if (handle_breakpoints && !debug_execution) {
		struct breakpoint *bp = breakpoint_find(target, resume_pc);
		if (bp && bp->type == BKPT_SOFT && bp->is_set) {
			retval = c28x_remove_soft_breakpoint(target, bp);
			if (retval == ERROR_OK)
				retval = c28x_step_internal(target, true, 0);

			int retval2 = c28x_add_soft_breakpoint(target, bp);
			if (retval == ERROR_OK)
				retval = retval2;
			if (retval != ERROR_OK)
				return retval;
		} else if (bp && bp->type == BKPT_HARD && bp->is_set &&
				bp->number < C28X_MAX_HW_BREAKPOINTS) {
			uint16_t control = c28x_analysis_bp_control(bp->number);
			retval = c28x_analysis_release(target, bp->number);
			if (retval == ERROR_OK)
				retval = c28x_step_internal(target, true, 0);

			int retval2 = c28x_analysis_program(target, bp->number,
					(uint32_t)bp->address, 0, control);
			if (retval == ERROR_OK)
				retval = retval2;
			if (retval != ERROR_OK)
				return retval;
		}
	}

	retval = c28x_analysis_rearm_watchpoints(target);
	if (retval != ERROR_OK)
		return retval;

	retval = c28x_execute_directive(target, C28X_MF0_EXE_COND, true);
	if (retval != ERROR_OK)
		return retval;

	target->state = debug_execution ? TARGET_DEBUG_RUNNING : TARGET_RUNNING;
	target->debug_reason = DBG_REASON_NOTHALTED;
	register_cache_invalidate(target->reg_cache);
	return ERROR_OK;
}

static int c28x_step_internal(struct target *target, bool current, target_addr_t address)
{
	struct c28x_common *c28x = target_to_c28x(target);
	int retval;

	retval = c28x_transport_required(target, "single-step");
	if (retval != ERROR_OK)
		return retval;

	if (!current) {
		struct reg *pc = register_get_by_name(target->reg_cache, "PC", true);
		uint8_t buf[4] = { 0 };
		if (!pc)
			return ERROR_FAIL;
		buf_set_u32(buf, 0, 32, address);
		retval = c28x_core_reg_set(pc, buf);
		if (retval != ERROR_OK)
			return retval;
	}

	retval = c28x_analysis_rearm_watchpoints(target);
	if (retval != ERROR_OK)
		return retval;

	retval = c28x_execute_directive(target, C28X_MF0_EXE_STEP, false);
	if (retval != ERROR_OK)
		return retval;

	bool stopped = false;
	for (unsigned int attempt = 0; attempt < 64; attempt++) {
		uint32_t status = 0;
		retval = c28x_scan_status(target, &status);
		if (retval != ERROR_OK)
			return retval;
		if ((status & C28X_SSR_RSM_MASK) == 0) {
			stopped = true;
			break;
		}
		if (status & C28X_SSR_SYNC_LOSS) {
			retval = c28x_clear_sync_loss(target);
			if (retval != ERROR_OK)
				return retval;
		}
	}
	if (!stopped) {
		LOG_ERROR("C28x single-step did not complete (SSR=0x%08" PRIx32 ", MSR=0x%02x)",
			c28x->status_value, c28x->msr_value);
		return ERROR_FAIL;
	}
	c28x_clear_sync_loss(target);

	target->state = TARGET_HALTED;
	target->debug_reason = DBG_REASON_SINGLESTEP;
	register_cache_invalidate(target->reg_cache);
	return ERROR_OK;
}

static int c28x_step(struct target *target, bool current, target_addr_t address,
		bool handle_breakpoints)
{
	(void)handle_breakpoints;

	int retval = c28x_step_internal(target, current, address);
	if (retval != ERROR_OK)
		return retval;
	return target_call_event_callbacks(target, TARGET_EVENT_HALTED);
}

static int c28x_read_memory(struct target *target, target_addr_t address,
		uint32_t size, uint32_t count, uint8_t *buffer);
static int c28x_write_memory(struct target *target, target_addr_t address,
		uint32_t size, uint32_t count, const uint8_t *buffer);

static int c28x_write_word(struct target *target, uint32_t address, uint16_t value)
{
	uint8_t buf[2];

	h_u16_to_le(buf, value);
	return c28x_write_memory(target, address, 2, 1, buf);
}

static int c28x_assert_reset(struct target *target)
{
	struct c28x_common *c28x = target_to_c28x(target);
	int retval;

	if (!c28x || !c28x->transport_enabled) {
		target->state = TARGET_RESET;
		register_cache_invalidate(target->reg_cache);
		return ERROR_OK;
	}

	/* Debug memory writes need a halted CPU. */
	if (target->state != TARGET_HALTED) {
		retval = c28x_halt(target);
		if (retval != ERROR_OK)
			return retval;
	}

	/* For reset-halt the boot ROM waits (WAIT_BOOT) until deassert_reset
	 * has stopped the CPU and moved it back to the reset vector. */
	retval = c28x_write_word(target, C28X_EMU_KEY, C28X_EMU_KEY_VALID);
	if (retval == ERROR_OK)
		retval = c28x_write_word(target, C28X_EMU_BMODE,
				target->reset_halt ? C28X_EMU_BMODE_WAIT : c28x->emu_bmode);
	if (retval == ERROR_OK)
		retval = c28x_write_word(target, C28X_WDCR, 0x0000);
	if (retval != ERROR_OK)
		return retval;

	target->state = TARGET_RESET;
	register_cache_invalidate(target->reg_cache);
	return ERROR_OK;
}

static int c28x_deassert_reset(struct target *target)
{
	struct c28x_common *c28x = target_to_c28x(target);
	int retval;

	if (!target->reset_halt) {
		target->state = TARGET_RUNNING;
		target->debug_reason = DBG_REASON_NOTHALTED;
		return ERROR_OK;
	}

	/* On Concerto the C28x reset is a side effect of the master
	 * subsystem reset.  The control subsystem boot ROM needs a short
	 * amount of time before the SPRUF82 execution-control machine can
	 * accept EXE_HALT; attempting the halt immediately after the M3
	 * deasserts reset intermittently leaves RSM in EXE_CONT. */
	usleep(1000000);
	retval = c28x_halt(target);
	if (retval != ERROR_OK || !c28x || !c28x->transport_enabled)
		return retval;

	/* The CPU is parked in the boot ROM's WAIT_BOOT loop.  Restart it at
	 * the reset vector with the boot mode the application needs, so a
	 * resume runs the boot ROM from the start, exactly as after a reset. */
	uint8_t vec[4];
	retval = c28x_read_memory(target, C28X_RESET_VECTOR, 2, 2, vec);
	if (retval == ERROR_OK)
		retval = c28x_write_word(target, C28X_EMU_BMODE, c28x->emu_bmode);
	if (retval != ERROR_OK)
		return retval;

	uint32_t pc = (le_to_h_u16(vec) | ((uint32_t)le_to_h_u16(vec + 2) << 16)) & 0x3fffff;
	static const struct {
		enum c28x_regnum reg;
		uint32_t value;
	} reset_regs[] = {
		{ C28X_REG_SP, C28X_RESET_SP },
		{ C28X_REG_ST0, 0 },
		{ C28X_REG_ST1, C28X_RESET_ST1 },
		{ C28X_REG_IER, 0 },
		{ C28X_REG_DBGIER, 0 },
	};
	for (unsigned int i = 0; i < ARRAY_SIZE(reset_regs) && retval == ERROR_OK; i++)
		retval = c28x_transport_write_reg(target, reset_regs[i].reg, reset_regs[i].value);
	if (retval == ERROR_OK)
		retval = c28x_transport_write_reg(target, C28X_REG_PC, pc);
	register_cache_invalidate(target->reg_cache);
	if (retval != ERROR_OK)
		return retval;

	LOG_TARGET_DEBUG(target, "reset halt at reset vector 0x%06" PRIx32, pc);
	target->debug_reason = DBG_REASON_DBGRQ;
	return ERROR_OK;
}

static int c28x_soft_reset_halt(struct target *target)
{
	int retval = c28x_assert_reset(target);
	if (retval != ERROR_OK)
		return retval;
	retval = c28x_deassert_reset(target);
	if (retval != ERROR_OK)
		return retval;
	return c28x_halt(target);
}

static const char *c28x_get_gdb_arch(const struct target *target)
{
	const struct c28x_common *c28x = target->arch_info;
	return (c28x && c28x->gdb_arch) ? c28x->gdb_arch : C28X_DEFAULT_GDB_ARCH;
}

static int c28x_get_gdb_reg_list(struct target *target, struct reg **reg_list[],
		int *reg_list_size, enum target_register_class reg_class)
{
	(void)reg_class;

	*reg_list_size = C28X_NUM_REGS - 1;
	*reg_list = calloc(C28X_NUM_REGS - 1, sizeof(struct reg *));
	if (!*reg_list)
		return ERROR_FAIL;

	unsigned int out = 0;
	for (unsigned int i = 0; i < C28X_NUM_REGS; i++) {
		if (i == C28X_REG_RPTC)
			continue;
		(*reg_list)[out++] = &target->reg_cache->reg_list[i];
	}

	return ERROR_OK;
}

static int c28x_get_gdb_reg_list_noread(struct target *target,
		struct reg **reg_list[], int *reg_list_size,
		enum target_register_class reg_class)
{
	return c28x_get_gdb_reg_list(target, reg_list, reg_list_size, reg_class);
}

static int c28x_read_bytes_from_words(struct target *target, target_addr_t address,
		uint32_t count, uint8_t *buffer)
{
	uint32_t full_bytes = count & ~1u;
	int retval;

	if (full_bytes) {
		retval = c28x_transport_read_mem16_batch(target, (uint32_t)address,
				buffer, full_bytes / 2);
		if (retval != ERROR_OK)
			return retval;
	}

	if (count & 1) {
		uint16_t value;
		retval = c28x_transport_read_mem16(target,
				(uint32_t)(address + full_bytes / 2), &value);
		if (retval != ERROR_OK)
			return retval;
		buffer[count - 1] = (uint8_t)value;
	}
	return ERROR_OK;
}

static int c28x_write_bytes_to_words(struct target *target, target_addr_t address,
		uint32_t count, const uint8_t *buffer)
{
	uint32_t full_bytes = count & ~1u;
	int retval;

	if (full_bytes) {
		retval = c28x_transport_write_mem16_batch(target, (uint32_t)address,
				buffer, full_bytes / 2);
		if (retval != ERROR_OK)
			return retval;
	}

	if (count & 1) {
		uint32_t word_addr = (uint32_t)(address + full_bytes / 2);
		uint16_t value;

		retval = c28x_transport_read_mem16(target, word_addr, &value);
		if (retval != ERROR_OK)
			return retval;
		value = (uint16_t)((value & 0xff00) | buffer[count - 1]);
		retval = c28x_transport_write_mem16(target, word_addr, value);
		if (retval != ERROR_OK)
			return retval;
	}
	return ERROR_OK;
}

/* Software breakpoints replace one C28x instruction word with ESTOP0.  Memory
 * buffers are contiguous little-endian byte streams regardless of whether the
 * caller used size 1, 2, or 4, so an active breakpoint at a target word address
 * always maps to byte offset 2 * (bp_address - read_address).  Hide the patch
 * from external reads while keeping raw transport accesses for breakpoint
 * maintenance. */
static void c28x_hide_soft_breakpoints(struct target *target, target_addr_t address,
		uint32_t byte_count, uint8_t *buffer)
{
	for (struct breakpoint *bp = target->breakpoints; bp; bp = bp->next) {
		if (bp->type != BKPT_SOFT || !bp->is_set || bp->address < address)
			continue;

		uint64_t byte_offset = (uint64_t)(bp->address - address) * 2;
		if (byte_offset >= byte_count)
			continue;

		uint32_t overlap = byte_count - (uint32_t)byte_offset;
		if (overlap > 2)
			overlap = 2;
		memcpy(buffer + byte_offset, bp->orig_instr, overlap);
	}
}

/* When a memory write overlaps an active software breakpoint, the bytes being
 * written are the caller's new original instructions.  Update the saved copy
 * but keep ESTOP0 physically present in target memory.  A partial one-byte
 * overlap can only be the low byte because C28x target addresses are word
 * addresses and memory streams are little-endian. */
static int c28x_patch_soft_breakpoint_writes(struct target *target,
		target_addr_t address, uint32_t byte_count, const uint8_t *buffer,
		const uint8_t **write_data, uint8_t **patched)
{
	uint8_t breakpoint_insn[2];

	*write_data = buffer;
	*patched = NULL;
	target_buffer_set_u16(target, breakpoint_insn, C28X_SOFT_BREAK_INSN);

	for (struct breakpoint *bp = target->breakpoints; bp; bp = bp->next) {
		if (bp->type != BKPT_SOFT || !bp->is_set || bp->address < address)
			continue;

		uint64_t byte_offset = (uint64_t)(bp->address - address) * 2;
		if (byte_offset >= byte_count)
			continue;

		uint32_t overlap = byte_count - (uint32_t)byte_offset;
		if (overlap > 2)
			overlap = 2;

		if (!*patched) {
			*patched = malloc(byte_count);
			if (!*patched)
				return ERROR_FAIL;
			memcpy(*patched, buffer, byte_count);
		}
		memcpy(bp->orig_instr, buffer + byte_offset, overlap);
		memcpy(*patched + byte_offset, breakpoint_insn, overlap);
		*write_data = *patched;
	}
	return ERROR_OK;
}

/* C28x memory is 16-bit word-addressed.  OpenOCD/GDB addresses on this target
 * are therefore C28x word addresses, while memory packet payloads remain byte
 * streams in which each 16-bit word is little-endian. */
static int c28x_read_memory(struct target *target, target_addr_t address,
		uint32_t size, uint32_t count, uint8_t *buffer)
{
	uint64_t byte_count64 = (uint64_t)size * count;
	int retval;

	if (target->state != TARGET_HALTED)
		return ERROR_TARGET_NOT_HALTED;

	if (size != 1 && size != 2 && size != 4)
		return ERROR_COMMAND_ARGUMENT_INVALID;
	if (byte_count64 > UINT32_MAX)
		return ERROR_COMMAND_ARGUMENT_INVALID;

	/* Size-2 and size-4 accesses are packed as the same contiguous
	 * little-endian byte stream as size-1 accesses on this word-addressed
	 * target, so all widths can use the batched transport. */
	retval = c28x_read_bytes_from_words(target, address,
			(uint32_t)byte_count64, buffer);
	if (retval == ERROR_OK)
		c28x_hide_soft_breakpoints(target, address,
			(uint32_t)byte_count64, buffer);
	return retval;
}

static int c28x_write_memory_inner(struct target *target, target_addr_t address,
		uint32_t size, uint32_t count, const uint8_t *buffer)
{
	uint64_t byte_count64 = (uint64_t)size * count;

	if (target->state != TARGET_HALTED)
		return ERROR_TARGET_NOT_HALTED;

	if (size != 1 && size != 2 && size != 4)
		return ERROR_COMMAND_ARGUMENT_INVALID;
	if (byte_count64 > UINT32_MAX)
		return ERROR_COMMAND_ARGUMENT_INVALID;

	return c28x_write_bytes_to_words(target, address,
			(uint32_t)byte_count64, buffer);
}

static int c28x_write_memory(struct target *target, target_addr_t address,
		uint32_t size, uint32_t count, const uint8_t *buffer)
{
	const uint8_t *write_data;
	uint8_t *patched;
	uint64_t byte_count64 = (uint64_t)size * count;
	int retval;

	if (byte_count64 > UINT32_MAX)
		return ERROR_COMMAND_ARGUMENT_INVALID;

	retval = c28x_patch_soft_breakpoint_writes(target, address,
			(uint32_t)byte_count64, buffer, &write_data, &patched);
	if (retval != ERROR_OK)
		return retval;

	retval = c28x_write_memory_inner(target, address, size, count, write_data);
	free(patched);
	return retval;
}

static int c28x_read_buffer(struct target *target, target_addr_t address,
		uint32_t size, uint8_t *buffer)
{
	return c28x_read_memory(target, address, 1, size, buffer);
}

static int c28x_write_buffer(struct target *target, target_addr_t address,
		uint32_t size, const uint8_t *buffer)
{
	return c28x_write_memory(target, address, 1, size, buffer);
}

static int c28x_add_soft_breakpoint(struct target *target, struct breakpoint *bp)
{
	uint16_t original;
	uint16_t verify;
	int retval;

	if (bp->length != 2) {
		LOG_ERROR("C28x software breakpoints must be two bytes (one 16-bit instruction word)");
		return ERROR_TARGET_RESOURCE_NOT_AVAILABLE;
	}

	retval = c28x_transport_read_mem16(target, (uint32_t)bp->address, &original);
	if (retval != ERROR_OK)
		return retval;
	target_buffer_set_u16(target, bp->orig_instr, original);

	retval = c28x_transport_write_mem16(target, (uint32_t)bp->address,
			C28X_SOFT_BREAK_INSN);
	if (retval != ERROR_OK)
		return retval;
	retval = c28x_transport_read_mem16(target, (uint32_t)bp->address, &verify);
	if (retval != ERROR_OK)
		return retval;

	if (verify != C28X_SOFT_BREAK_INSN) {
		c28x_transport_write_mem16(target, (uint32_t)bp->address, original);
		LOG_ERROR("C28x software breakpoint at " TARGET_ADDR_FMT " did not stick; memory is not writable RAM",
			bp->address);
		return ERROR_TARGET_RESOURCE_NOT_AVAILABLE;
	}

	bp->is_set = true;
	return ERROR_OK;
}

static int c28x_remove_soft_breakpoint(struct target *target, struct breakpoint *bp)
{
	uint16_t current;
	int retval;

	if (!bp->is_set)
		return ERROR_OK;

	retval = c28x_transport_read_mem16(target, (uint32_t)bp->address, &current);
	if (retval != ERROR_OK)
		return retval;

	if (current == C28X_SOFT_BREAK_INSN) {
		uint16_t original = target_buffer_get_u16(target, bp->orig_instr);
		retval = c28x_transport_write_mem16(target, (uint32_t)bp->address, original);
		if (retval != ERROR_OK)
			return retval;
	} else {
		LOG_WARNING("C28x software breakpoint at " TARGET_ADDR_FMT " was overwritten by the target; not restoring",
			bp->address);
	}

	bp->is_set = false;
	return ERROR_OK;
}

static uint32_t c28x_analysis_base(unsigned int slot)
{
	return slot == 0 ? C28X_AU0_BASE : C28X_AU1_BASE;
}

static int c28x_analysis_read16(struct target *target, uint32_t address,
		uint16_t *value)
{
	uint32_t data = 0;
	int retval = c28x_scan_read_command(target, C28X_IR_SYS_ACC_R16,
		c28x_mu_address(C28X_MU_MUCYC_DATA_MAX, address), &data);
	if (retval != ERROR_OK)
		return retval;
	*value = (uint16_t)data;
	return ERROR_OK;
}

static int c28x_analysis_write16(struct target *target, uint32_t address,
		uint16_t value)
{
	return c28x_scan_write_command(target, C28X_IR_SYS_ACC_W16,
		c28x_mu_address(C28X_MU_MUCYC_DATA_MAX, address), value);
}

static int c28x_analysis_write32(struct target *target, uint32_t address,
		uint32_t value)
{
	return c28x_scan_write_command(target, C28X_IR_SYS_ACC_W32,
		c28x_mu_address(C28X_MU_MUCYC_DATA_MAX, address), value);
}

static int c28x_analysis_release(struct target *target, unsigned int slot)
{
	return c28x_analysis_write16(target,
		c28x_analysis_base(slot) + C28X_AU_EVT_CNTL_OFFSET,
		C28X_AU_CNTL_RELEASE);
}

static int c28x_analysis_claim(struct target *target, unsigned int slot)
{
	uint32_t base = c28x_analysis_base(slot);
	int retval = c28x_analysis_write16(target,
			base + C28X_AU_EVT_CNTL_OFFSET, C28X_AU_CNTL_CLAIM);
	if (retval != ERROR_OK)
		return retval;

	for (unsigned int attempt = 0; attempt < 8; attempt++) {
		uint16_t id = 0;
		retval = c28x_analysis_read16(target, base + C28X_AU_EVT_ID_OFFSET, &id);
		if (retval != ERROR_OK)
			return retval;
		if ((id & C28X_AU_OWNER_MASK) == C28X_AU_OWNER_DEBUGGER)
			return ERROR_OK;
	}

	LOG_ERROR("C28x analysis unit %u is not available to the debugger", slot);
	return ERROR_TARGET_RESOURCE_NOT_AVAILABLE;
}

static int c28x_analysis_program(struct target *target, unsigned int slot,
		uint32_t reference, uint32_t mask, uint16_t control)
{
	uint32_t base = c28x_analysis_base(slot);
	int retval = c28x_analysis_claim(target, slot);
	if (retval != ERROR_OK)
		return retval;

	/* Masked address bits must be zero in MASK and one in REF (SPRA820). */
	retval = c28x_analysis_write32(target, base + C28X_AU_MASK_OFFSET, mask);
	if (retval == ERROR_OK)
		retval = c28x_analysis_write32(target, base + C28X_AU_REF_OFFSET,
				reference | mask);
	if (retval == ERROR_OK)
		retval = c28x_analysis_write16(target, base + C28X_AU_EVT_CNTL_OFFSET,
				control);
	if (retval != ERROR_OK) {
		c28x_analysis_release(target, slot);
		return retval;
	}

	uint16_t verify = 0;
	retval = c28x_analysis_read16(target, base + C28X_AU_EVT_CNTL_OFFSET, &verify);
	if (retval != ERROR_OK || verify != control) {
		LOG_ERROR("C28x analysis unit %u did not accept control 0x%04x (readback 0x%04x)",
			slot, control, verify);
		c28x_analysis_release(target, slot);
		return retval != ERROR_OK ? retval : ERROR_FAIL;
	}
	return ERROR_OK;
}

static int c28x_find_free_analysis_slot(struct c28x_common *c28x)
{
	for (unsigned int slot = 0; slot < C28X_MAX_HW_BREAKPOINTS; slot++) {
		if (!c28x->hw_breakpoint_used[slot] && !c28x->hw_watchpoint_used[slot])
			return slot;
	}
	return -1;
}

static int c28x_add_breakpoint(struct target *target, struct breakpoint *bp)
{
	struct c28x_common *c28x = target_to_c28x(target);

	if (bp->type == BKPT_SOFT)
		return c28x_add_soft_breakpoint(target, bp);

	int slot = c28x_find_free_analysis_slot(c28x);
	if (slot < 0)
		return ERROR_TARGET_RESOURCE_NOT_AVAILABLE;

	/* CCS programs 0x0422 for a WP0 program-address breakpoint: bit 10
	 * selects the debugger break action, bit 5 selects a break rather than
	 * RTOSINT, and bits 1:0=10 enable the owned unit.  WP1 uses the same
	 * encoding except that PAB is 010 rather than 000 in bits 4:2. */
	uint16_t control = c28x_analysis_bp_control(slot);
	int retval = c28x_analysis_program(target, slot,
			(uint32_t)bp->address, 0, control);
	if (retval != ERROR_OK)
		return retval;

	c28x->hw_breakpoint_used[slot] = true;
	breakpoint_hw_set(bp, slot);
	return ERROR_OK;
}

static int c28x_remove_breakpoint(struct target *target, struct breakpoint *bp)
{
	struct c28x_common *c28x = target_to_c28x(target);

	if (bp->type == BKPT_SOFT)
		return c28x_remove_soft_breakpoint(target, bp);

	if (!bp->is_set || bp->number >= C28X_MAX_HW_BREAKPOINTS)
		return ERROR_OK;

	int retval = c28x_analysis_release(target, bp->number);
	if (retval != ERROR_OK)
		return retval;

	c28x->hw_breakpoint_used[bp->number] = false;
	bp->is_set = false;
	return ERROR_OK;
}

static int c28x_add_watchpoint(struct target *target, struct watchpoint *wp)
{
	struct c28x_common *c28x = target_to_c28x(target);
	int slot = c28x_find_free_analysis_slot(c28x);
	if (slot < 0)
		return ERROR_TARGET_RESOURCE_NOT_AVAILABLE;

	if (wp->rw != WPT_READ && wp->rw != WPT_WRITE) {
		LOG_ERROR("C28x analysis units support read or write watchpoints, not combined access watchpoints");
		return ERROR_TARGET_RESOURCE_NOT_AVAILABLE;
	}
	if (!wp->length || (wp->length & 1)) {
		LOG_ERROR("C28x watchpoint length must be a nonzero even byte count");
		return ERROR_TARGET_RESOURCE_NOT_AVAILABLE;
	}

	uint32_t words = wp->length / 2;
	if ((words & (words - 1)) || ((uint32_t)wp->address & (words - 1))) {
		LOG_ERROR("C28x watchpoint range must be aligned to a power-of-two word count");
		return ERROR_TARGET_RESOURCE_NOT_AVAILABLE;
	}
	uint32_t mask = words - 1;

	/* Control encodings follow SPRA820 plus the debugger break-action bits
	 * observed in CCS.  Write uses DWAB; read uses DRAB.  WP0 bus encodings
	 * are DWAB=010/DRAB=001; WP1 uses DWAB=110/DRAB=100. */
	uint16_t control = c28x_analysis_wp_control(wp->rw, slot);

	int retval = c28x_analysis_program(target, slot,
			(uint32_t)wp->address, mask, control);
	if (retval != ERROR_OK)
		return retval;

	c28x->hw_watchpoint_used[slot] = true;
	watchpoint_set(wp, slot);
	return ERROR_OK;
}

static int c28x_remove_watchpoint(struct target *target, struct watchpoint *wp)
{
	struct c28x_common *c28x = target_to_c28x(target);

	if (!wp->is_set || wp->number >= C28X_MAX_HW_WATCHPOINTS)
		return ERROR_OK;

	int retval = c28x_analysis_release(target, wp->number);
	if (retval != ERROR_OK)
		return retval;

	c28x->hw_watchpoint_used[wp->number] = false;
	wp->is_set = false;
	return ERROR_OK;
}

static int c28x_hit_watchpoint(struct target *target, struct watchpoint **hit_watchpoint)
{
	/* A single-shot analysis watchpoint enters the complete resource state
	 * (control bits 1:0 become 3) when it fires.  Upper control bits may be
	 * corrupted in that state, so test only the resource-state bits. */
	for (struct watchpoint *wp = target->watchpoints; wp; wp = wp->next) {
		if (!wp->is_set || wp->number >= C28X_MAX_HW_WATCHPOINTS)
			continue;
		uint16_t control = 0;
		uint32_t base = c28x_analysis_base(wp->number);
		if (c28x_analysis_read16(target, base + C28X_AU_EVT_CNTL_OFFSET,
					&control) == ERROR_OK && (control & 3) == 3) {
			*hit_watchpoint = wp;
			return ERROR_OK;
		}
	}
	*hit_watchpoint = NULL;
	return ERROR_OK;
}

static int c28x_examine(struct target *target)
{
	struct c28x_common *c28x = target_to_c28x(target);
	uint32_t idcode;

	if (!target->tap)
		return ERROR_FAIL;

	if (!c28x)
		return ERROR_FAIL;

	if (!c28x->transport_enabled) {
		LOG_ERROR("C28x SPRUF82 scan transport is disabled");
		return ERROR_FAIL;
	}

	int retval = c28x_debug_connect(target);
	if (retval != ERROR_OK)
		return retval;
	retval = c28x_scan_status(target, &idcode);
	if (retval != ERROR_OK)
		return retval;
	LOG_INFO("C28x debug connected, SSR: 0x%08" PRIx32, idcode);

	target_set_examined(target);
	return ERROR_OK;
}

static int c28x_init_target(struct command_context *cmd_ctx, struct target *target)
{
	(void)cmd_ctx;

	struct c28x_common *c28x = target_to_c28x(target);
	if (!c28x)
		return ERROR_FAIL;

	target->endianness = TARGET_LITTLE_ENDIAN;
	target->state = TARGET_UNKNOWN;
	target->debug_reason = DBG_REASON_UNDEFINED;
	target->reg_cache = c28x_build_reg_cache(target);
	if (!target->reg_cache)
		return ERROR_FAIL;
	return ERROR_OK;
}

static int c28x_target_create(struct target *target)
{
	struct c28x_common *c28x = calloc(1, sizeof(*c28x));
	if (!c28x)
		return ERROR_FAIL;

	c28x->target = target;
	c28x->gdb_arch = strdup(C28X_DEFAULT_GDB_ARCH);
	c28x->ti_proc_id = C28X_TI_PROCID;
	c28x->xds110_memread_cmd = C28X_XDS110_MEMREAD_CMD;
	c28x->xds110_memwrite_cmd = C28X_XDS110_MEMWRITE_CMD;
	c28x->status_halt_mask = C28X_STATUS_HALT_MASK_DEFAULT;
	c28x->emu_bmode = C28X_EMU_BMODE_FLASH;
	c28x->status_run_mask = C28X_STATUS_RUN_MASK_DEFAULT;
	c28x->status_dr_bits = C28X_STATUS_DR_BITS_DEFAULT;
	c28x->raw_data_dr_bits = C28X_RAW_DATA_DR_BITS_DEFAULT;
	c28x->transport_enabled = true;
	c28x->ir_bypass.valid = true;
	c28x->ir_bypass.value = 0xffffffff;

	target->arch_info = c28x;
	return ERROR_OK;
}

static void c28x_deinit_target(struct target *target)
{
	struct c28x_common *c28x = target_to_c28x(target);
	if (!c28x)
		return;

	if (c28x->core_cache)
		c28x_free_reg_cache_storage(c28x->core_cache);
	free(c28x->reg_values);
	free(c28x->reg_info);
	free(c28x->gdb_arch);
	free(c28x->device_name);
	free(c28x->gel_file);
	free(c28x);
	target->arch_info = NULL;
}

static unsigned int c28x_address_bits(struct target *target)
{
	(void)target;
	return 32;
}

static unsigned int c28x_data_bits(struct target *target)
{
	(void)target;
	return 16;
}

static int c28x_insn_set(struct command_invocation *cmd, struct target *target,
		const char **insn_set)
{
	(void)cmd;
	(void)target;
	*insn_set = "c28x";
	return ERROR_OK;
}


static int c28x_replace_string(char **slot, const char *value)
{
	char *copy = strdup(value);
	if (!copy)
		return ERROR_FAIL;
	free(*slot);
	*slot = copy;
	return ERROR_OK;
}

COMMAND_HANDLER(c28x_handle_device_command)
{
	struct target *target = get_current_target(CMD_CTX);
	struct c28x_common *c28x = target_to_c28x(target);

	if (!c28x)
		return ERROR_FAIL;
	if (CMD_ARGC > 1)
		return ERROR_COMMAND_SYNTAX_ERROR;

	if (CMD_ARGC == 0) {
		command_print(CMD, "%s", c28x->device_name ? c28x->device_name : "unknown");
		return ERROR_OK;
	}

	return c28x_replace_string(&c28x->device_name, CMD_ARGV[0]);
}

COMMAND_HANDLER(c28x_handle_gel_file_command)
{
	struct target *target = get_current_target(CMD_CTX);
	struct c28x_common *c28x = target_to_c28x(target);

	if (!c28x)
		return ERROR_FAIL;
	if (CMD_ARGC > 1)
		return ERROR_COMMAND_SYNTAX_ERROR;

	if (CMD_ARGC == 0) {
		command_print(CMD, "%s", c28x->gel_file ? c28x->gel_file : "unset");
		return ERROR_OK;
	}

	return c28x_replace_string(&c28x->gel_file, CMD_ARGV[0]);
}

COMMAND_HANDLER(c28x_handle_emu_bmode_command)
{
	struct target *target = get_current_target(CMD_CTX);
	struct c28x_common *c28x = target_to_c28x(target);

	if (!c28x)
		return ERROR_FAIL;
	if (CMD_ARGC > 1)
		return ERROR_COMMAND_SYNTAX_ERROR;
	if (CMD_ARGC == 1)
		COMMAND_PARSE_NUMBER(u16, CMD_ARGV[0], c28x->emu_bmode);
	command_print(CMD, "0x%04" PRIx16, c28x->emu_bmode);
	return ERROR_OK;
}

COMMAND_HANDLER(c28x_handle_procid_command)
{
	struct target *target = get_current_target(CMD_CTX);
	struct c28x_common *c28x = target_to_c28x(target);
	uint32_t value;

	if (!c28x)
		return ERROR_FAIL;
	if (CMD_ARGC > 1)
		return ERROR_COMMAND_SYNTAX_ERROR;

	if (CMD_ARGC == 0) {
		command_print(CMD, "0x%08" PRIx32, c28x->ti_proc_id);
		return ERROR_OK;
	}

	COMMAND_PARSE_NUMBER(u32, CMD_ARGV[0], value);
	c28x->ti_proc_id = value;
	return ERROR_OK;
}

COMMAND_HANDLER(c28x_handle_icepick_port_command)
{
	struct target *target = get_current_target(CMD_CTX);
	struct c28x_common *c28x = target_to_c28x(target);
	uint32_t value;

	if (!c28x)
		return ERROR_FAIL;
	if (CMD_ARGC > 1)
		return ERROR_COMMAND_SYNTAX_ERROR;

	if (CMD_ARGC == 0) {
		if (c28x->icepick_port_valid)
			command_print(CMD, "0x%02" PRIx32, c28x->icepick_port);
		else
			command_print(CMD, "direct-or-unset");
		return ERROR_OK;
	}

	COMMAND_PARSE_NUMBER(u32, CMD_ARGV[0], value);
	if (value > 0xff)
		return ERROR_COMMAND_ARGUMENT_INVALID;
	c28x->icepick_port = value;
	c28x->icepick_port_valid = true;
	return ERROR_OK;
}

COMMAND_HANDLER(c28x_handle_xds110_command)
{
	struct target *target = get_current_target(CMD_CTX);
	struct c28x_common *c28x = target_to_c28x(target);
	uint32_t memread, memwrite;

	if (!c28x)
		return ERROR_FAIL;
	if (CMD_ARGC != 0 && CMD_ARGC != 2)
		return ERROR_COMMAND_SYNTAX_ERROR;

	if (CMD_ARGC == 2) {
		COMMAND_PARSE_NUMBER(u32, CMD_ARGV[0], memread);
		COMMAND_PARSE_NUMBER(u32, CMD_ARGV[1], memwrite);
		if (memread > 0xff || memwrite > 0xff)
			return ERROR_COMMAND_ARGUMENT_INVALID;
		c28x->xds110_memread_cmd = memread;
		c28x->xds110_memwrite_cmd = memwrite;
	}

	command_print(CMD, "XDS110 C28X_MEMREAD=0x%02" PRIx32 " C28X_MEMWRITE=0x%02" PRIx32,
		c28x->xds110_memread_cmd, c28x->xds110_memwrite_cmd);
	return ERROR_OK;
}

COMMAND_HANDLER(c28x_handle_regids_command)
{
	const char *filter = CMD_ARGC == 0 ? "core" : CMD_ARGV[0];
	bool show_all, show_core, show_debug, show_mapped;

	if (CMD_ARGC > 1)
		return ERROR_COMMAND_SYNTAX_ERROR;

	show_all = !strcmp(filter, "all");
	show_core = show_all || !strcmp(filter, "core");
	show_debug = show_all || !strcmp(filter, "debug");
	show_mapped = show_all || !strcmp(filter, "mapped");
	if (!show_all && !show_core && !show_debug && !show_mapped)
		return ERROR_COMMAND_ARGUMENT_INVALID;

	command_print(CMD, "TI C28x register IDs from CCS TMS320C28XX_regids.xml (%s)", filter);
	for (unsigned int i = 0; i < ARRAY_SIZE(c28x_ti_regids); i++) {
		const struct c28x_ti_regid_desc *r = &c28x_ti_regids[i];
		bool mapped = r->ti_id < 0;
		bool core = r->ti_id >= 0 && r->ti_id <= 20;
		bool debug = r->ti_id >= 40;
		if ((mapped && !show_mapped) || (core && !show_core) || (debug && !show_debug))
			continue;
		if (!mapped && !core && !debug && !show_all)
			continue;
		if (mapped)
			command_print(CMD, "  %-24s mapped page=%u address=0x%05" PRIx32,
				r->name, r->page, r->address);
		else
			command_print(CMD, "  %-24s id=%" PRId32, r->name, r->ti_id);
	}
	return ERROR_OK;
}

COMMAND_HANDLER(c28x_handle_gti_command)
{
	const char *filter = CMD_ARGC == 0 ? "all" : CMD_ARGV[0];

	if (CMD_ARGC > 1)
		return ERROR_COMMAND_SYNTAX_ERROR;

	if (strcmp(filter, "all") && strcmp(filter, "ops") &&
		strcmp(filter, "flags") && strcmp(filter, "xds110"))
		return ERROR_COMMAND_ARGUMENT_INVALID;

	command_print(CMD, "CCS-derived C28x native GTI/XDS metadata");
	if (!strcmp(filter, "all") || !strcmp(filter, "ops")) {
		command_print(CMD, "  TRG_call operation IDs recovered from tixds28x.dvr:");
		for (unsigned int i = 0; i < ARRAY_SIZE(c28x_gti_ops); i++)
			command_print(CMD, "    %-12s op=0x%02" PRIx32 " packet=%s",
				c28x_gti_ops[i].name, c28x_gti_ops[i].opcode, c28x_gti_ops[i].packet);
	}
	if (!strcmp(filter, "all") || !strcmp(filter, "flags")) {
		command_print(CMD, "  Packet flags:");
		command_print(CMD, "    realtime      0x%08x", C28X_GTI_FLAG_REALTIME);
		command_print(CMD, "    single_step   0x%08x", C28X_GTI_FLAG_SINGLE_STEP);
		command_print(CMD, "    force_run     0x%08x", C28X_GTI_FLAG_FORCE_RUN);
	}
	if (!strcmp(filter, "all") || !strcmp(filter, "xds110")) {
		command_print(CMD, "  XDS110 firmware command IDs from jscxds110.dll exports:");
		command_print(CMD, "    C28X_MemRead  0x%02x", C28X_XDS110_MEMREAD_CMD);
		command_print(CMD, "    C28X_MemWrite 0x%02x", C28X_XDS110_MEMWRITE_CMD);
	}

	return ERROR_OK;
}

COMMAND_HANDLER(c28x_handle_transport_command)
{
	struct target *target = get_current_target(CMD_CTX);
	struct c28x_common *c28x = target_to_c28x(target);

	if (!c28x)
		return ERROR_FAIL;

	if (CMD_ARGC != 1)
		return ERROR_COMMAND_SYNTAX_ERROR;

	if (!strcmp(CMD_ARGV[0], "enable"))
		c28x->transport_enabled = true;
	else if (!strcmp(CMD_ARGV[0], "disable"))
		c28x->transport_enabled = false;
	else
		return ERROR_COMMAND_SYNTAX_ERROR;

	command_print(CMD, "C28x debug transport %s",
		c28x->transport_enabled ? "enabled" : "disabled");
	return ERROR_OK;
}

static struct c28x_scan_ir *c28x_ir_by_name(struct c28x_common *c28x, const char *name)
{
	if (!strcmp(name, "idcode"))
		return &c28x->ir_idcode;
	if (!strcmp(name, "status"))
		return &c28x->ir_status;
	if (!strcmp(name, "halt"))
		return &c28x->ir_halt;
	if (!strcmp(name, "resume"))
		return &c28x->ir_resume;
	if (!strcmp(name, "step"))
		return &c28x->ir_step;
	if (!strcmp(name, "reg_read"))
		return &c28x->ir_reg_read;
	if (!strcmp(name, "reg_write"))
		return &c28x->ir_reg_write;
	if (!strcmp(name, "mem_read16"))
		return &c28x->ir_mem_read16;
	if (!strcmp(name, "mem_write16"))
		return &c28x->ir_mem_write16;
	if (!strcmp(name, "bp_write"))
		return &c28x->ir_bp_write;
	if (!strcmp(name, "wp_write"))
		return &c28x->ir_wp_write;
	if (!strcmp(name, "bypass"))
		return &c28x->ir_bypass;
	return NULL;
}

COMMAND_HANDLER(c28x_handle_ir_command)
{
	struct target *target = get_current_target(CMD_CTX);
	struct c28x_common *c28x = target_to_c28x(target);
	uint32_t value;
	struct c28x_scan_ir *ir;

	if (!c28x)
		return ERROR_FAIL;

	if (CMD_ARGC < 1 || CMD_ARGC > 2)
		return ERROR_COMMAND_SYNTAX_ERROR;

	ir = c28x_ir_by_name(c28x, CMD_ARGV[0]);
	if (!ir)
		return ERROR_COMMAND_ARGUMENT_INVALID;

	if (CMD_ARGC == 1) {
		if (ir->valid)
			command_print(CMD, "%s = 0x%08" PRIx32, CMD_ARGV[0], ir->value);
		else
			command_print(CMD, "%s is unset", CMD_ARGV[0]);
		return ERROR_OK;
	}

	COMMAND_PARSE_NUMBER(u32, CMD_ARGV[1], value);
	ir->value = value;
	ir->valid = true;
	command_print(CMD, "%s = 0x%08" PRIx32, CMD_ARGV[0], ir->value);
	return ERROR_OK;
}

COMMAND_HANDLER(c28x_handle_status_format_command)
{
	struct target *target = get_current_target(CMD_CTX);
	struct c28x_common *c28x = target_to_c28x(target);
	uint32_t bits, halt_mask, run_mask;

	if (!c28x)
		return ERROR_FAIL;

	if (CMD_ARGC != 3)
		return ERROR_COMMAND_SYNTAX_ERROR;

	COMMAND_PARSE_NUMBER(u32, CMD_ARGV[0], bits);
	COMMAND_PARSE_NUMBER(u32, CMD_ARGV[1], halt_mask);
	COMMAND_PARSE_NUMBER(u32, CMD_ARGV[2], run_mask);

	if (!bits || bits > 64)
		return ERROR_COMMAND_ARGUMENT_INVALID;

	c28x->status_dr_bits = bits;
	c28x->status_halt_mask = halt_mask;
	c28x->status_run_mask = run_mask;
	return ERROR_OK;
}

COMMAND_HANDLER(c28x_handle_raw_ir_command)
{
	struct target *target = get_current_target(CMD_CTX);
	uint64_t value;
	uint8_t out[sizeof(uint64_t)] = { 0 };
	uint8_t in[sizeof(uint64_t)] = { 0 };

	if (!target || !target->tap)
		return ERROR_FAIL;
	if (CMD_ARGC != 1)
		return ERROR_COMMAND_SYNTAX_ERROR;

	COMMAND_PARSE_NUMBER(u64, CMD_ARGV[0], value);
	struct scan_field field = {
		.num_bits = target->tap->ir_length,
		.out_value = out,
		.in_value = in,
	};
	buf_set_u64(out, 0, field.num_bits, value);
	jtag_add_ir_scan_noverify(target->tap, &field, TAP_IDLE);
	jtag_add_runtest(16, TAP_IDLE);
	int retval = jtag_execute_queue();
	if (retval != ERROR_OK)
		return retval;

	command_print(CMD, "0x%010" PRIx64, buf_get_u64(in, 0, field.num_bits));
	return ERROR_OK;
}

COMMAND_HANDLER(c28x_handle_raw_dr_command)
{
	struct target *target = get_current_target(CMD_CTX);
	uint32_t bits;
	uint64_t out_value = 0, in_value = 0;

	if (!target || !target->tap)
		return ERROR_FAIL;
	if (CMD_ARGC < 1 || CMD_ARGC > 2)
		return ERROR_COMMAND_SYNTAX_ERROR;

	COMMAND_PARSE_NUMBER(u32, CMD_ARGV[0], bits);
	if (CMD_ARGC == 2)
		COMMAND_PARSE_NUMBER(u64, CMD_ARGV[1], out_value);

	int retval = c28x_drscan(target, bits, out_value, &in_value);
	if (retval != ERROR_OK)
		return retval;

	command_print(CMD, "0x%016" PRIx64, in_value);
	return ERROR_OK;
}

/* Read a debug register by its scan index (diagnostics). */
COMMAND_HANDLER(c28x_handle_reg_index_command)
{
	struct target *target = get_current_target(CMD_CTX);
	uint32_t index, bits = 32, data = 0;

	if (CMD_ARGC < 1 || CMD_ARGC > 2)
		return ERROR_COMMAND_SYNTAX_ERROR;
	COMMAND_PARSE_NUMBER(u32, CMD_ARGV[0], index);
	if (CMD_ARGC == 2)
		COMMAND_PARSE_NUMBER(u32, CMD_ARGV[1], bits);
	int retval = c28x_transport_required(target, "register read");
	if (retval != ERROR_OK)
		return retval;
	retval = c28x_scan_read_command(target,
		bits > 16 ? C28X_IR_SYS_ACC_R32 : C28X_IR_SYS_ACC_R16,
		c28x_mu_address(C28X_MU_MUCYC_REGISTER, index), &data);
	if (retval != ERROR_OK)
		return retval;
	command_print(CMD, "0x%08" PRIx32, data);
	return ERROR_OK;
}

COMMAND_HANDLER(c28x_handle_idcode_command)
{
	struct target *target = get_current_target(CMD_CTX);
	uint32_t idcode;
	int retval = c28x_scan_idcode(target, &idcode);
	if (retval != ERROR_OK)
		return retval;
	command_print(CMD, "C28x IDCODE: 0x%08" PRIx32, idcode);
	return ERROR_OK;
}

COMMAND_HANDLER(c28x_handle_status_command)
{
	struct target *target = get_current_target(CMD_CTX);
	struct c28x_common *c28x = target_to_c28x(target);
	uint32_t status;
	int retval = c28x_scan_status(target, &status);
	if (retval != ERROR_OK)
		return retval;
	command_print(CMD, "C28x status: 0x%08" PRIx32 " MSR: 0x%02x",
		status, c28x ? c28x->msr_value : 0);
	return ERROR_OK;
}

COMMAND_HANDLER(c28x_handle_info_command)
{
	struct target *target = get_current_target(CMD_CTX);
	struct c28x_common *c28x = target_to_c28x(target);
	if (!c28x)
		return ERROR_FAIL;

	command_print(CMD, "C28x target '%s'", target_name(target));
	command_print(CMD, "  state: %s", target_state_name(target));
	command_print(CMD, "  gdb_arch: %s", c28x_get_gdb_arch(target));
	command_print(CMD, "  device: %s", c28x->device_name ? c28x->device_name : "unknown");
	command_print(CMD, "  CCS ProcID: 0x%08" PRIx32, c28x->ti_proc_id);
	if (c28x->icepick_port_valid)
		command_print(CMD, "  ICEPick-C C28x port: 0x%02" PRIx32, c28x->icepick_port);
	else
		command_print(CMD, "  ICEPick-C C28x port: direct-or-unset");
	command_print(CMD, "  GEL file: %s", c28x->gel_file ? c28x->gel_file : "unset");
	command_print(CMD, "  XDS110 C28X_MEMREAD=0x%02" PRIx32 " C28X_MEMWRITE=0x%02" PRIx32,
		c28x->xds110_memread_cmd, c28x->xds110_memwrite_cmd);
	command_print(CMD, "  CCS GTI TRG ops: halt=0x%02x run=0x%02x step=0x%02x readreg=0x%02x writereg=0x%02x readmem=0x%02x writemem=0x%02x",
		C28X_GTI_OP_HALT, C28X_GTI_OP_RUN, C28X_GTI_OP_STEP, C28X_GTI_OP_READREG,
		C28X_GTI_OP_WRITEREG, C28X_GTI_OP_BLOCK_READ, C28X_GTI_OP_BLOCK_WRITE);
	command_print(CMD, "  transport: %s", c28x->transport_enabled ? "enabled" : "disabled");
	command_print(CMD, "  status: bits=%u halt_mask=0x%08" PRIx32 " run_mask=0x%08" PRIx32,
		c28x->status_dr_bits, c28x->status_halt_mask, c28x->status_run_mask);
	return ERROR_OK;
}

COMMAND_HANDLER(c28x_handle_gdb_arch_command)
{
	struct target *target = get_current_target(CMD_CTX);
	struct c28x_common *c28x = target_to_c28x(target);

	if (!c28x)
		return ERROR_FAIL;
	if (CMD_ARGC > 1)
		return ERROR_COMMAND_SYNTAX_ERROR;

	if (CMD_ARGC == 0) {
		command_print(CMD, "%s", c28x_get_gdb_arch(target));
		return ERROR_OK;
	}

	char *arch = strdup(CMD_ARGV[0]);
	if (!arch)
		return ERROR_FAIL;
	free(c28x->gdb_arch);
	c28x->gdb_arch = arch;
	return ERROR_OK;
}

#define C28X_F28069_MB_MAGIC         0u
#define C28X_F28069_MB_VERSION       1u
#define C28X_F28069_MB_COMMAND       2u
#define C28X_F28069_MB_STATE         3u
#define C28X_F28069_MB_RESULT        4u
#define C28X_F28069_MB_ADDR_LO       5u
#define C28X_F28069_MB_ADDR_HI       6u
#define C28X_F28069_MB_LENGTH_LO     7u
#define C28X_F28069_MB_LENGTH_HI     8u
#define C28X_F28069_MB_AUX           9u
#define C28X_F28069_MB_FAIL_LO       10u
#define C28X_F28069_MB_FAIL_HI       11u
#define C28X_F28069_MB_EXPECTED      12u
#define C28X_F28069_MB_ACTUAL        13u
#define C28X_F28069_MB_SEQUENCE      14u

#define C28X_F28069_MAILBOX_MAGIC    0xa55au
#define C28X_F28069_MAILBOX_VERSION  1u

#define C28X_F28069_STATE_READY      0u
#define C28X_F28069_STATE_DONE       2u

#define C28X_SCI8_MAX_BLOCKS         128u
#define C28X_F28069_FLASH_TIMEOUT_MS 600000u
#define C28X_F28069_CSM_PWL       0x3f7ff8u
#define C28X_F28069_CSM_KEY0      0x0ae0u
#define C28X_F28069_CSMSCR        0x0aefu

struct c28x_sci8_block {
	uint32_t dest;
	uint32_t words;
	uint8_t *data;
};

struct c28x_sci8_image {
	uint32_t entry;
	unsigned int block_count;
	struct c28x_sci8_block blocks[C28X_SCI8_MAX_BLOCKS];
};

struct c28x_f28069_sector {
	uint32_t start;
	uint32_t end;
	uint16_t mask;
	const char *name;
};

static const struct c28x_f28069_sector c28x_f28069_sectors[] = {
	{ 0x3f4000u, 0x3f7fffu, 0x01u, "A" },
	{ 0x3f0000u, 0x3f3fffu, 0x02u, "B" },
	{ 0x3ec000u, 0x3effffu, 0x04u, "C" },
	{ 0x3e8000u, 0x3ebfffu, 0x08u, "D" },
	{ 0x3e4000u, 0x3e7fffu, 0x10u, "E" },
	{ 0x3e0000u, 0x3e3fffu, 0x20u, "F" },
	{ 0x3dc000u, 0x3dffffu, 0x40u, "G" },
	{ 0x3d8000u, 0x3dbfffu, 0x80u, "H" },
};

static int c28x_sci8_hexdigit(uint8_t c)
{
	if (c >= '0' && c <= '9')
		return c - '0';
	if (c >= 'a' && c <= 'f')
		return c - 'a' + 10;
	if (c >= 'A' && c <= 'F')
		return c - 'A' + 10;
	return -1;
}

static uint16_t c28x_sci8_word(const uint8_t *data, size_t offset)
{
	return (uint16_t)data[offset] | ((uint16_t)data[offset + 1] << 8);
}

static void c28x_sci8_image_free(struct c28x_sci8_image *image)
{
	for (unsigned int i = 0; i < image->block_count; i++)
		free(image->blocks[i].data);
	memset(image, 0, sizeof(*image));
}

static int c28x_sci8_image_load(const char *path, struct c28x_sci8_image *image)
{
	memset(image, 0, sizeof(*image));

	FILE *f = fopen(path, "rb");
	if (!f) {
		LOG_ERROR("C28x flash: cannot open %s", path);
		return ERROR_FAIL;
	}
	if (fseek(f, 0, SEEK_END) != 0) {
		fclose(f);
		return ERROR_FAIL;
	}
	long file_len = ftell(f);
	if (file_len <= 0 || fseek(f, 0, SEEK_SET) != 0) {
		fclose(f);
		LOG_ERROR("C28x flash: cannot determine size of %s", path);
		return ERROR_FAIL;
	}
	uint8_t *text = malloc((size_t)file_len);
	if (!text) {
		fclose(f);
		return ERROR_FAIL;
	}
	size_t got = fread(text, 1, (size_t)file_len, f);
	fclose(f);
	if (got != (size_t)file_len) {
		free(text);
		LOG_ERROR("C28x flash: short read on %s", path);
		return ERROR_FAIL;
	}

	uint8_t *packed = calloc((size_t)file_len / 2 + 2, 1);
	if (!packed) {
		free(text);
		return ERROR_FAIL;
	}
	size_t packed_len = 0;
	int high_nibble = -1;
	for (size_t i = 0; i < got; i++) {
		int nibble = c28x_sci8_hexdigit(text[i]);
		if (nibble < 0)
			continue;
		if (high_nibble < 0) {
			high_nibble = nibble;
		} else {
			packed[packed_len++] = (uint8_t)((high_nibble << 4) | nibble);
			high_nibble = -1;
		}
	}
	free(text);

	if (packed_len < 24 || packed[0] != 0xaa || packed[1] != 0x08) {
		LOG_ERROR("C28x flash: %s is not a TI SCI8 ASCII boot image", path);
		free(packed);
		return ERROR_FAIL;
	}

	image->entry = ((uint32_t)c28x_sci8_word(packed, 18) << 16) |
		c28x_sci8_word(packed, 20);
	size_t pos = 22;
	int retval = ERROR_FAIL;
	while (pos + 2 <= packed_len) {
		uint16_t words = c28x_sci8_word(packed, pos);
		pos += 2;
		if (!words) {
			retval = ERROR_OK;
			break;
		}
		if (pos + 4 > packed_len) {
			LOG_ERROR("C28x flash: truncated SCI8 block address");
			break;
		}
		uint32_t dest = ((uint32_t)c28x_sci8_word(packed, pos) << 16) |
			c28x_sci8_word(packed, pos + 2);
		pos += 4;
		size_t byte_count = (size_t)words * 2;
		if (pos + byte_count > packed_len) {
			LOG_ERROR("C28x flash: truncated SCI8 data block");
			break;
		}
		if (image->block_count >= C28X_SCI8_MAX_BLOCKS) {
			LOG_ERROR("C28x flash: too many SCI8 blocks");
			break;
		}
		struct c28x_sci8_block *block = &image->blocks[image->block_count];
		block->data = malloc(byte_count);
		if (!block->data)
			break;
		memcpy(block->data, packed + pos, byte_count);
		block->dest = dest;
		block->words = words;
		image->block_count++;
		pos += byte_count;
	}
	free(packed);

	if (retval != ERROR_OK || !image->block_count) {
		LOG_ERROR("C28x flash: invalid or unterminated SCI8 boot image");
		c28x_sci8_image_free(image);
		return ERROR_FAIL;
	}
	return ERROR_OK;
}

static const struct c28x_f28069_sector *c28x_f28069_sector_for(uint32_t address)
{
	for (size_t i = 0; i < ARRAY_SIZE(c28x_f28069_sectors); i++) {
		if (address >= c28x_f28069_sectors[i].start && address <= c28x_f28069_sectors[i].end)
			return &c28x_f28069_sectors[i];
	}
	return NULL;
}

static int c28x_f28069_validate_image(struct c28x_sci8_image *image,
		bool allow_csm, uint16_t *sector_mask, uint32_t *total_words)
{
	uint16_t mask = 0;
	uint32_t total = 0;

	for (unsigned int b = 0; b < image->block_count; b++) {
		struct c28x_sci8_block *block = &image->blocks[b];
		for (uint32_t i = 0; i < block->words; i++) {
			uint32_t address = block->dest + i;
			const struct c28x_f28069_sector *sector = c28x_f28069_sector_for(address);
			if (!sector) {
				LOG_ERROR("C28x flash: image word address 0x%08" PRIx32 " is outside F28069 flash",
					address);
				return ERROR_FAIL;
			}
			mask |= sector->mask;
			total++;
			if (address >= 0x3f7ff8u && address <= 0x3f7fffu && !allow_csm) {
				uint16_t value = (uint16_t)block->data[i * 2] |
					((uint16_t)block->data[i * 2 + 1] << 8);
				if (value != 0xffffu) {
					LOG_ERROR("C28x flash: refusing nonzero CSM password write at 0x%08" PRIx32,
						address);
					return ERROR_FAIL;
				}
			}
		}
	}

	if (!mask) {
		LOG_ERROR("C28x flash: image does not contain flash data");
		return ERROR_FAIL;
	}
	*sector_mask = mask;
	*total_words = total;
	return ERROR_OK;
}

static int c28x_f28069_write_mailbox_words(struct target *target,
		uint32_t word_offset, const uint16_t *words, unsigned int count)
{
	uint8_t buffer[32];
	if (count > ARRAY_SIZE(buffer) / 2)
		return ERROR_FAIL;
	for (unsigned int i = 0; i < count; i++) {
		buffer[i * 2] = (uint8_t)(words[i] & 0xff);
		buffer[i * 2 + 1] = (uint8_t)(words[i] >> 8);
	}
	return target_write_memory(target, C28X_F28069_MB_BASE + word_offset,
			1, count * 2, buffer);
}

static int c28x_f28069_read_mailbox(struct target *target, uint16_t *words)
{
	uint8_t buffer[32];
	int retval = target_read_memory(target, C28X_F28069_MB_BASE, 1, 30, buffer);
	if (retval != ERROR_OK)
		return retval;
	for (unsigned int i = 0; i < 15; i++)
		words[i] = (uint16_t)buffer[i * 2] | ((uint16_t)buffer[i * 2 + 1] << 8);
	return ERROR_OK;
}

int c28x_f28069_kernel_start(struct target *target, uint16_t *sequence)
{
	int retval;

	/* After a real reset (reset halt at the reset vector) the code security
	 * module still locks L0-L4, where the kernel runs: the boot ROM has not
	 * done its unlock yet, and JTAG writes there are lost.  Unlock it as
	 * CsmUnlock() does for a blank password: dummy-read the password words,
	 * then write 0xFFFF to the eight key registers. */
	uint8_t pwl[16];
	retval = target_read_memory(target, C28X_F28069_CSM_PWL, 1, sizeof(pwl), pwl);
	for (unsigned int i = 0; i < 8 && retval == ERROR_OK; i++)
		retval = c28x_write_word(target, C28X_F28069_CSM_KEY0 + i, 0xffffu);
	uint8_t csmscr[2];
	if (retval == ERROR_OK)
		retval = target_read_memory(target, C28X_F28069_CSMSCR, 1, 2, csmscr);
	if (retval != ERROR_OK)
		return retval;
	if (le_to_h_u16(csmscr) & 1u) {
		LOG_ERROR("C28x flash: code security module stays locked (password set?)");
		return ERROR_FAIL;
	}

	for (size_t i = 0; i < ARRAY_SIZE(c28x_f28069_kernel_blocks); i++) {
		const struct c28x_f28069_kernel_block *block = &c28x_f28069_kernel_blocks[i];
		retval = target_write_memory(target, block->dest, 1, block->words * 2, block->data);
		if (retval != ERROR_OK)
			return retval;
	}

	uint8_t zeroes[32] = { 0 };
	retval = target_write_memory(target, C28X_F28069_MB_BASE, 1, sizeof(zeroes), zeroes);
	if (retval != ERROR_OK)
		return retval;

	retval = target_resume(target, false, C28X_F28069_KERNEL_ENTRY, false, false);
	if (retval != ERROR_OK)
		return retval;
	retval = target_wait_state(target, TARGET_HALTED, 10000);
	if (retval != ERROR_OK) {
		LOG_ERROR("C28x flash kernel did not reach its initial synchronization halt");
		return retval;
	}

	uint16_t mailbox[15];
	retval = c28x_f28069_read_mailbox(target, mailbox);
	if (retval != ERROR_OK)
		return retval;
	if (mailbox[C28X_F28069_MB_MAGIC] != C28X_F28069_MAILBOX_MAGIC ||
			mailbox[C28X_F28069_MB_VERSION] != C28X_F28069_MAILBOX_VERSION ||
			mailbox[C28X_F28069_MB_STATE] != C28X_F28069_STATE_READY) {
		LOG_ERROR("C28x flash kernel mailbox invalid: magic=0x%04x version=%u state=%u",
			mailbox[C28X_F28069_MB_MAGIC], mailbox[C28X_F28069_MB_VERSION],
			mailbox[C28X_F28069_MB_STATE]);
		return ERROR_FAIL;
	}
	*sequence = mailbox[C28X_F28069_MB_SEQUENCE];
	return ERROR_OK;
}

int c28x_f28069_kernel_execute(struct target *target, uint16_t *sequence,
		uint16_t command, uint32_t address, uint32_t length, uint16_t aux,
		const uint8_t *data, uint32_t data_bytes)
{
	int retval;

	if (data) {
		if (!data_bytes || data_bytes > C28X_F28069_DATA_WORDS * 2)
			return ERROR_FAIL;
		retval = target_write_memory(target, C28X_F28069_MB_BASE + C28X_F28069_MB_DATA,
				1, data_bytes, data);
		if (retval != ERROR_OK)
			return retval;
	}

	uint16_t params[5] = {
		(uint16_t)(address & 0xffffu),
		(uint16_t)(address >> 16),
		(uint16_t)(length & 0xffffu),
		(uint16_t)(length >> 16),
		aux,
	};
	retval = c28x_f28069_write_mailbox_words(target, C28X_F28069_MB_ADDR_LO,
			params, ARRAY_SIZE(params));
	if (retval != ERROR_OK)
		return retval;
	retval = c28x_f28069_write_mailbox_words(target, C28X_F28069_MB_COMMAND,
			&command, 1);
	if (retval != ERROR_OK)
		return retval;

	uint32_t pc = 0;
	retval = c28x_transport_read_reg(target, C28X_REG_PC, &pc);
	if (retval != ERROR_OK)
		return retval;
	/* The kernel stops on an embedded ESTOP0.  ESTOP0 does not increment PC,
	 * so explicitly resume one word later. */
	retval = target_resume(target, false, (pc + 1) & 0xffffffu, false, false);
	if (retval != ERROR_OK)
		return retval;
	retval = target_wait_state(target, TARGET_HALTED, C28X_F28069_FLASH_TIMEOUT_MS);
	if (retval != ERROR_OK) {
		LOG_ERROR("C28x flash kernel command %u did not complete", command);
		return retval;
	}

	uint16_t mailbox[15];
	retval = c28x_f28069_read_mailbox(target, mailbox);
	if (retval != ERROR_OK)
		return retval;
	if (mailbox[C28X_F28069_MB_MAGIC] != C28X_F28069_MAILBOX_MAGIC) {
		LOG_ERROR("C28x flash kernel mailbox corrupted");
		return ERROR_FAIL;
	}
	if (mailbox[C28X_F28069_MB_SEQUENCE] == *sequence) {
		LOG_ERROR("C28x flash kernel command %u did not advance the completion sequence", command);
		return ERROR_FAIL;
	}
	*sequence = mailbox[C28X_F28069_MB_SEQUENCE];
	if (mailbox[C28X_F28069_MB_STATE] != C28X_F28069_STATE_DONE) {
		uint32_t fail_address = (uint32_t)mailbox[C28X_F28069_MB_FAIL_LO] |
			((uint32_t)mailbox[C28X_F28069_MB_FAIL_HI] << 16);
		LOG_ERROR("C28x flash kernel command %u failed: api=%u fail_addr=0x%08" PRIx32
			" expected=0x%04x actual=0x%04x",
			command, mailbox[C28X_F28069_MB_RESULT], fail_address,
			mailbox[C28X_F28069_MB_EXPECTED], mailbox[C28X_F28069_MB_ACTUAL]);
		return ERROR_FAIL;
	}
	return ERROR_OK;
}

COMMAND_HANDLER(c28x_handle_analysis_program_command)
{
	struct target *target = get_current_target(CMD_CTX);
	uint32_t slot, reference, mask, control;

	if (CMD_ARGC != 4)
		return ERROR_COMMAND_SYNTAX_ERROR;
	COMMAND_PARSE_NUMBER(u32, CMD_ARGV[0], slot);
	COMMAND_PARSE_NUMBER(u32, CMD_ARGV[1], reference);
	COMMAND_PARSE_NUMBER(u32, CMD_ARGV[2], mask);
	COMMAND_PARSE_NUMBER(u32, CMD_ARGV[3], control);
	if (slot >= C28X_MAX_HW_BREAKPOINTS || control > 0xffff)
		return ERROR_COMMAND_ARGUMENT_INVALID;
	return c28x_analysis_program(target, slot, reference, mask, (uint16_t)control);
}

COMMAND_HANDLER(c28x_handle_analysis_read_command)
{
	struct target *target = get_current_target(CMD_CTX);
	uint32_t slot, offset;
	uint16_t value = 0;

	if (CMD_ARGC != 2)
		return ERROR_COMMAND_SYNTAX_ERROR;
	COMMAND_PARSE_NUMBER(u32, CMD_ARGV[0], slot);
	COMMAND_PARSE_NUMBER(u32, CMD_ARGV[1], offset);
	if (slot >= C28X_MAX_HW_BREAKPOINTS || offset > 7)
		return ERROR_COMMAND_ARGUMENT_INVALID;
	int retval = c28x_analysis_read16(target,
			c28x_analysis_base(slot) + offset, &value);
	if (retval != ERROR_OK)
		return retval;
	command_print(CMD, "0x%04x", value);
	return ERROR_OK;
}

COMMAND_HANDLER(c28x_handle_f28069_program_sci8_command)
{
	struct target *target = get_current_target(CMD_CTX);
	bool allow_csm = false;
	bool run = false;

	if (CMD_ARGC < 1 || CMD_ARGC > 3)
		return ERROR_COMMAND_SYNTAX_ERROR;
	for (unsigned int i = 1; i < CMD_ARGC; i++) {
		if (!strcmp(CMD_ARGV[i], "allow_csm"))
			allow_csm = true;
		else if (!strcmp(CMD_ARGV[i], "run"))
			run = true;
		else
			return ERROR_COMMAND_SYNTAX_ERROR;
	}

	struct c28x_sci8_image image;
	int retval = c28x_sci8_image_load(CMD_ARGV[0], &image);
	if (retval != ERROR_OK)
		return retval;

	uint16_t sector_mask = 0;
	uint32_t total_words = 0;
	retval = c28x_f28069_validate_image(&image, allow_csm, &sector_mask, &total_words);
	if (retval != ERROR_OK)
		goto done;

	if (target->state != TARGET_HALTED) {
		retval = target_halt(target);
		if (retval == ERROR_OK)
			retval = target_wait_state(target, TARGET_HALTED, 3000);
		if (retval != ERROR_OK)
			goto done;
	}

	LOG_USER("C28x F28069 flash: entry=0x%06" PRIx32 " blocks=%u words=%" PRIu32 " erase_mask=0x%02x",
		image.entry, image.block_count, total_words, sector_mask);

	uint16_t sequence = 0;
	retval = c28x_f28069_kernel_start(target, &sequence);
	if (retval != ERROR_OK)
		goto done;
	retval = c28x_f28069_kernel_execute(target, &sequence,
			C28X_F28069_CMD_PING, 0, 0, 0, NULL, 0);
	if (retval != ERROR_OK)
		goto done;
	retval = c28x_f28069_kernel_execute(target, &sequence,
			C28X_F28069_CMD_ERASE, 0, 0, sector_mask, NULL, 0);
	if (retval != ERROR_OK)
		goto done;
	LOG_USER("C28x F28069 flash: erase complete");

	uint32_t completed = 0;
	for (unsigned int b = 0; b < image.block_count && retval == ERROR_OK; b++) {
		struct c28x_sci8_block *block = &image.blocks[b];
		for (uint32_t offset = 0; offset < block->words; offset += C28X_F28069_DATA_WORDS) {
			uint32_t chunk_words = block->words - offset;
			if (chunk_words > C28X_F28069_DATA_WORDS)
				chunk_words = C28X_F28069_DATA_WORDS;
			retval = c28x_f28069_kernel_execute(target, &sequence,
					C28X_F28069_CMD_PROGRAM, block->dest + offset, chunk_words, 0,
					block->data + offset * 2, chunk_words * 2);
			if (retval != ERROR_OK)
				break;
			retval = c28x_f28069_kernel_execute(target, &sequence,
					C28X_F28069_CMD_VERIFY, block->dest + offset, chunk_words, 0,
					block->data + offset * 2, chunk_words * 2);
			if (retval != ERROR_OK)
				break;
			completed += chunk_words;
			LOG_USER("C28x F28069 flash: programmed %" PRIu32 "/%" PRIu32 " words",
				completed, total_words);
		}
	}
	if (retval != ERROR_OK)
		goto done;

	if (run) {
		retval = target_resume(target, false, image.entry, false, false);
		if (retval == ERROR_OK)
			LOG_USER("C28x F28069 flash: application started at 0x%06" PRIx32, image.entry);
	} else {
		LOG_USER("C28x F28069 flash: target left halted in the flash kernel");
	}
	if (retval == ERROR_OK)
		command_print(CMD, "C28X-F28069-FLASH-PROGRAM-PASS");

 done:
	c28x_sci8_image_free(&image);
	return retval;
}

static unsigned int c28x_count_set_breakpoints(struct target *target, enum breakpoint_type type)
{
	unsigned int count = 0;
	for (struct breakpoint *bp = target->breakpoints; bp; bp = bp->next) {
		if (bp->is_set && bp->type == type)
			count++;
	}
	return count;
}

static unsigned int c28x_count_used_slots(const bool *used, unsigned int count)
{
	unsigned int result = 0;
	for (unsigned int i = 0; i < count; i++) {
		if (used[i])
			result++;
	}
	return result;
}

static const char *c28x_c2p_configuration(const struct c28x_common *c28x)
{
	if (!c28x->device_name)
		return "unknown";
	if (!strcmp(c28x->device_name, "TMS320F28069") ||
			!strcmp(c28x->device_name, "TMS320F28067") ||
			!strcmp(c28x->device_name, "TMS320F28066"))
		return "28069,67,66_JTAG";
	return c28x->device_name;
}

static void c28x_json_escape(char *out, size_t out_size, const char *in)
{
	size_t pos = 0;
	for (; *in && pos + 7 < out_size; in++) {
		unsigned char c = (unsigned char)*in;
		if (c == '"' || c == '\\') {
			out[pos++] = '\\';
			out[pos++] = (char)c;
		} else if (c >= 0x20) {
			out[pos++] = (char)c;
		} else {
			pos += snprintf(out + pos, out_size - pos, "\\u%04x", c);
		}
	}
	out[pos] = '\0';
}

COMMAND_HANDLER(c28x_handle_status_json_command)
{
	struct target *target = get_current_target(CMD_CTX);
	struct c28x_common *c28x = target_to_c28x(target);
	const char *state = "unknown";
	const char *stop_reason = NULL;

	switch (target->state) {
	case TARGET_HALTED:
		state = target->debug_reason == DBG_REASON_BREAKPOINT ||
			target->debug_reason == DBG_REASON_WPTANDBKPT ? "breakpoint" : "halted";
		break;
	case TARGET_RUNNING:
	case TARGET_DEBUG_RUNNING:
		state = "running";
		break;
	case TARGET_RESET:
		state = "unknown";
		break;
	case TARGET_UNAVAILABLE:
		state = "disconnected";
		break;
	default:
		break;
	}

	if (target->state == TARGET_HALTED) {
		switch (target->debug_reason) {
		case DBG_REASON_BREAKPOINT:
		case DBG_REASON_WPTANDBKPT:
			stop_reason = "breakpoint";
			break;
		case DBG_REASON_WATCHPOINT:
			stop_reason = "watchpoint";
			break;
		case DBG_REASON_SINGLESTEP:
			stop_reason = "step";
			break;
		default:
			break;
		}
	}

	unsigned int hw_total = C28X_MAX_HW_BREAKPOINTS;
	unsigned int hw_used = c28x_count_used_slots(c28x->hw_breakpoint_used, hw_total);
	unsigned int wp_used = c28x_count_used_slots(c28x->hw_watchpoint_used,
			C28X_MAX_HW_WATCHPOINTS);
	unsigned int shared_free = hw_total - hw_used - wp_used;
	char stop_fragment[64] = "";
	if (stop_reason)
		snprintf(stop_fragment, sizeof(stop_fragment), ",\"stop_reason\":\"%s\"", stop_reason);

	char configuration[160];
	c28x_json_escape(configuration, sizeof(configuration), c28x_c2p_configuration(c28x));
	char line[1024];
	snprintf(line, sizeof(line),
		"{\"report\":\"c2p-gdb-status\",\"report_version\":1,\"state\":\"%s\",\"sessions\":1,\"non_intrusive\":false,\"thread\":1,\"breakpoints\":%u,\"target\":\"c280\",\"configuration\":\"%s\",\"target_description\":true,\"memory_map\":%s,\"registers\":%u,\"software_breakpoints\":true,\"hardware_breakpoints_supported\":true,\"hardware_breakpoints_used\":%u,\"hardware_breakpoints\":%u,\"hardware_breakpoints_free\":%u,\"watchpoint_kinds\":[\"write\",\"read\"],\"watchpoint_comparators\":{\"write\":1,\"read\":1},\"watchpoints_used\":%u,\"watchpoint_comparators_total\":%u,\"watchpoint_comparators_free\":%u,\"watchpoint_comparators_shared\":true%s}",
		state,
		c28x_count_set_breakpoints(target, BKPT_SOFT),
		configuration,
		flash_get_bank_count() ? "true" : "false",
		C28X_NUM_REGS - 1,
		hw_used,
		hw_total,
		shared_free,
		wp_used,
		C28X_MAX_HW_WATCHPOINTS,
		shared_free,
		stop_fragment);
	LOG_USER("%s", line);
	return ERROR_OK;
}

static const struct command_registration c28x_exec_command_handlers[] = {
	{
		.name = "analysis_program",
		.handler = c28x_handle_analysis_program_command,
		.mode = COMMAND_EXEC,
		.help = "program a classic C28x analysis unit for silicon validation",
		.usage = "slot reference mask control",
	},
	{
		.name = "analysis_read",
		.handler = c28x_handle_analysis_read_command,
		.mode = COMMAND_EXEC,
		.help = "read a 16-bit classic C28x analysis-unit register by slot offset",
		.usage = "slot offset",
	},
	{
		.name = "f28069_program_sci8",
		.handler = c28x_handle_f28069_program_sci8_command,
		.mode = COMMAND_EXEC,
		.help = "erase, program, and verify TMS320F28069 flash from a TI SCI8 boot image using the embedded JTAG RAM kernel",
		.usage = "file.sci8.txt [allow_csm] [run]",
	},
	{
		.name = "info",
		.handler = c28x_handle_info_command,
		.mode = COMMAND_EXEC,
		.help = "show C28x target state and transport configuration",
		.usage = "",
	},
	{
		.name = "device",
		.handler = c28x_handle_device_command,
		.mode = COMMAND_ANY,
		.help = "get or set the CCS targetdb device name for this C28x target",
		.usage = "[name]",
	},
	{
		.name = "gel_file",
		.handler = c28x_handle_gel_file_command,
		.mode = COMMAND_ANY,
		.help = "get or set the CCS GEL file associated with this device",
		.usage = "[path]",
	},
	{
		.name = "emu_bmode",
		.handler = c28x_handle_emu_bmode_command,
		.mode = COMMAND_ANY,
		.help = "boot ROM EMU_BMODE written on reset (0x000B flash, 0x000A RAM, 0x0002 wait)",
		.usage = "[mode]",
	},
	{
		.name = "procid",
		.handler = c28x_handle_procid_command,
		.mode = COMMAND_ANY,
		.help = "get or set the CCS TI driver ProcID for C28x",
		.usage = "[value]",
	},
	{
		.name = "icepick_port",
		.handler = c28x_handle_icepick_port_command,
		.mode = COMMAND_ANY,
		.help = "get or set the CCS targetdb ICEPick-C port number for the C28x core",
		.usage = "[port]",
	},
	{
		.name = "xds110",
		.handler = c28x_handle_xds110_command,
		.mode = COMMAND_ANY,
		.help = "show or override CCS-derived XDS110 C28x memory command IDs",
		.usage = "[memread memwrite]",
	},
	{
		.name = "gti",
		.handler = c28x_handle_gti_command,
		.mode = COMMAND_EXEC,
		.help = "show CCS-derived native GTI/TRG/XDS command metadata recovered from JAR/DLL analysis",
		.usage = "[all|ops|flags|xds110]",
	},
	{
		.name = "regids",
		.handler = c28x_handle_regids_command,
		.mode = COMMAND_EXEC,
		.help = "show CCS-derived TI C28x register IDs",
		.usage = "[core|debug|mapped|all]",
	},
	{
		.name = "transport",
		.handler = c28x_handle_transport_command,
		.mode = COMMAND_EXEC,
		.help = "enable or disable the C28x debug transport layer",
		.usage = "enable|disable",
	},
	{
		.name = "ir",
		.handler = c28x_handle_ir_command,
		.mode = COMMAND_EXEC,
		.help = "get or set a C28x debug transport IR opcode",
		.usage = "idcode|status|halt|resume|step|reg_read|reg_write|mem_read16|mem_write16|bp_write|wp_write|bypass [value]",
	},
	{
		.name = "status_format",
		.handler = c28x_handle_status_format_command,
		.mode = COMMAND_EXEC,
		.help = "set status DR length and masks used by poll",
		.usage = "bits halt_mask run_mask",
	},
	{
		.name = "reg_index",
		.handler = c28x_handle_reg_index_command,
		.mode = COMMAND_EXEC,
		.help = "read a debug register by scan index (diagnostics)",
		.usage = "index [bits]",
	},
	{
		.name = "raw_ir",
		.handler = c28x_handle_raw_ir_command,
		.mode = COMMAND_EXEC,
		.help = "shift a raw value into the C28x TAP IR",
		.usage = "value",
	},
	{
		.name = "raw_dr",
		.handler = c28x_handle_raw_dr_command,
		.mode = COMMAND_EXEC,
		.help = "shift a raw value through the C28x TAP DR",
		.usage = "bits [value]",
	},
	{
		.name = "idcode",
		.handler = c28x_handle_idcode_command,
		.mode = COMMAND_EXEC,
		.help = "read IDCODE using the configured C28x transport",
		.usage = "",
	},
	{
		.name = "status",
		.handler = c28x_handle_status_command,
		.mode = COMMAND_EXEC,
		.help = "read the configured C28x status register",
		.usage = "",
	},
	{
		.name = "gdb_arch",
		.handler = c28x_handle_gdb_arch_command,
		.mode = COMMAND_EXEC,
		.help = "get or set the GDB architecture string returned for C28x targets",
		.usage = "[arch]",
	},
	COMMAND_REGISTRATION_DONE
};

static const struct command_registration c28x_command_handlers[] = {
	{
		.name = "c28x",
		.mode = COMMAND_ANY,
		.help = "TI C28x target commands",
		.chain = c28x_exec_command_handlers,
		.usage = "",
	},
	{
		.name = "status-json",
		.handler = c28x_handle_status_json_command,
		.mode = COMMAND_EXEC,
		.help = "report C28x debug state in the c2p-gdb machine-readable status format",
		.usage = "",
	},
	COMMAND_REGISTRATION_DONE
};

struct target_type c28x_target = {
	.name = "c28x",
	.addressable_unit_bytes = 2,

	.poll = c28x_poll,
	.arch_state = c28x_arch_state,
	.halt = c28x_halt,
	.resume = c28x_resume,
	.step = c28x_step,
	.assert_reset = c28x_assert_reset,
	.deassert_reset = c28x_deassert_reset,
	.soft_reset_halt = c28x_soft_reset_halt,
	.get_gdb_arch = c28x_get_gdb_arch,
	.get_gdb_reg_list = c28x_get_gdb_reg_list,
	.get_gdb_reg_list_noread = c28x_get_gdb_reg_list_noread,
	.memory_ready = c28x_memory_ready,
	.read_memory = c28x_read_memory,
	.write_memory = c28x_write_memory,
	.read_buffer = c28x_read_buffer,
	.write_buffer = c28x_write_buffer,
	.add_breakpoint = c28x_add_breakpoint,
	.remove_breakpoint = c28x_remove_breakpoint,
	.add_watchpoint = c28x_add_watchpoint,
	.remove_watchpoint = c28x_remove_watchpoint,
	.hit_watchpoint = c28x_hit_watchpoint,
	.commands = c28x_command_handlers,
	.target_create = c28x_target_create,
	.init_target = c28x_init_target,
	.deinit_target = c28x_deinit_target,
	.examine = c28x_examine,
	.address_bits = c28x_address_bits,
	.data_bits = c28x_data_bits,
	.insn_set = c28x_insn_set,
};
