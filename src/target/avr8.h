/* SPDX-License-Identifier: GPL-2.0-or-later */
/*
 * AVR 8-bit (megaAVR, tinyAVR, 0/1/2-series) debug target: shared definitions.
 *
 * The target ("avr8") talks to the chip through a link:
 *   - avr8_edbg.c: Microchip EDBG "AVR8 generic" protocol over CMSIS-DAP vendor commands (USB HID, or
 *     CMSIS-DAP over TCP): debugWIRE, megaAVR JTAG and UPDI, with run control and breakpoints.
 *   - avr8_updi.c: UPDI on a plain serial port ("SerialUPDI"): memory access and programming only.
 * Addresses follow avr-gdb / avr-objcopy: flash 0x000000 (bytes), data space 0x800000, EEPROM 0x810000,
 * fuses 0x820000, lock bits 0x830000, signature 0x840000, user signature (user row) 0x850000.
 */

#ifndef OPENOCD_TARGET_AVR8_H
#define OPENOCD_TARGET_AVR8_H

#include <stdbool.h>
#include <stdint.h>

enum avr8_arch {
	AVR8_ARCH_AVR8,		/* classic tinyAVR/megaAVR (AVRe/AVRe+) */
	AVR8_ARCH_AVR8L,	/* reduced core tinyAVR (ATtiny4/5/9/10/20/40/102/104), TPI only */
	AVR8_ARCH_AVR8X,	/* UPDI parts: tinyAVR 0/1/2-series, megaAVR 0-series (AVRxt) */
	AVR8_ARCH_XMEGA,
};

#define AVR8_IF_DW	0x01
#define AVR8_IF_JTAG	0x02
#define AVR8_IF_UPDI	0x04
#define AVR8_IF_TPI	0x08
#define AVR8_IF_ISP	0x10

struct avr8_device {
	const char *name;
	enum avr8_arch arch;
	unsigned int interfaces;
	uint8_t signature[3];
	uint32_t flash_size;
	uint32_t flash_page;
	uint32_t eeprom_size;
	uint32_t eeprom_page;
	uint32_t sram_start;
	uint32_t sram_size;
	/* classic parts (debugWIRE, megaAVR JTAG): data-space addresses */
	struct {
		uint8_t revision;
		uint8_t ocdr, eearh, eearl, eecr, eedr, spmcsr, osccal;
		uint32_t boot_start;
		uint32_t jtag_id;
	} ocd;
	/* UPDI parts: data-space addresses */
	struct {
		uint32_t prog_base;
		uint16_t nvmctrl_base, ocd_base, eeprom_base, sigrow_base, fuses_base, lock_base, userrow_base;
		uint8_t fuses_size;
		uint16_t userrow_size;
		uint8_t hv_implementation;
		uint8_t address_24bit;
	} updi;
};

const struct avr8_device *avr8_find_device(const char *name);
const struct avr8_device *avr8_find_device_by_signature(const uint8_t signature[3]);

/* debug interface between probe and chip */
enum avr8_phy {
	AVR8_PHY_NONE,
	AVR8_PHY_DEBUGWIRE,
	AVR8_PHY_JTAG,
	AVR8_PHY_UPDI,
};

/* memory regions, as avr-gdb addresses them (avr8_region()) */
enum avr8_region {
	AVR8_REGION_FLASH,
	AVR8_REGION_DATA,
	AVR8_REGION_EEPROM,
	AVR8_REGION_FUSES,
	AVR8_REGION_LOCK,
	AVR8_REGION_SIGNATURE,
	AVR8_REGION_USERSIG,
	AVR8_REGION_INVALID,
};

#define AVR8_DATA_BASE		0x800000u
#define AVR8_EEPROM_BASE	0x810000u
#define AVR8_FUSES_BASE		0x820000u
#define AVR8_LOCK_BASE		0x830000u
#define AVR8_SIGNATURE_BASE	0x840000u
#define AVR8_USERSIG_BASE	0x850000u
#define AVR8_REGION_END		0x860000u

struct avr8_link_config {
	const struct avr8_device *device;
	enum avr8_phy phy;
	/* USB (CMSIS-DAP HID) */
	uint16_t vid, pid;
	const char *serial;
	/* CMSIS-DAP over TCP */
	const char *host;
	unsigned int port;
	/* serial UPDI */
	const char *tty;
	unsigned int baud;
	/* interface clock in kHz (UPDI, JTAG); 0 = default */
	unsigned int clock_khz;
};

struct avr8_link;

/* PC values are byte addresses (2 x the AVR word PC); registers r0-r31 in regs[0..31]. */
struct avr8_link_ops {
	const char *name;
	bool can_debug;			/* halt, step, breakpoints */
	unsigned int hw_breakpoints;
	int (*open)(struct avr8_link *link);
	void (*close)(struct avr8_link *link);
	int (*attach)(struct avr8_link *link);	/* debug links: leaves the core halted */
	int (*detach)(struct avr8_link *link);
	int (*halt)(struct avr8_link *link);
	int (*run)(struct avr8_link *link);
	int (*step)(struct avr8_link *link);
	int (*reset)(struct avr8_link *link);	/* debug links: core halted at the reset vector afterwards */
	int (*poll)(struct avr8_link *link, bool *halted);
	int (*read_pc)(struct avr8_link *link, uint32_t *pc);
	int (*write_pc)(struct avr8_link *link, uint32_t pc);
	int (*read_regs)(struct avr8_link *link, uint8_t regs[32], uint8_t *sreg, uint16_t *sp);
	int (*write_regs)(struct avr8_link *link, const uint8_t regs[32], uint8_t sreg, uint16_t sp);
	int (*read)(struct avr8_link *link, enum avr8_region region, uint32_t offset, uint8_t *buf, uint32_t len);
	int (*write)(struct avr8_link *link, enum avr8_region region, uint32_t offset, const uint8_t *buf,
		uint32_t len);
	/* rewrite one whole, page-aligned flash page (erase included) */
	int (*write_flash_page)(struct avr8_link *link, uint32_t offset, const uint8_t *page);
	/* end a programming sequence (leave programming mode); debug links halt at the reset vector */
	int (*flush)(struct avr8_link *link);
	int (*erase_chip)(struct avr8_link *link);
	int (*set_sw_breakpoint)(struct avr8_link *link, uint32_t address, bool set);
	int (*set_hw_breakpoint)(struct avr8_link *link, unsigned int slot, uint32_t address, bool set);
};

struct avr8_link {
	const struct avr8_link_ops *ops;
	struct avr8_link_config config;
	void *priv;
};

extern const struct avr8_link_ops avr8_edbg_hid_ops;
extern const struct avr8_link_ops avr8_edbg_tcp_ops;
extern const struct avr8_link_ops avr8_updi_serial_ops;

#endif /* OPENOCD_TARGET_AVR8_H */
