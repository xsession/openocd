// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * AVR8 link: UPDI over a plain serial port ("SerialUPDI": a USB-UART with TX and RX joined through a resistor).
 *
 * Programming and memory access only. UPDI's on-chip debug (halt, step, breakpoints) is not publicly documented,
 * so this link does not offer it: the target reports itself halted (the core is held in programming mode) and the
 * core registers read as zero.
 *
 * Written from the UPDI chapter of the tinyAVR 0/1-series and megaAVR 0-series data sheets and from Microchip's
 * MIT-licensed pymcuprog (serialupdi/physical.py, link.py, application.py, nvmp0.py). No code was copied.
 * Supported NVM controller: version 0 ("P:0": tinyAVR 0/1/2-series, megaAVR 0-series).
 *
 * NOT hardware-verified: tested only against contrib/avr8/fake_updi.py on a pseudo-terminal.
 */

#ifdef HAVE_CONFIG_H
#include "config.h"
#endif

#ifndef _WIN32

#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <string.h>
#include <stdlib.h>
#include <termios.h>
#include <unistd.h>

#include <helper/log.h>
#include <helper/time_support.h>
#include <target/target.h>

#include "avr8.h"

#define UPDI_SYNC		0x55
#define UPDI_ACK		0x40
#define UPDI_LDS		0x00
#define UPDI_STS		0x40
#define UPDI_LD			0x20
#define UPDI_ST			0x60
#define UPDI_LDCS		0x80
#define UPDI_STCS		0xC0
#define UPDI_REPEAT		0xA0
#define UPDI_KEY		0xE0
#define UPDI_PTR_INC		0x04
#define UPDI_PTR_ADDRESS	0x08
#define UPDI_ADDRESS_16		0x04
#define UPDI_DATA_8		0x00
#define UPDI_DATA_16		0x01
#define UPDI_KEY_SIB		0x04
#define UPDI_SIB_32		0x02

#define CS_STATUSA		0x00
#define CS_CTRLA		0x02
#define CS_CTRLB		0x03
#define CS_ASI_KEY_STATUS	0x07
#define CS_ASI_RESET_REQ	0x08
#define CS_ASI_SYS_STATUS	0x0B
#define CTRLA_IBDLY		0x80
#define CTRLB_CCDETDIS		0x08
#define CTRLB_UPDIDIS		0x04
#define KEY_STATUS_NVMPROG	0x10
#define SYS_STATUS_NVMPROG	0x08
#define SYS_STATUS_LOCKSTATUS	0x01
#define RESET_REQ_VALUE		0x59

/* NVMCTRL version 0 */
#define NVM_CTRLA		0x00
#define NVM_STATUS		0x02
#define NVM_DATA		0x06
#define NVM_ADDR		0x08
#define NVM_CMD_ERWP		0x03
#define NVM_CMD_PBC		0x04
#define NVM_CMD_CHER		0x05
#define NVM_CMD_WFU		0x07
#define NVM_STATUS_WRERROR	0x04
#define NVM_STATUS_BUSY		0x03

#define UPDI_TIMEOUT_MS		200

struct updi {
	int fd;
	unsigned int baud;
	bool prog_mode;
};

static struct updi *updi_of(struct avr8_link *link)
{
	return link->priv;
}

static speed_t updi_speed(unsigned int baud)
{
	switch (baud) {
	case 300: return B300;
	case 9600: return B9600;
	case 19200: return B19200;
	case 38400: return B38400;
	case 57600: return B57600;
	case 115200: return B115200;
	case 230400: return B230400;
#ifdef B460800
	case 460800: return B460800;
#endif
#ifdef B921600
	case 921600: return B921600;
#endif
	default: return 0;
	}
}

static int updi_setup_port(struct updi *u, unsigned int baud, bool two_stop)
{
	struct termios t;
	if (tcgetattr(u->fd, &t) != 0)
		return ERROR_FAIL;
	cfmakeraw(&t);
	t.c_cflag |= CLOCAL | CREAD | PARENB;
	t.c_cflag &= ~(PARODD | CSIZE | CRTSCTS);
	t.c_cflag |= CS8;
	if (two_stop)
		t.c_cflag |= CSTOPB;
	else
		t.c_cflag &= ~CSTOPB;
	t.c_cc[VMIN] = 0;
	t.c_cc[VTIME] = 0;
	speed_t s = updi_speed(baud);
	if (!s) {
		LOG_ERROR("avr8 updi: unsupported baud rate %u", baud);
		return ERROR_FAIL;
	}
	cfsetispeed(&t, s);
	cfsetospeed(&t, s);
	if (tcsetattr(u->fd, TCSANOW, &t) != 0)
		return ERROR_FAIL;
	tcflush(u->fd, TCIOFLUSH);
	return ERROR_OK;
}

static int updi_read_raw(struct updi *u, uint8_t *buf, size_t len, unsigned int timeout_ms)
{
	size_t got = 0;
	int64_t deadline = timeval_ms() + timeout_ms;
	while (got < len) {
		int64_t left = deadline - timeval_ms();
		if (left <= 0)
			return ERROR_TIMEOUT_REACHED;
		struct pollfd p = {.fd = u->fd, .events = POLLIN};
		int r = poll(&p, 1, (int)left);
		if (r < 0 && errno != EINTR)
			return ERROR_FAIL;
		if (r <= 0)
			continue;
		ssize_t n = read(u->fd, buf + got, len - got);
		if (n < 0 && errno != EAGAIN && errno != EINTR)
			return ERROR_FAIL;
		if (n > 0)
			got += n;
	}
	return ERROR_OK;
}

/* Send bytes and consume their echo (TX and RX share the UPDI wire). */
static int updi_send(struct updi *u, const uint8_t *buf, size_t len)
{
	for (size_t done = 0; done < len; ) {
		ssize_t n = write(u->fd, buf + done, len - done);
		if (n < 0 && errno != EAGAIN && errno != EINTR)
			return ERROR_FAIL;
		if (n > 0)
			done += n;
	}
	uint8_t echo[64];
	for (size_t done = 0; done < len; ) {
		size_t n = MIN(len - done, sizeof(echo));
		if (updi_read_raw(u, echo, n, UPDI_TIMEOUT_MS) != ERROR_OK) {
			LOG_DEBUG("avr8 updi: no echo (is TX joined to RX?)");
			return ERROR_FAIL;
		}
		if (memcmp(echo, buf + done, n) != 0) {
			LOG_DEBUG("avr8 updi: echo mismatch");
			return ERROR_FAIL;
		}
		done += n;
	}
	return ERROR_OK;
}

static int updi_recv(struct updi *u, uint8_t *buf, size_t len)
{
	int result = updi_read_raw(u, buf, len, UPDI_TIMEOUT_MS);
	if (result != ERROR_OK)
		LOG_DEBUG("avr8 updi: receive timeout (%zu bytes)", len);
	return result;
}

static int updi_ack(struct updi *u)
{
	uint8_t ack;
	if (updi_recv(u, &ack, 1) != ERROR_OK || ack != UPDI_ACK) {
		LOG_DEBUG("avr8 updi: no ACK");
		return ERROR_FAIL;
	}
	return ERROR_OK;
}

static int updi_ldcs(struct updi *u, uint8_t reg, uint8_t *value)
{
	uint8_t cmd[2] = {UPDI_SYNC, UPDI_LDCS | reg};
	if (updi_send(u, cmd, 2) != ERROR_OK)
		return ERROR_FAIL;
	return updi_recv(u, value, 1);
}

static int updi_stcs(struct updi *u, uint8_t reg, uint8_t value)
{
	uint8_t cmd[3] = {UPDI_SYNC, UPDI_STCS | reg, value};
	return updi_send(u, cmd, 3);
}

static int updi_double_break(struct updi *u)
{
	/* a 0x00 at 300 baud holds the line low for > 24.6 ms: a BREAK whatever state the UPDI is in */
	if (updi_setup_port(u, 300, false) != ERROR_OK)
		return ERROR_FAIL;
	uint8_t zero = 0, echo[2];
	for (int i = 0; i < 2; i++) {
		if (write(u->fd, &zero, 1) != 1)
			return ERROR_FAIL;
		updi_read_raw(u, echo, 1, 100);
	}
	alive_sleep(10);
	return updi_setup_port(u, u->baud, true);
}

static int updi_init_link(struct updi *u)
{
	for (int attempt = 0; attempt < 2; attempt++) {
		uint8_t status = 0;
		if (updi_stcs(u, CS_CTRLB, CTRLB_CCDETDIS) == ERROR_OK &&
				updi_stcs(u, CS_CTRLA, CTRLA_IBDLY) == ERROR_OK &&
				updi_ldcs(u, CS_STATUSA, &status) == ERROR_OK && status != 0) {
			LOG_DEBUG("avr8 updi: STATUSA 0x%02x", status);
			return ERROR_OK;
		}
		updi_double_break(u);
	}
	LOG_ERROR("avr8 updi: no UPDI response (wiring, power, or UPDI pin disabled by fuse?)");
	return ERROR_FAIL;
}

static int updi_lds(struct updi *u, uint16_t address, uint8_t *value)
{
	uint8_t cmd[4] = {UPDI_SYNC, UPDI_LDS | UPDI_ADDRESS_16 | UPDI_DATA_8, address & 0xFF, address >> 8};
	if (updi_send(u, cmd, 4) != ERROR_OK)
		return ERROR_FAIL;
	return updi_recv(u, value, 1);
}

static int updi_sts(struct updi *u, uint16_t address, uint8_t value)
{
	uint8_t cmd[4] = {UPDI_SYNC, UPDI_STS | UPDI_ADDRESS_16 | UPDI_DATA_8, address & 0xFF, address >> 8};
	if (updi_send(u, cmd, 4) != ERROR_OK || updi_ack(u) != ERROR_OK)
		return ERROR_FAIL;
	if (updi_send(u, &value, 1) != ERROR_OK)
		return ERROR_FAIL;
	return updi_ack(u);
}

static int updi_st_ptr(struct updi *u, uint16_t address)
{
	uint8_t cmd[4] = {UPDI_SYNC, UPDI_ST | UPDI_PTR_ADDRESS | UPDI_DATA_16, address & 0xFF, address >> 8};
	if (updi_send(u, cmd, 4) != ERROR_OK)
		return ERROR_FAIL;
	return updi_ack(u);
}

static int updi_repeat(struct updi *u, unsigned int count)
{
	uint8_t cmd[3] = {UPDI_SYNC, UPDI_REPEAT | UPDI_DATA_8, (count - 1) & 0xFF};
	return updi_send(u, cmd, 3);
}

static int updi_read_data(struct updi *u, uint16_t address, uint8_t *buf, uint32_t len)
{
	while (len) {
		uint32_t n = MIN(len, 256u);
		if (n == 1) {
			if (updi_lds(u, address, buf) != ERROR_OK)
				return ERROR_FAIL;
		} else {
			uint8_t cmd[2] = {UPDI_SYNC, UPDI_LD | UPDI_PTR_INC | UPDI_DATA_8};
			if (updi_st_ptr(u, address) != ERROR_OK || updi_repeat(u, n) != ERROR_OK ||
					updi_send(u, cmd, 2) != ERROR_OK || updi_recv(u, buf, n) != ERROR_OK)
				return ERROR_FAIL;
		}
		address += n;
		buf += n;
		len -= n;
	}
	return ERROR_OK;
}

/* byte (or word) stores through the pointer, each acknowledged */
static int updi_write_data(struct updi *u, uint16_t address, const uint8_t *buf, uint32_t len, bool words)
{
	if (words && (len & 1))
		return ERROR_FAIL;
	if (len == 1)
		return updi_sts(u, address, buf[0]);
	if (updi_st_ptr(u, address) != ERROR_OK)
		return ERROR_FAIL;
	unsigned int step = words ? 2 : 1;
	for (uint32_t i = 0; i < len; i += step) {
		uint8_t cmd[4] = {UPDI_SYNC, UPDI_ST | UPDI_PTR_INC | (words ? UPDI_DATA_16 : UPDI_DATA_8), buf[i],
			words ? buf[i + 1] : 0};
		if (updi_send(u, cmd, 2 + step) != ERROR_OK || updi_ack(u) != ERROR_OK)
			return ERROR_FAIL;
	}
	return ERROR_OK;
}

static int updi_key(struct updi *u, const char *key)
{
	uint8_t cmd[10] = {UPDI_SYNC, UPDI_KEY | 0x00};
	for (int i = 0; i < 8; i++)
		cmd[2 + i] = key[7 - i];
	return updi_send(u, cmd, sizeof(cmd));
}

static int updi_reset(struct updi *u, bool apply)
{
	return updi_stcs(u, CS_ASI_RESET_REQ, apply ? RESET_REQ_VALUE : 0);
}

static int updi_enter_prog(struct updi *u)
{
	uint8_t status = 0;
	if (updi_ldcs(u, CS_ASI_SYS_STATUS, &status) == ERROR_OK && (status & SYS_STATUS_NVMPROG)) {
		u->prog_mode = true;
		return ERROR_OK;
	}
	if (updi_reset(u, true) != ERROR_OK || updi_key(u, "NVMProg ") != ERROR_OK ||
			updi_ldcs(u, CS_ASI_KEY_STATUS, &status) != ERROR_OK)
		return ERROR_FAIL;
	if (!(status & KEY_STATUS_NVMPROG)) {
		LOG_ERROR("avr8 updi: NVMPROG key not accepted");
		return ERROR_FAIL;
	}
	if (updi_reset(u, true) != ERROR_OK || updi_reset(u, false) != ERROR_OK)
		return ERROR_FAIL;
	int64_t deadline = timeval_ms() + 100;
	do {
		if (updi_ldcs(u, CS_ASI_SYS_STATUS, &status) != ERROR_OK)
			return ERROR_FAIL;
		if (!(status & SYS_STATUS_LOCKSTATUS))
			break;
	} while (timeval_ms() < deadline);
	if (status & SYS_STATUS_LOCKSTATUS) {
		LOG_ERROR("avr8 updi: device is locked; unlocking it (chip erase by key) is not implemented");
		return ERROR_FAIL;
	}
	if (!(status & SYS_STATUS_NVMPROG)) {
		LOG_ERROR("avr8 updi: failed to enter NVM programming mode");
		return ERROR_FAIL;
	}
	u->prog_mode = true;
	return ERROR_OK;
}

static int updi_leave_prog(struct updi *u)
{
	if (updi_reset(u, true) != ERROR_OK || updi_reset(u, false) != ERROR_OK)
		return ERROR_FAIL;
	u->prog_mode = false;
	return updi_stcs(u, CS_CTRLB, CTRLB_UPDIDIS | CTRLB_CCDETDIS);
}

static int nvm_wait(struct updi *u, uint16_t nvmctrl, unsigned int timeout_ms)
{
	int64_t deadline = timeval_ms() + timeout_ms;
	uint8_t status = 0;
	do {
		if (updi_lds(u, nvmctrl + NVM_STATUS, &status) != ERROR_OK)
			return ERROR_FAIL;
		if (status & NVM_STATUS_WRERROR) {
			LOG_ERROR("avr8 updi: NVM write error");
			return ERROR_FAIL;
		}
		if (!(status & NVM_STATUS_BUSY))
			return ERROR_OK;
	} while (timeval_ms() < deadline);
	LOG_ERROR("avr8 updi: NVM controller busy timeout");
	return ERROR_TIMEOUT_REACHED;
}

static int nvm_command(struct updi *u, uint16_t nvmctrl, uint8_t cmd)
{
	return updi_sts(u, nvmctrl + NVM_CTRLA, cmd);
}

static int nvm_write_page(struct updi *u, uint16_t nvmctrl, uint16_t address, const uint8_t *buf, uint32_t len,
	bool words)
{
	if (nvm_wait(u, nvmctrl, 100) != ERROR_OK || nvm_command(u, nvmctrl, NVM_CMD_PBC) != ERROR_OK ||
			nvm_wait(u, nvmctrl, 100) != ERROR_OK || updi_write_data(u, address, buf, len, words) != ERROR_OK ||
			nvm_command(u, nvmctrl, NVM_CMD_ERWP) != ERROR_OK)
		return ERROR_FAIL;
	return nvm_wait(u, nvmctrl, 500);
}

/* ---- link operations ---- */

static int updi_open(struct avr8_link *link)
{
	const struct avr8_device *d = link->config.device;
	if (d->arch != AVR8_ARCH_AVR8X) {
		LOG_ERROR("avr8 updi: %s is not a UPDI part", d->name);
		return ERROR_FAIL;
	}
	if (!link->config.tty || !*link->config.tty) {
		LOG_ERROR("avr8 updi: no serial port given (-tty)");
		return ERROR_FAIL;
	}
	struct updi *u = calloc(1, sizeof(*u));
	if (!u)
		return ERROR_FAIL;
	link->priv = u;
	u->baud = link->config.baud ? link->config.baud : 115200;
	u->fd = open(link->config.tty, O_RDWR | O_NOCTTY | O_NONBLOCK);
	if (u->fd < 0) {
		LOG_ERROR("avr8 updi: cannot open %s: %s", link->config.tty, strerror(errno));
		return ERROR_FAIL;
	}
	if (updi_setup_port(u, u->baud, true) != ERROR_OK || updi_init_link(u) != ERROR_OK)
		return ERROR_FAIL;

	uint8_t sib[33] = {0};
	uint8_t cmd[2] = {UPDI_SYNC, UPDI_KEY | UPDI_KEY_SIB | UPDI_SIB_32};
	if (updi_send(u, cmd, 2) != ERROR_OK || updi_recv(u, sib, 32) != ERROR_OK)
		return ERROR_FAIL;
	LOG_INFO("avr8 updi: SIB \"%.32s\"", (const char *)sib);
	if (memcmp(sib + 8, "P:0", 3) != 0) {
		LOG_ERROR("avr8 updi: NVM controller \"%.3s\" not supported (only P:0)", (const char *)sib + 8);
		return ERROR_FAIL;
	}
	if (updi_enter_prog(u) != ERROR_OK)
		return ERROR_FAIL;
	uint8_t sig[3];
	if (updi_read_data(u, d->updi.sigrow_base, sig, 3) != ERROR_OK)
		return ERROR_FAIL;
	if (memcmp(sig, d->signature, 3) != 0) {
		LOG_ERROR("avr8 updi: signature %02x %02x %02x does not match %s (%02x %02x %02x)", sig[0], sig[1],
			sig[2], d->name, d->signature[0], d->signature[1], d->signature[2]);
		return ERROR_FAIL;
	}
	LOG_INFO("avr8 updi: %s in programming mode", d->name);
	return ERROR_OK;
}

static void updi_close(struct avr8_link *link)
{
	struct updi *u = updi_of(link);
	if (!u)
		return;
	if (u->fd >= 0) {
		if (u->prog_mode)
			updi_leave_prog(u);
		close(u->fd);
	}
	free(u);
	link->priv = NULL;
}

static int updi_attach(struct avr8_link *link)
{
	return updi_enter_prog(updi_of(link));
}

static int updi_detach(struct avr8_link *link)
{
	struct updi *u = updi_of(link);
	return u->prog_mode ? updi_leave_prog(u) : ERROR_OK;
}

static int updi_poll(struct avr8_link *link, bool *halted)
{
	*halted = true;
	return ERROR_OK;
}

static int updi_reset_op(struct avr8_link *link)
{
	/* re-entering programming mode resets the core and keeps it there */
	struct updi *u = updi_of(link);
	if (updi_reset(u, true) != ERROR_OK || updi_reset(u, false) != ERROR_OK)
		return ERROR_FAIL;
	u->prog_mode = false;
	return updi_enter_prog(u);
}

static int updi_read_pc(struct avr8_link *link, uint32_t *pc)
{
	*pc = 0;
	return ERROR_OK;
}

static int updi_read_regs(struct avr8_link *link, uint8_t regs[32], uint8_t *sreg, uint16_t *sp)
{
	memset(regs, 0, 32);
	*sreg = 0;
	*sp = 0;
	return ERROR_OK;
}

static uint32_t updi_region_base(const struct avr8_device *d, enum avr8_region region, bool *ok)
{
	*ok = true;
	switch (region) {
	case AVR8_REGION_FLASH: return d->updi.prog_base;
	case AVR8_REGION_DATA: return 0;
	case AVR8_REGION_EEPROM: return d->updi.eeprom_base;
	case AVR8_REGION_FUSES: return d->updi.fuses_base;
	case AVR8_REGION_LOCK: return d->updi.lock_base;
	case AVR8_REGION_SIGNATURE: return d->updi.sigrow_base;
	case AVR8_REGION_USERSIG: return d->updi.userrow_base;
	default:
		*ok = false;
		return 0;
	}
}

static int updi_read(struct avr8_link *link, enum avr8_region region, uint32_t offset, uint8_t *buf, uint32_t len)
{
	bool ok;
	uint32_t base = updi_region_base(link->config.device, region, &ok);
	if (!ok || base + offset + len > 0x10000)
		return ERROR_FAIL;
	return updi_read_data(updi_of(link), base + offset, buf, len);
}

static int updi_write(struct avr8_link *link, enum avr8_region region, uint32_t offset, const uint8_t *buf,
	uint32_t len)
{
	struct updi *u = updi_of(link);
	const struct avr8_device *d = link->config.device;
	uint16_t nvm = d->updi.nvmctrl_base;
	bool ok;
	uint32_t base = updi_region_base(d, region, &ok);
	if (!ok || base + offset + len > 0x10000)
		return ERROR_FAIL;
	switch (region) {
	case AVR8_REGION_DATA:
		return updi_write_data(u, offset, buf, len, false);
	case AVR8_REGION_EEPROM:
	case AVR8_REGION_USERSIG: {
		/* page-wise erase/write; the user row is EEPROM-like on NVM P:0 */
		uint32_t page = region == AVR8_REGION_EEPROM ? d->eeprom_page : d->updi.userrow_size;
		if (!page)
			page = 32;
		while (len) {
			uint32_t n = MIN(len, page - (offset % page));
			if (nvm_write_page(u, nvm, base + offset, buf, n, false) != ERROR_OK)
				return ERROR_FAIL;
			offset += n;
			buf += n;
			len -= n;
		}
		return ERROR_OK;
	}
	case AVR8_REGION_FUSES:
	case AVR8_REGION_LOCK:
		for (uint32_t i = 0; i < len; i++) {
			uint16_t a = base + offset + i;
			if (nvm_wait(u, nvm, 100) != ERROR_OK || updi_sts(u, nvm + NVM_ADDR, a & 0xFF) != ERROR_OK ||
					updi_sts(u, nvm + NVM_ADDR + 1, a >> 8) != ERROR_OK ||
					updi_sts(u, nvm + NVM_DATA, buf[i]) != ERROR_OK ||
					nvm_command(u, nvm, NVM_CMD_WFU) != ERROR_OK || nvm_wait(u, nvm, 100) != ERROR_OK)
				return ERROR_FAIL;
		}
		return ERROR_OK;
	default:
		return ERROR_FAIL;
	}
}

static int updi_write_flash_page(struct avr8_link *link, uint32_t offset, const uint8_t *page)
{
	const struct avr8_device *d = link->config.device;
	return nvm_write_page(updi_of(link), d->updi.nvmctrl_base, d->updi.prog_base + offset, page, d->flash_page,
		true);
}

static int updi_flush(struct avr8_link *link)
{
	return ERROR_OK;
}

static int updi_erase_chip(struct avr8_link *link)
{
	struct updi *u = updi_of(link);
	uint16_t nvm = link->config.device->updi.nvmctrl_base;
	if (nvm_wait(u, nvm, 100) != ERROR_OK || nvm_command(u, nvm, NVM_CMD_CHER) != ERROR_OK)
		return ERROR_FAIL;
	return nvm_wait(u, nvm, 2000);
}

const struct avr8_link_ops avr8_updi_serial_ops = {
	.name = "serialupdi",
	.can_debug = false,
	.hw_breakpoints = 0,
	.open = updi_open,
	.close = updi_close,
	.attach = updi_attach,
	.detach = updi_detach,
	.reset = updi_reset_op,
	.poll = updi_poll,
	.read_pc = updi_read_pc,
	.read_regs = updi_read_regs,
	.read = updi_read,
	.write = updi_write,
	.write_flash_page = updi_write_flash_page,
	.flush = updi_flush,
	.erase_chip = updi_erase_chip,
};

#else /* _WIN32: the serial port code is termios only */

#include <helper/log.h>
#include <target/target.h>

#include "avr8.h"

static int updi_open(struct avr8_link *link)
{
	(void)link;
	LOG_ERROR("avr8 updi: the serial UPDI link is not implemented on Windows");
	return ERROR_FAIL;
}

static void updi_close(struct avr8_link *link)
{
	(void)link;
}

const struct avr8_link_ops avr8_updi_serial_ops = {
	.name = "serialupdi",
	.open = updi_open,
	.close = updi_close,
};

#endif
