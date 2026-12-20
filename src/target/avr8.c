// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * AVR 8-bit debug target ("avr8") for avr-gdb.
 *
 * Registers in avr-gdb's order: r0-r31 (8 bit), SREG (8), SP (16), PC (32, byte address).
 * Memory in avr-gdb's address map: flash from 0, data space at 0x800000, EEPROM at 0x810000, then fuses
 * (0x820000), lock bits (0x830000), signature (0x840000) and user signature/user row (0x850000), as avr-objcopy
 * and avr-gdb lay them out. Flash writes (GDB "load", load_image) go through a one-page cache and are written as
 * whole pages; the page is flushed (and programming mode left) before the core runs, steps, resets, or before any
 * other access.
 *
 * Links (avr8.h): EDBG AVR8 generic over CMSIS-DAP (USB HID or TCP), and serial UPDI (no run control).
 * The target owns its probe link, like mchp_ri4: configure OpenOCD with the dummy adapter and a dummy JTAG tap,
 * see tcl/target/microchip/avr8.cfg.
 *
 * NOT hardware-verified: tested in software only (contrib/avr8/virtual_edbg.py backed by Renode's AVR model,
 * contrib/avr8/fake_updi.py).
 */

#ifdef HAVE_CONFIG_H
#include "config.h"
#endif

#include <string.h>
#include <stdlib.h>

#include <helper/binarybuffer.h>
#include <helper/command.h>
#include <helper/log.h>

#include "target.h"
#include "target_type.h"
#include "register.h"
#include "breakpoints.h"

#include "avr8.h"

#define AVR8_TARGET_NAME	"avr8"
#define AVR8_NUM_REGS		35
#define AVR8_REG_SREG		32
#define AVR8_REG_SP		33
#define AVR8_REG_PC		34
#define AVR8_MAX_HW_BP		4

static const struct avr8_device avr8_devices[] = {
#include "avr8_devices.inc"
};

const struct avr8_device *avr8_find_device(const char *name)
{
	for (size_t i = 0; i < ARRAY_SIZE(avr8_devices); i++)
		if (strcasecmp(avr8_devices[i].name, name) == 0)
			return &avr8_devices[i];
	return NULL;
}

const struct avr8_device *avr8_find_device_by_signature(const uint8_t signature[3])
{
	for (size_t i = 0; i < ARRAY_SIZE(avr8_devices); i++)
		if (memcmp(avr8_devices[i].signature, signature, 3) == 0)
			return &avr8_devices[i];
	return NULL;
}

struct avr8_reg {
	struct target *target;
	unsigned int number;
};

struct avr8 {
	struct avr8_link link;
	const struct avr8_link_ops *ops;
	char *device_name;
	char *serial;
	char *host;
	char *tty;
	bool opened;

	struct reg_cache *core_cache;
	struct reg regs[AVR8_NUM_REGS];
	struct avr8_reg arch_regs[AVR8_NUM_REGS];
	uint8_t values[AVR8_NUM_REGS][4];
	bool regs_valid;

	/* flash page cache */
	uint8_t *page;
	uint32_t page_addr;
	bool page_valid;
	bool page_dirty;
	bool programming;	/* pages written since the last link flush */

	uint32_t hw_bp_used;	/* bit per slot */
	bool halt_requested;
	bool regs_warned;
};

static struct avr8 *target_to_avr8(struct target *target)
{
	return target->arch_info;
}

static bool avr8_is_target(struct target *target)
{
	return target && strcmp(target_type_name(target), AVR8_TARGET_NAME) == 0;
}

static void avr8_replace(char **dst, const char *value)
{
	free(*dst);
	*dst = strdup(value);
}

static const char *const avr8_reg_names[AVR8_NUM_REGS] = {
	"r0", "r1", "r2", "r3", "r4", "r5", "r6", "r7", "r8", "r9", "r10", "r11", "r12", "r13", "r14", "r15",
	"r16", "r17", "r18", "r19", "r20", "r21", "r22", "r23", "r24", "r25", "r26", "r27", "r28", "r29", "r30",
	"r31", "sreg", "sp", "pc",
};

/* ---- memory map ---- */

static enum avr8_region avr8_region_of(const struct avr8_device *d, uint32_t address, uint32_t *offset)
{
	static const struct {
		uint32_t base;
		enum avr8_region region;
	} map[] = {
		{AVR8_USERSIG_BASE, AVR8_REGION_USERSIG},
		{AVR8_SIGNATURE_BASE, AVR8_REGION_SIGNATURE},
		{AVR8_LOCK_BASE, AVR8_REGION_LOCK},
		{AVR8_FUSES_BASE, AVR8_REGION_FUSES},
		{AVR8_EEPROM_BASE, AVR8_REGION_EEPROM},
		{AVR8_DATA_BASE, AVR8_REGION_DATA},
	};
	if (address >= AVR8_REGION_END)
		return AVR8_REGION_INVALID;
	for (size_t i = 0; i < ARRAY_SIZE(map); i++) {
		if (address >= map[i].base) {
			*offset = address - map[i].base;
			return map[i].region;
		}
	}
	*offset = address;
	return address < d->flash_size ? AVR8_REGION_FLASH : AVR8_REGION_INVALID;
}

/* ---- flash page cache ---- */

static int avr8_write_page(struct avr8 *avr)
{
	if (!avr->page_valid || !avr->page_dirty)
		return ERROR_OK;
	int result = avr->ops->write_flash_page(&avr->link, avr->page_addr, avr->page);
	if (result != ERROR_OK)
		LOG_ERROR("avr8: writing the flash page at 0x%05" PRIx32 " failed", avr->page_addr);
	avr->page_dirty = false;
	avr->programming = true;
	return result;
}

/* Write any pending page and end programming; links may reset the core here (UPDI), so registers are reread. */
static int avr8_flush(struct target *target)
{
	struct avr8 *avr = target_to_avr8(target);
	if (!avr->opened)
		return ERROR_OK;
	int result = avr8_write_page(avr);
	avr->page_valid = false;
	if (avr->programming) {
		int flush = avr->ops->flush(&avr->link);
		avr->programming = false;
		avr->regs_valid = false;
		register_cache_invalidate(avr->core_cache);
		if (result == ERROR_OK)
			result = flush;
	}
	return result;
}

static int avr8_load_page(struct avr8 *avr, uint32_t page_addr)
{
	if (avr->page_valid && avr->page_addr == page_addr)
		return ERROR_OK;
	int result = avr8_write_page(avr);
	if (result != ERROR_OK)
		return result;
	avr->page_valid = false;
	result = avr->ops->read(&avr->link, AVR8_REGION_FLASH, page_addr, avr->page, avr->link.config.device->flash_page);
	if (result != ERROR_OK)
		return result;
	avr->page_addr = page_addr;
	avr->page_valid = true;
	avr->page_dirty = false;
	return ERROR_OK;
}

static int avr8_write_flash(struct avr8 *avr, uint32_t offset, const uint8_t *buf, uint32_t len)
{
	const struct avr8_device *d = avr->link.config.device;
	if (offset + len > d->flash_size)
		return ERROR_TARGET_UNALIGNED_ACCESS;
	while (len) {
		uint32_t page_addr = offset - offset % d->flash_page;
		uint32_t in_page = offset - page_addr;
		uint32_t n = MIN(len, d->flash_page - in_page);
		int result = avr8_load_page(avr, page_addr);
		if (result != ERROR_OK)
			return result;
		if (memcmp(avr->page + in_page, buf, n) != 0) {
			memcpy(avr->page + in_page, buf, n);
			avr->page_dirty = true;
		}
		offset += n;
		buf += n;
		len -= n;
	}
	return ERROR_OK;
}

/* ---- registers ---- */

static int avr8_read_core(struct target *target)
{
	struct avr8 *avr = target_to_avr8(target);
	if (avr->regs_valid)
		return ERROR_OK;
	if (target->state != TARGET_HALTED)
		return ERROR_TARGET_NOT_HALTED;
	int result = avr8_flush(target);
	if (result != ERROR_OK)
		return result;
	uint8_t r[32], sreg = 0;
	uint16_t sp = 0;
	uint32_t pc = 0;
	if (!avr->ops->can_debug && !avr->regs_warned) {
		LOG_WARNING("avr8: the %s link has no access to the core registers; they read as 0", avr->ops->name);
		avr->regs_warned = true;
	}
	result = avr->ops->read_regs(&avr->link, r, &sreg, &sp);
	if (result == ERROR_OK)
		result = avr->ops->read_pc(&avr->link, &pc);
	if (result != ERROR_OK)
		return result;
	for (unsigned int i = 0; i < 32; i++)
		buf_set_u32(avr->regs[i].value, 0, 8, r[i]);
	buf_set_u32(avr->regs[AVR8_REG_SREG].value, 0, 8, sreg);
	buf_set_u32(avr->regs[AVR8_REG_SP].value, 0, 16, sp);
	buf_set_u32(avr->regs[AVR8_REG_PC].value, 0, 32, pc);
	for (unsigned int i = 0; i < AVR8_NUM_REGS; i++) {
		avr->regs[i].valid = true;
		avr->regs[i].dirty = false;
	}
	avr->regs_valid = true;
	return ERROR_OK;
}

static int avr8_reg_get(struct reg *reg)
{
	struct avr8_reg *arch = reg->arch_info;
	return avr8_read_core(arch->target);
}

static int avr8_reg_set(struct reg *reg, uint8_t *buf)
{
	struct avr8_reg *arch = reg->arch_info;
	struct target *target = arch->target;
	struct avr8 *avr = target_to_avr8(target);
	if (!avr->ops->can_debug)
		return ERROR_TARGET_RESOURCE_NOT_AVAILABLE;
	int result = avr8_read_core(target);
	if (result != ERROR_OK)
		return result;
	buf_cpy(buf, reg->value, reg->size);
	if (arch->number == AVR8_REG_PC) {
		result = avr->ops->write_pc(&avr->link, buf_get_u32(reg->value, 0, 32));
	} else {
		uint8_t r[32];
		for (unsigned int i = 0; i < 32; i++)
			r[i] = buf_get_u32(avr->regs[i].value, 0, 8);
		result = avr->ops->write_regs(&avr->link, r, buf_get_u32(avr->regs[AVR8_REG_SREG].value, 0, 8),
			buf_get_u32(avr->regs[AVR8_REG_SP].value, 0, 16));
	}
	if (result != ERROR_OK) {
		avr->regs_valid = false;
		register_cache_invalidate(avr->core_cache);
		return result;
	}
	reg->valid = true;
	reg->dirty = false;
	return ERROR_OK;
}

static const struct reg_arch_type avr8_reg_type = {
	.get = avr8_reg_get,
	.set = avr8_reg_set,
};

static struct reg_feature avr8_reg_feature = {
	.name = "org.gnu.gdb.avr.cpu",
};

static void avr8_invalidate(struct avr8 *avr)
{
	avr->regs_valid = false;
	register_cache_invalidate(avr->core_cache);
}

/* ---- run control ---- */

static void avr8_mark_halted(struct target *target, enum target_debug_reason reason)
{
	struct avr8 *avr = target_to_avr8(target);
	target->state = TARGET_HALTED;
	target->debug_reason = reason;
	avr8_invalidate(avr);
}

static int avr8_poll(struct target *target)
{
	struct avr8 *avr = target_to_avr8(target);
	if (!avr->opened || target->state != TARGET_RUNNING)
		return ERROR_OK;
	bool halted = false;
	int result = avr->ops->poll(&avr->link, &halted);
	if (result != ERROR_OK)
		return result;
	if (halted) {
		avr8_mark_halted(target, avr->halt_requested ? DBG_REASON_DBGRQ : DBG_REASON_BREAKPOINT);
		avr->halt_requested = false;
		target_call_event_callbacks(target, TARGET_EVENT_HALTED);
	}
	return ERROR_OK;
}

static int avr8_halt(struct target *target)
{
	struct avr8 *avr = target_to_avr8(target);
	if (target->state == TARGET_HALTED)
		return ERROR_OK;
	if (!avr->ops->can_debug)
		return ERROR_TARGET_RESOURCE_NOT_AVAILABLE;
	int result = avr->ops->halt(&avr->link);
	if (result != ERROR_OK)
		return result;
	avr8_mark_halted(target, DBG_REASON_DBGRQ);
	target_call_event_callbacks(target, TARGET_EVENT_HALTED);
	return ERROR_OK;
}

static int avr8_resume(struct target *target, bool current, target_addr_t address, bool handle_breakpoints,
	bool debug_execution)
{
	(void)handle_breakpoints;
	(void)debug_execution;
	struct avr8 *avr = target_to_avr8(target);
	if (target->state != TARGET_HALTED)
		return ERROR_TARGET_NOT_HALTED;
	if (!avr->ops->can_debug) {
		LOG_ERROR("avr8: the %s link cannot run the core (UPDI on-chip debug is not publicly documented); "
			"it runs once OpenOCD exits", avr->ops->name);
		return ERROR_TARGET_RESOURCE_NOT_AVAILABLE;
	}
	int result = avr8_flush(target);
	if (result == ERROR_OK && !current)
		result = avr->ops->write_pc(&avr->link, address);
	if (result == ERROR_OK)
		result = avr->ops->run(&avr->link);
	if (result != ERROR_OK)
		return result;
	target->state = TARGET_RUNNING;
	target->debug_reason = DBG_REASON_NOTHALTED;
	avr8_invalidate(avr);
	target_call_event_callbacks(target, TARGET_EVENT_RESUMED);
	return ERROR_OK;
}

static int avr8_step(struct target *target, bool current, target_addr_t address, bool handle_breakpoints)
{
	(void)handle_breakpoints;
	struct avr8 *avr = target_to_avr8(target);
	if (target->state != TARGET_HALTED)
		return ERROR_TARGET_NOT_HALTED;
	if (!avr->ops->can_debug)
		return ERROR_TARGET_RESOURCE_NOT_AVAILABLE;
	int result = avr8_flush(target);
	if (result == ERROR_OK && !current)
		result = avr->ops->write_pc(&avr->link, address);
	if (result != ERROR_OK)
		return result;
	target->debug_reason = DBG_REASON_SINGLESTEP;
	target_call_event_callbacks(target, TARGET_EVENT_RESUMED);
	result = avr->ops->step(&avr->link);
	avr8_mark_halted(target, DBG_REASON_SINGLESTEP);
	target_call_event_callbacks(target, TARGET_EVENT_HALTED);
	return result;
}

static int avr8_assert_reset(struct target *target)
{
	struct avr8 *avr = target_to_avr8(target);
	if (!avr->opened)
		return ERROR_TARGET_NOT_EXAMINED;
	int result = avr8_flush(target);
	if (result == ERROR_OK)
		result = avr->ops->reset(&avr->link);
	if (result != ERROR_OK)
		return result;
	avr8_mark_halted(target, DBG_REASON_DBGRQ);
	target->state = TARGET_RESET;
	return ERROR_OK;
}

static int avr8_deassert_reset(struct target *target)
{
	struct avr8 *avr = target_to_avr8(target);
	if (target->state != TARGET_RESET)
		return ERROR_OK;
	target->state = TARGET_HALTED;
	if (target->reset_halt || !avr->ops->can_debug) {
		if (!target->reset_halt)
			LOG_WARNING("avr8: the %s link keeps the core in programming mode; it runs once OpenOCD exits "
				"(shutdown)", avr->ops->name);
		target_call_event_callbacks(target, TARGET_EVENT_HALTED);
		return ERROR_OK;
	}
	int result = avr->ops->run(&avr->link);
	if (result != ERROR_OK)
		return result;
	target->state = TARGET_RUNNING;
	target->debug_reason = DBG_REASON_NOTHALTED;
	return ERROR_OK;
}

static int avr8_soft_reset_halt(struct target *target)
{
	int result = avr8_assert_reset(target);
	if (result != ERROR_OK)
		return result;
	target->state = TARGET_HALTED;
	return ERROR_OK;
}

/* ---- memory ---- */

static int avr8_read_memory(struct target *target, target_addr_t address, uint32_t size, uint32_t count,
	uint8_t *buffer)
{
	struct avr8 *avr = target_to_avr8(target);
	const struct avr8_device *d = avr->link.config.device;
	uint32_t len = size * count, offset = 0;
	if (!avr->opened)
		return ERROR_TARGET_NOT_EXAMINED;
	if (address > UINT32_MAX || !len)
		return len ? ERROR_TARGET_UNALIGNED_ACCESS : ERROR_OK;
	enum avr8_region region = avr8_region_of(d, address, &offset);
	if (region == AVR8_REGION_INVALID)
		return ERROR_TARGET_UNALIGNED_ACCESS;
	if (region == AVR8_REGION_FLASH) {
		if (offset + len > d->flash_size)
			return ERROR_TARGET_UNALIGNED_ACCESS;
		/* read through the cache when programming; otherwise read the chip */
		if (avr->programming || avr->page_dirty) {
			while (len) {
				uint32_t page_addr = offset - offset % d->flash_page;
				uint32_t in_page = offset - page_addr;
				uint32_t n = MIN(len, d->flash_page - in_page);
				int result = avr8_load_page(avr, page_addr);
				if (result != ERROR_OK)
					return result;
				memcpy(buffer, avr->page + in_page, n);
				buffer += n;
				offset += n;
				len -= n;
			}
			return ERROR_OK;
		}
		return avr->ops->read(&avr->link, region, offset, buffer, len);
	}
	int result = avr8_flush(target);
	if (result != ERROR_OK)
		return result;
	if (region == AVR8_REGION_DATA && target->state != TARGET_HALTED && avr->ops->can_debug)
		return ERROR_TARGET_NOT_HALTED;
	return avr->ops->read(&avr->link, region, offset, buffer, len);
}

static int avr8_write_memory(struct target *target, target_addr_t address, uint32_t size, uint32_t count,
	const uint8_t *buffer)
{
	struct avr8 *avr = target_to_avr8(target);
	uint32_t len = size * count, offset = 0;
	if (!avr->opened)
		return ERROR_TARGET_NOT_EXAMINED;
	if (address > UINT32_MAX || !len)
		return len ? ERROR_TARGET_UNALIGNED_ACCESS : ERROR_OK;
	if (target->state != TARGET_HALTED)
		return ERROR_TARGET_NOT_HALTED;
	enum avr8_region region = avr8_region_of(avr->link.config.device, address, &offset);
	if (region == AVR8_REGION_INVALID)
		return ERROR_TARGET_UNALIGNED_ACCESS;
	if (region == AVR8_REGION_FLASH)
		return avr8_write_flash(avr, offset, buffer, len);
	int result = avr8_flush(target);
	if (result != ERROR_OK)
		return result;
	result = avr->ops->write(&avr->link, region, offset, buffer, len);
	if (region == AVR8_REGION_DATA)
		avr8_invalidate(avr);	/* the data space includes the register file and SREG/SP on classic parts */
	else if (region != AVR8_REGION_EEPROM)
		avr->programming = true;	/* fuses, lock bits, user row: leave programming mode on the next flush */
	return result;
}

/* ---- breakpoints ---- */

static int avr8_add_breakpoint(struct target *target, struct breakpoint *bp)
{
	struct avr8 *avr = target_to_avr8(target);
	if (!avr->ops->can_debug || bp->address >= avr->link.config.device->flash_size)
		return ERROR_TARGET_RESOURCE_NOT_AVAILABLE;
	int result = avr8_flush(target);
	if (result != ERROR_OK)
		return result;
	if (bp->type == BKPT_HARD) {
		for (unsigned int slot = 0; slot < avr->ops->hw_breakpoints && slot < AVR8_MAX_HW_BP; slot++) {
			if (avr->hw_bp_used & (1u << slot))
				continue;
			result = avr->ops->set_hw_breakpoint(&avr->link, slot, bp->address, true);
			if (result != ERROR_OK)
				return result;
			avr->hw_bp_used |= 1u << slot;
			breakpoint_hw_set(bp, slot);
			return ERROR_OK;
		}
		LOG_INFO("avr8: no free hardware breakpoint");
		return ERROR_TARGET_RESOURCE_NOT_AVAILABLE;
	}
	result = avr->ops->set_sw_breakpoint(&avr->link, bp->address, true);
	if (result != ERROR_OK)
		return ERROR_TARGET_RESOURCE_NOT_AVAILABLE;
	bp->is_set = true;
	return ERROR_OK;
}

static int avr8_remove_breakpoint(struct target *target, struct breakpoint *bp)
{
	struct avr8 *avr = target_to_avr8(target);
	if (!bp->is_set)
		return ERROR_OK;
	int result;
	if (bp->type == BKPT_HARD) {
		result = avr->ops->set_hw_breakpoint(&avr->link, bp->number, bp->address, false);
		avr->hw_bp_used &= ~(1u << bp->number);
	} else {
		result = avr->ops->set_sw_breakpoint(&avr->link, bp->address, false);
	}
	bp->is_set = false;
	return result;
}

static int avr8_add_watchpoint(struct target *target, struct watchpoint *wp)
{
	(void)target;
	(void)wp;
	/* the AVR8 generic data-breakpoint modes are not publicly described: not offered */
	return ERROR_TARGET_RESOURCE_NOT_AVAILABLE;
}

static int avr8_remove_watchpoint(struct target *target, struct watchpoint *wp)
{
	(void)target;
	(void)wp;
	return ERROR_OK;
}

/* ---- setup ---- */

static int avr8_get_gdb_reg_list(struct target *target, struct reg **reg_list[], int *reg_list_size,
	enum target_register_class reg_class)
{
	(void)reg_class;
	struct avr8 *avr = target_to_avr8(target);
	*reg_list = malloc(AVR8_NUM_REGS * sizeof(**reg_list));
	if (!*reg_list)
		return ERROR_FAIL;
	for (unsigned int i = 0; i < AVR8_NUM_REGS; i++)
		(*reg_list)[i] = &avr->regs[i];
	*reg_list_size = AVR8_NUM_REGS;
	return ERROR_OK;
}

static int avr8_target_create(struct target *target)
{
	struct avr8 *avr = calloc(1, sizeof(*avr));
	if (!avr)
		return ERROR_FAIL;
	avr->ops = &avr8_edbg_hid_ops;
	avr->link.config.vid = 0x03eb;
	avr->link.config.pid = 0x2141;	/* Atmel-ICE */
	avr->link.config.port = 4441;
	avr->link.config.baud = 115200;
	target->arch_info = avr;
	return ERROR_OK;
}

static int avr8_init_target(struct command_context *cmd_ctx, struct target *target)
{
	(void)cmd_ctx;
	struct avr8 *avr = target_to_avr8(target);
	avr->core_cache = calloc(1, sizeof(*avr->core_cache));
	if (!avr->core_cache)
		return ERROR_FAIL;
	for (unsigned int i = 0; i < AVR8_NUM_REGS; i++) {
		struct reg *r = &avr->regs[i];
		avr->arch_regs[i].target = target;
		avr->arch_regs[i].number = i;
		r->name = avr8_reg_names[i];
		r->number = i;
		r->feature = &avr8_reg_feature;
		r->value = avr->values[i];
		r->exist = true;
		r->size = i < 33 ? 8 : i == AVR8_REG_SP ? 16 : 32;
		r->group = "general";
		r->arch_info = &avr->arch_regs[i];
		r->type = &avr8_reg_type;
	}
	avr->core_cache->name = "AVR8 registers";
	avr->core_cache->reg_list = avr->regs;
	avr->core_cache->num_regs = AVR8_NUM_REGS;
	target->reg_cache = avr->core_cache;
	return ERROR_OK;
}

static int avr8_examine(struct target *target)
{
	struct avr8 *avr = target_to_avr8(target);
	struct avr8_link_config *c = &avr->link.config;
	if (avr->opened) {
		target_set_examined(target);
		return ERROR_OK;
	}
	if (!avr->device_name) {
		LOG_ERROR("avr8: no device configured (avr8 configure <target> -device <name>)");
		return ERROR_FAIL;
	}
	c->device = avr8_find_device(avr->device_name);
	if (!c->device) {
		LOG_ERROR("avr8: unknown device %s (see 'avr8 devices')", avr->device_name);
		return ERROR_FAIL;
	}
	if (c->phy == AVR8_PHY_NONE) {
		if (c->device->interfaces & AVR8_IF_UPDI)
			c->phy = AVR8_PHY_UPDI;
		else if (c->device->interfaces & AVR8_IF_DW)
			c->phy = AVR8_PHY_DEBUGWIRE;
		else if (c->device->interfaces & AVR8_IF_JTAG)
			c->phy = AVR8_PHY_JTAG;
	}
	if (c->phy == AVR8_PHY_NONE || (c->device->arch != AVR8_ARCH_AVR8 && c->device->arch != AVR8_ARCH_AVR8X)) {
		LOG_ERROR("avr8: %s has no debugWIRE, megaAVR JTAG or UPDI interface (TPI parts cannot be debugged)",
			c->device->name);
		return ERROR_FAIL;
	}
	if ((c->phy == AVR8_PHY_UPDI) != (c->device->arch == AVR8_ARCH_AVR8X)) {
		LOG_ERROR("avr8: %s does not have the selected interface", c->device->name);
		return ERROR_FAIL;
	}
	c->serial = avr->serial;
	c->host = avr->host;
	c->tty = avr->tty;
	free(avr->page);
	avr->page = calloc(1, c->device->flash_page ? c->device->flash_page : 2);
	if (!avr->page)
		return ERROR_FAIL;
	avr->link.ops = avr->ops;
	int result = avr->ops->open(&avr->link);
	if (result == ERROR_OK)
		result = avr->ops->attach(&avr->link);
	if (result != ERROR_OK) {
		avr->ops->close(&avr->link);
		return result;
	}
	avr->opened = true;
	avr8_mark_halted(target, DBG_REASON_DBGRQ);
	target_set_examined(target);
	LOG_INFO("avr8: %s over %s, core %s", c->device->name, avr->ops->name,
		avr->ops->can_debug ? "halted" : "held in programming mode (no run control)");
	return ERROR_OK;
}

static void avr8_deinit_target(struct target *target)
{
	struct avr8 *avr = target_to_avr8(target);
	if (!avr)
		return;
	if (avr->opened) {
		avr8_flush(target);
		avr->ops->detach(&avr->link);
		avr->ops->close(&avr->link);
	}
	free(avr->page);
	free(avr->core_cache);
	free(avr->device_name);
	free(avr->serial);
	free(avr->host);
	free(avr->tty);
	free(avr);
	target->arch_info = NULL;
	target->reg_cache = NULL;
}

static int avr8_arch_state(struct target *target)
{
	struct avr8 *avr = target_to_avr8(target);
	uint32_t pc = 0;
	if (avr8_read_core(target) == ERROR_OK)
		pc = buf_get_u32(avr->regs[AVR8_REG_PC].value, 0, 32);
	LOG_USER("target halted due to %s, pc: 0x%05" PRIx32, debug_reason_name(target), pc);
	return ERROR_OK;
}

static const char *avr8_get_gdb_arch(const struct target *target)
{
	(void)target;
	return "avr";
}

/* ---- commands ---- */

static struct target *avr8_cmd_target(struct command_invocation *cmd, const char *name)
{
	struct target *target = name ? get_target(name) : get_current_target(CMD_CTX);
	if (!avr8_is_target(target)) {
		command_print(cmd, "not an avr8 target");
		return NULL;
	}
	return target;
}

COMMAND_HANDLER(avr8_handle_configure)
{
	if (CMD_ARGC < 1 || !(CMD_ARGC & 1))
		return ERROR_COMMAND_SYNTAX_ERROR;
	struct target *target = avr8_cmd_target(CMD, CMD_ARGV[0]);
	if (!target)
		return ERROR_COMMAND_ARGUMENT_INVALID;
	struct avr8 *avr = target_to_avr8(target);
	struct avr8_link_config *c = &avr->link.config;
	for (unsigned int i = 1; i + 1 < CMD_ARGC; i += 2) {
		const char *opt = CMD_ARGV[i], *value = CMD_ARGV[i + 1];
		if (strcmp(opt, "-link") == 0) {
			if (strcmp(value, "edbg-hid") == 0 || strcmp(value, "edbg") == 0)
				avr->ops = &avr8_edbg_hid_ops;
			else if (strcmp(value, "edbg-tcp") == 0)
				avr->ops = &avr8_edbg_tcp_ops;
			else if (strcmp(value, "serialupdi") == 0)
				avr->ops = &avr8_updi_serial_ops;
			else
				return ERROR_COMMAND_ARGUMENT_INVALID;
		} else if (strcmp(opt, "-device") == 0) {
			if (!avr8_find_device(value)) {
				command_print(CMD, "unknown device %s (see 'avr8 devices')", value);
				return ERROR_COMMAND_ARGUMENT_INVALID;
			}
			avr8_replace(&avr->device_name, value);
		} else if (strcmp(opt, "-interface") == 0) {
			if (strcmp(value, "debugwire") == 0 || strcmp(value, "dw") == 0)
				c->phy = AVR8_PHY_DEBUGWIRE;
			else if (strcmp(value, "jtag") == 0)
				c->phy = AVR8_PHY_JTAG;
			else if (strcmp(value, "updi") == 0)
				c->phy = AVR8_PHY_UPDI;
			else
				return ERROR_COMMAND_ARGUMENT_INVALID;
		} else if (strcmp(opt, "-vid") == 0) {
			COMMAND_PARSE_NUMBER(u16, value, c->vid);
		} else if (strcmp(opt, "-pid") == 0) {
			COMMAND_PARSE_NUMBER(u16, value, c->pid);
		} else if (strcmp(opt, "-serial") == 0) {
			avr8_replace(&avr->serial, value);
		} else if (strcmp(opt, "-host") == 0) {
			avr8_replace(&avr->host, value);
		} else if (strcmp(opt, "-port") == 0) {
			COMMAND_PARSE_NUMBER(uint, value, c->port);
		} else if (strcmp(opt, "-tty") == 0) {
			avr8_replace(&avr->tty, value);
		} else if (strcmp(opt, "-baud") == 0) {
			COMMAND_PARSE_NUMBER(uint, value, c->baud);
		} else if (strcmp(opt, "-clock") == 0) {
			COMMAND_PARSE_NUMBER(uint, value, c->clock_khz);
		} else {
			command_print(CMD, "unknown avr8 configure option %s", opt);
			return ERROR_COMMAND_ARGUMENT_INVALID;
		}
	}
	return ERROR_OK;
}

COMMAND_HANDLER(avr8_handle_devices)
{
	for (size_t i = 0; i < ARRAY_SIZE(avr8_devices); i++) {
		const struct avr8_device *d = &avr8_devices[i];
		command_print(CMD, "%-14s %02x%02x%02x flash %6u eeprom %4u%s%s%s%s", d->name, d->signature[0],
			d->signature[1], d->signature[2], d->flash_size, d->eeprom_size,
			d->interfaces & AVR8_IF_DW ? " debugwire" : "", d->interfaces & AVR8_IF_JTAG ? " jtag" : "",
			d->interfaces & AVR8_IF_UPDI ? " updi" : "", d->interfaces & AVR8_IF_TPI ? " tpi(no debug)" : "");
	}
	return ERROR_OK;
}

COMMAND_HANDLER(avr8_handle_flush)
{
	struct target *target = avr8_cmd_target(CMD, CMD_ARGC ? CMD_ARGV[0] : NULL);
	if (!target)
		return ERROR_COMMAND_ARGUMENT_INVALID;
	int result = avr8_flush(target);
	if (result == ERROR_OK && target_to_avr8(target)->ops->can_debug)
		target->state = TARGET_HALTED;
	return result;
}

COMMAND_HANDLER(avr8_handle_erase)
{
	struct target *target = avr8_cmd_target(CMD, CMD_ARGC ? CMD_ARGV[0] : NULL);
	if (!target)
		return ERROR_COMMAND_ARGUMENT_INVALID;
	struct avr8 *avr = target_to_avr8(target);
	if (!avr->opened)
		return ERROR_TARGET_NOT_EXAMINED;
	if (target->state != TARGET_HALTED)
		return ERROR_TARGET_NOT_HALTED;
	avr->page_valid = false;
	avr->page_dirty = false;
	int result = avr8_flush(target);
	if (result == ERROR_OK)
		result = avr->ops->erase_chip(&avr->link);
	avr8_invalidate(avr);
	if (result == ERROR_OK)
		command_print(CMD, "chip erased");
	return result;
}

static const struct command_registration avr8_subcommands[] = {
	{
		.name = "configure",
		.handler = avr8_handle_configure,
		.mode = COMMAND_CONFIG,
		.help = "configure the probe link and device of an avr8 target",
		.usage = "target [-link edbg-hid|edbg-tcp|serialupdi] -device name [-interface debugwire|jtag|updi] "
			"[-vid id] [-pid id] [-serial sn] [-host name] [-port n] [-tty path] [-baud n] [-clock khz]",
	},
	{
		.name = "devices",
		.handler = avr8_handle_devices,
		.mode = COMMAND_ANY,
		.help = "list the known AVR devices",
		.usage = "",
	},
	{
		.name = "flush",
		.handler = avr8_handle_flush,
		.mode = COMMAND_EXEC,
		.help = "write the cached flash page and leave programming mode (after load_image)",
		.usage = "[target]",
	},
	{
		.name = "erase",
		.handler = avr8_handle_erase,
		.mode = COMMAND_EXEC,
		.help = "chip erase (megaAVR JTAG, UPDI)",
		.usage = "[target]",
	},
	COMMAND_REGISTRATION_DONE
};

static const struct command_registration avr8_command_handlers[] = {
	{
		.name = "avr8",
		.mode = COMMAND_ANY,
		.help = "AVR 8-bit target commands",
		.usage = "",
		.chain = avr8_subcommands,
	},
	COMMAND_REGISTRATION_DONE
};

struct target_type avr8_target = {
	.name = AVR8_TARGET_NAME,
	.arch_state = avr8_arch_state,
	.get_gdb_arch = avr8_get_gdb_arch,
	.commands = avr8_command_handlers,
	.poll = avr8_poll,
	.halt = avr8_halt,
	.resume = avr8_resume,
	.step = avr8_step,
	.assert_reset = avr8_assert_reset,
	.deassert_reset = avr8_deassert_reset,
	.soft_reset_halt = avr8_soft_reset_halt,
	.get_gdb_reg_list = avr8_get_gdb_reg_list,
	.get_gdb_reg_list_noread = avr8_get_gdb_reg_list,
	.read_memory = avr8_read_memory,
	.write_memory = avr8_write_memory,
	.add_breakpoint = avr8_add_breakpoint,
	.remove_breakpoint = avr8_remove_breakpoint,
	.add_watchpoint = avr8_add_watchpoint,
	.remove_watchpoint = avr8_remove_watchpoint,
	.target_create = avr8_target_create,
	.init_target = avr8_init_target,
	.examine = avr8_examine,
	.deinit_target = avr8_deinit_target,
};
