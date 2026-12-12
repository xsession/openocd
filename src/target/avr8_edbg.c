// SPDX-License-Identifier: GPL-2.0-or-later
/*
 * AVR8 link: Microchip EDBG "AVR8 generic" protocol (JTAGICE3 framing) carried in CMSIS-DAP vendor commands.
 *
 * Probes: Atmel-ICE, Power Debugger, JTAGICE3 (firmware 3.x), EDBG/mEDBG/nEDBG kit debuggers, PICkit 4 / Snap in
 * AVR mode. Physical interfaces: debugWIRE, megaAVR JTAG, UPDI.
 *
 * Written from the protocol as Microchip's MIT-licensed Python packages use it (pyedbglib: avrcmsisdap.py,
 * jtagice3protocol.py, avr8protocol.py, housekeepingprotocol.py; pymcuprog: avr8target.py, avrdebugger.py,
 * nvmupdi.py). No code was copied.
 *
 * CMSIS-DAP transports: USB HID (hidapi) or the CMSIS-DAP-over-TCP framing of cmsis_dap_tcp.c (8-byte header:
 * "DAP\0" signature, LE16 length, type 1 request / 2 response, reserved), which contrib/avr8/virtual_edbg.py serves.
 *
 * NOT hardware-verified: tested only against contrib/avr8/virtual_edbg.py.
 */

#ifdef HAVE_CONFIG_H
#include "config.h"
#endif

#include <errno.h>
#include <string.h>
#include <stdlib.h>
#include <unistd.h>
#ifdef _WIN32
#include <winsock2.h>
#include <ws2tcpip.h>
#else
#include <netdb.h>
#include <sys/socket.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#endif

#include <hidapi.h>

#include <helper/log.h>
#include <helper/replacements.h>
#include <helper/time_support.h>
#include <target/target.h>

#include "avr8.h"

#ifndef MSG_NOSIGNAL
#define MSG_NOSIGNAL 0
#endif

/* CMSIS-DAP vendor commands */
#define EDBG_AVR_CMD		0x80
#define EDBG_AVR_RSP		0x81
#define EDBG_AVR_EVT		0x82

/* JTAGICE3 framing */
#define J3_TOKEN		0x0E
#define J3_HANDLER_HOUSEKEEPING	0x01
#define J3_HANDLER_AVR8		0x12

/* housekeeping */
#define HK_START_SESSION	0x10
#define HK_END_SESSION		0x11

/* AVR8 generic commands */
#define AVR8_SET		0x01
#define AVR8_GET		0x02
#define AVR8_ACTIVATE_PHYSICAL	0x10
#define AVR8_DEACTIVATE_PHYSICAL 0x11
#define AVR8_GET_ID		0x12
#define AVR8_ATTACH		0x13
#define AVR8_DETACH		0x14
#define AVR8_PROG_MODE_ENTER	0x15
#define AVR8_PROG_MODE_LEAVE	0x16
#define AVR8_ERASE		0x20
#define AVR8_MEMORY_READ	0x21
#define AVR8_MEMORY_WRITE	0x23
#define AVR8_RESET		0x30
#define AVR8_STOP		0x31
#define AVR8_RUN		0x32
#define AVR8_STEP		0x34
#define AVR8_PC_READ		0x35
#define AVR8_PC_WRITE		0x36
#define AVR8_HW_BREAK_SET	0x40
#define AVR8_HW_BREAK_CLEAR	0x41
#define AVR8_SW_BREAK_SET	0x43
#define AVR8_SW_BREAK_CLEAR	0x44
#define AVR8_SW_BREAK_CLEAR_ALL	0x45

/* responses */
#define RSP_OK			0x80
#define RSP_LIST		0x81
#define RSP_PC			0x83
#define RSP_DATA		0x84
#define RSP_FAILED		0xA0
#define EVT_BREAK		0x40

/* failure codes worth naming */
#define FAIL_INVALID_PHYSICAL_STATE 0x31

/* contexts and parameters */
#define CTX_CONFIG		0x00
#define CTX_PHYSICAL		0x01
#define CTX_DEVICE		0x02
#define CTX_OPTIONS		0x03
#define CTX_TEST		0x80
#define CFG_VARIANT		0x00
#define CFG_FUNCTION		0x01
#define VARIANT_TINYOCD		0x01	/* debugWIRE */
#define VARIANT_MEGAOCD		0x02	/* megaAVR JTAG */
#define VARIANT_TINYX		0x05	/* UPDI */
#define FUNC_DEBUGGING		0x02
#define PHY_INTERFACE		0x00
#define PHY_INTF_JTAG		0x04
#define PHY_INTF_DW		0x05
#define PHY_INTF_UPDI		0x08
#define PHY_MEGA_PRG_CLK	0x20
#define PHY_MEGA_DBG_CLK	0x21
#define PHY_XM_PDI_CLK		0x31
#define TEST_TGT_RUNNING	0x00

/* memory types */
#define MT_SRAM			0x20
#define MT_EEPROM		0x22
#define MT_SPM			0xA0
#define MT_FLASH_PAGE		0xB0
#define MT_FUSES		0xB2
#define MT_LOCKBITS		0xB3
#define MT_SIGNATURE		0xB4
#define MT_REGFILE		0xB8
#define MT_EEPROM_ATOMIC	0xC4
#define MT_USER_SIGNATURE	0xC5
#define MT_CALIBRATION_SIGNATURE 0xC6
#define MT_OCD			0xD1

/* UPDI OCD registers (memtype OCD) */
#define OCD_SP			0x18
#define OCD_SREG		0x1C

#define ERASE_CHIP		0x00
#define ERASE_APP_PAGE		0x04

#define EDBG_MAX_PACKET		1024
#define EDBG_MAX_FRAME		1200
#define EDBG_CHUNK		256
#define EDBG_RETRY_MS		10
#define EDBG_TIMEOUT_MS		5000
#define EDBG_ERASE_TIMEOUT_MS	30000

struct edbg {
	hid_device *hid;
	int sock;
	unsigned int packet_size;
	uint16_t seq[2];		/* housekeeping, AVR8 */
	bool session;
	bool physical;
	bool attached;
	bool prog_mode;
	bool break_seen;
	uint8_t last_failure;
	uint8_t pkt[EDBG_MAX_PACKET + 8];
};

static struct edbg *edbg_of(struct avr8_link *link)
{
	return link->priv;
}

/* ---- CMSIS-DAP packet transport ---- */

static int edbg_tcp_xfer(struct edbg *e, const uint8_t *out, unsigned int out_len, uint8_t *in, unsigned int *in_len)
{
	uint8_t hdr[8];
	h_u32_to_le(hdr, 0x00504144);
	h_u16_to_le(hdr + 4, out_len);
	hdr[6] = 1;
	hdr[7] = 0;
	memcpy(e->pkt, hdr, 8);
	memcpy(e->pkt + 8, out, out_len);
	size_t total = 8 + out_len;
	for (size_t done = 0; done < total; ) {
		ssize_t n = send(e->sock, (const char *)e->pkt + done, total - done, MSG_NOSIGNAL);
		if (n <= 0) {
			LOG_ERROR("avr8 edbg: TCP send failed: %s", strerror(errno));
			return ERROR_FAIL;
		}
		done += n;
	}
	size_t want = 8, got = 0;
	bool have_header = false;
	while (got < want) {
		ssize_t n = recv(e->sock, (char *)e->pkt + got, want - got, 0);
		if (n <= 0) {
			LOG_ERROR("avr8 edbg: TCP receive failed");
			return ERROR_FAIL;
		}
		got += n;
		if (!have_header && got >= 8) {
			have_header = true;
			if (le_to_h_u32(e->pkt) != 0x00504144 || e->pkt[6] != 2) {
				LOG_ERROR("avr8 edbg: bad CMSIS-DAP TCP response header");
				return ERROR_FAIL;
			}
			want = 8 + le_to_h_u16(e->pkt + 4);
			if (want > sizeof(e->pkt)) {
				LOG_ERROR("avr8 edbg: CMSIS-DAP TCP response too long");
				return ERROR_FAIL;
			}
		}
	}
	*in_len = want - 8;
	memcpy(in, e->pkt + 8, *in_len);
	return ERROR_OK;
}

static int edbg_hid_xfer(struct edbg *e, const uint8_t *out, unsigned int out_len, uint8_t *in, unsigned int *in_len)
{
	memset(e->pkt, 0, e->packet_size + 1);
	e->pkt[0] = 0;	/* report ID */
	memcpy(e->pkt + 1, out, out_len);
	if (hid_write(e->hid, e->pkt, e->packet_size + 1) < 0) {
		LOG_ERROR("avr8 edbg: HID write failed");
		return ERROR_FAIL;
	}
	int n = hid_read_timeout(e->hid, in, e->packet_size, EDBG_TIMEOUT_MS);
	if (n <= 0) {
		LOG_ERROR("avr8 edbg: HID read failed or timed out");
		return ERROR_FAIL;
	}
	*in_len = n;
	return ERROR_OK;
}

static int edbg_dap(struct edbg *e, const uint8_t *out, unsigned int out_len, uint8_t *in, unsigned int *in_len)
{
	if (e->hid)
		return edbg_hid_xfer(e, out, out_len, in, in_len);
	return edbg_tcp_xfer(e, out, out_len, in, in_len);
}

/* ---- AVR vendor-command fragmentation ---- */

static int edbg_avr_send(struct edbg *e, const uint8_t *frame, unsigned int len)
{
	unsigned int chunk = e->packet_size - 4;
	unsigned int total = len / chunk + 1;	/* as the probes expect, see pyedbglib */
	uint8_t out[EDBG_MAX_PACKET], in[EDBG_MAX_PACKET];
	if (total > 15) {
		LOG_ERROR("avr8 edbg: command too long (%u bytes)", len);
		return ERROR_FAIL;
	}
	for (unsigned int i = 0; i < total; i++) {
		unsigned int n = MIN(chunk, len - i * chunk);
		memset(out, 0, e->packet_size);
		out[0] = EDBG_AVR_CMD;
		out[1] = ((i + 1) << 4) | total;
		out[2] = n >> 8;
		out[3] = n & 0xFF;
		memcpy(out + 4, frame + i * chunk, n);
		unsigned int in_len = 0;
		if (edbg_dap(e, out, e->packet_size, in, &in_len) != ERROR_OK)
			return ERROR_FAIL;
		if (in_len < 2 || in[0] != EDBG_AVR_CMD || in[1] != (i + 1 == total ? 0x01 : 0x00)) {
			LOG_ERROR("avr8 edbg: AVR command not accepted (is another session active?)");
			return ERROR_FAIL;
		}
	}
	return ERROR_OK;
}

static int edbg_avr_receive(struct edbg *e, uint8_t *frame, unsigned int size, unsigned int *len, unsigned int timeout_ms)
{
	uint8_t out[1] = {EDBG_AVR_RSP}, in[EDBG_MAX_PACKET];
	unsigned int expected = 0, received = 0;
	int64_t deadline = timeval_ms() + timeout_ms;
	*len = 0;
	for (;;) {
		unsigned int in_len = 0;
		if (edbg_dap(e, out, 1, in, &in_len) != ERROR_OK)
			return ERROR_FAIL;
		if (in_len < 4 || in[0] != EDBG_AVR_RSP) {
			LOG_ERROR("avr8 edbg: bad AVR response packet");
			return ERROR_FAIL;
		}
		if (in[1] == 0) {
			if (timeval_ms() > deadline) {
				LOG_ERROR("avr8 edbg: AVR response timeout");
				return ERROR_TIMEOUT_REACHED;
			}
			usleep(EDBG_RETRY_MS * 1000);
			continue;
		}
		unsigned int n = (in[2] << 8) | in[3];
		if (n > in_len - 4 || *len + n > size) {
			LOG_ERROR("avr8 edbg: AVR response fragment too long");
			return ERROR_FAIL;
		}
		memcpy(frame + *len, in + 4, n);
		*len += n;
		expected = in[1] & 0x0F;
		received++;
		if (received >= expected)
			return ERROR_OK;
	}
}

/* Send one JTAGICE3 command to a handler; rsp gets the payload after the 4-byte response header. */
static int edbg_command(struct edbg *e, uint8_t handler, const uint8_t *cmd, unsigned int cmd_len,
	uint8_t *rsp, unsigned int rsp_size, unsigned int *rsp_len, unsigned int timeout_ms)
{
	uint8_t frame[EDBG_MAX_FRAME];
	unsigned int idx = handler == J3_HANDLER_AVR8;
	uint16_t seq = e->seq[idx];
	if (cmd_len + 5 > sizeof(frame))
		return ERROR_FAIL;
	frame[0] = J3_TOKEN;
	frame[1] = 0;
	frame[2] = seq & 0xFF;
	frame[3] = seq >> 8;
	frame[4] = handler;
	memcpy(frame + 5, cmd, cmd_len);
	e->seq[idx] = seq >= 0xFFFE ? 1 : seq + 1;
	int result = edbg_avr_send(e, frame, cmd_len + 5);
	if (result != ERROR_OK)
		return result;
	unsigned int len = 0;
	result = edbg_avr_receive(e, frame, sizeof(frame), &len, timeout_ms);
	if (result != ERROR_OK)
		return result;
	if (len < 6 || frame[0] != J3_TOKEN || (frame[1] | (frame[2] << 8)) != seq) {
		LOG_ERROR("avr8 edbg: response does not match command (token/sequence)");
		return ERROR_FAIL;
	}
	len -= 4;
	if (len > rsp_size)
		len = rsp_size;
	memcpy(rsp, frame + 4, len);
	*rsp_len = len;
	return ERROR_OK;
}

static const char *edbg_failure_name(uint8_t code)
{
	switch (code) {
	case 0x10: return "debugWIRE physical error (DWEN fuse not set, or reset line loaded?)";
	case 0x11: return "JTAG physical error";
	case 0x20: return "no device found";
	case 0x22: return "no target power";
	case 0x23: return "not attached";
	case 0x31: return "invalid physical state";
	case 0x32: return "illegal state";
	case 0x44: return "OCD locked (lock bits set?)";
	case 0x51: return "toggle target power to enter debugWIRE";
	case 0x81: return "too many breakpoints";
	case 0x90: return "not supported";
	case 0x91: return "not implemented";
	default: return "error";
	}
}

/* AVR8 command expecting OK, DATA (data copied, status byte stripped) or PC. */
static int avr8_cmd(struct edbg *e, const uint8_t *cmd, unsigned int cmd_len, uint8_t *data, unsigned int data_len,
	unsigned int timeout_ms)
{
	uint8_t rsp[EDBG_MAX_FRAME];
	unsigned int len = 0;
	int result = edbg_command(e, J3_HANDLER_AVR8, cmd, cmd_len, rsp, sizeof(rsp), &len,
		timeout_ms ? timeout_ms : EDBG_TIMEOUT_MS);
	if (result != ERROR_OK)
		return result;
	e->last_failure = 0;
	switch (rsp[0]) {
	case RSP_OK:
		return ERROR_OK;
	case RSP_PC:
	case RSP_LIST:
		if (data)
			memcpy(data, rsp + 2, MIN(data_len, len > 2 ? len - 2 : 0));
		return ERROR_OK;
	case RSP_DATA:
		if (cmd[0] == AVR8_ACTIVATE_PHYSICAL) {
			/* the ID is optional ("some interfaces are just not clever enough", pyedbglib) */
			if (data && len > 2)
				memcpy(data, rsp + 2, MIN(data_len, len - 2));
			return ERROR_OK;
		}
		if (len < 3 + data_len || rsp[2 + data_len] != 0) {
			LOG_ERROR("avr8 edbg: short or failed data response for command 0x%02x", cmd[0]);
			return ERROR_FAIL;
		}
		if (data)
			memcpy(data, rsp + 2, data_len);
		return ERROR_OK;
	case RSP_FAILED:
		e->last_failure = len > 2 ? rsp[2] : 0xFF;
		LOG_DEBUG("avr8 edbg: command 0x%02x failed: 0x%02x %s", cmd[0], e->last_failure,
			edbg_failure_name(e->last_failure));
		return ERROR_FAIL;
	default:
		LOG_ERROR("avr8 edbg: unexpected response 0x%02x to command 0x%02x", rsp[0], cmd[0]);
		return ERROR_FAIL;
	}
}

static int avr8_cmd_logged(struct edbg *e, const uint8_t *cmd, unsigned int cmd_len, uint8_t *data,
	unsigned int data_len, unsigned int timeout_ms, const char *what)
{
	int result = avr8_cmd(e, cmd, cmd_len, data, data_len, timeout_ms);
	if (result != ERROR_OK && e->last_failure)
		LOG_ERROR("avr8 edbg: %s failed: 0x%02x (%s)", what, e->last_failure, edbg_failure_name(e->last_failure));
	else if (result != ERROR_OK)
		LOG_ERROR("avr8 edbg: %s failed", what);
	return result;
}

static int avr8_set(struct edbg *e, uint8_t ctx, uint8_t offset, const uint8_t *value, unsigned int len)
{
	uint8_t cmd[64] = {AVR8_SET, 0, ctx, offset, len};
	if (len > sizeof(cmd) - 5)
		return ERROR_FAIL;
	memcpy(cmd + 5, value, len);
	return avr8_cmd_logged(e, cmd, 5 + len, NULL, 0, 0, "SET parameter");
}

static int avr8_set_u8(struct edbg *e, uint8_t ctx, uint8_t offset, uint8_t value)
{
	return avr8_set(e, ctx, offset, &value, 1);
}

static int avr8_set_u16(struct edbg *e, uint8_t ctx, uint8_t offset, uint16_t value)
{
	uint8_t v[2];
	h_u16_to_le(v, value);
	return avr8_set(e, ctx, offset, v, 2);
}

static int avr8_mem_read(struct edbg *e, uint8_t memtype, uint32_t address, uint8_t *buf, uint32_t len)
{
	while (len) {
		uint32_t n = MIN(len, EDBG_CHUNK);
		uint8_t cmd[11] = {AVR8_MEMORY_READ, 0, memtype};
		h_u32_to_le(cmd + 3, address);
		h_u32_to_le(cmd + 7, n);
		int result = avr8_cmd_logged(e, cmd, sizeof(cmd), buf, n, 0, "memory read");
		if (result != ERROR_OK)
			return result;
		address += n;
		buf += n;
		len -= n;
	}
	return ERROR_OK;
}

static int avr8_mem_write(struct edbg *e, uint8_t memtype, uint32_t address, const uint8_t *buf, uint32_t len,
	uint32_t chunk)
{
	uint8_t cmd[12 + EDBG_MAX_PACKET];
	if (!chunk || chunk > EDBG_CHUNK * 2)
		chunk = EDBG_CHUNK;
	while (len) {
		uint32_t n = MIN(len, chunk);
		cmd[0] = AVR8_MEMORY_WRITE;
		cmd[1] = 0;
		cmd[2] = memtype;
		h_u32_to_le(cmd + 3, address);
		h_u32_to_le(cmd + 7, n);
		cmd[11] = 0;	/* write first, then reply */
		memcpy(cmd + 12, buf, n);
		int result = avr8_cmd_logged(e, cmd, 12 + n, NULL, 0, 0, "memory write");
		if (result != ERROR_OK)
			return result;
		address += n;
		buf += n;
		len -= n;
	}
	return ERROR_OK;
}

/* Poll the event queue; true in *brk when a break event arrived. */
static int edbg_poll_events(struct edbg *e, bool *brk)
{
	uint8_t out[1] = {EDBG_AVR_EVT}, in[EDBG_MAX_PACKET];
	*brk = false;
	for (int i = 0; i < 8; i++) {
		unsigned int in_len = 0;
		if (edbg_dap(e, out, 1, in, &in_len) != ERROR_OK)
			return ERROR_FAIL;
		if (in_len < 3 || in[0] != EDBG_AVR_EVT)
			return ERROR_FAIL;
		unsigned int size = (in[1] << 8) | in[2];
		if (size == 0)
			return ERROR_OK;
		if (size < 6 || size > in_len - 3)
			return ERROR_OK;
		const uint8_t *ev = in + 3;	/* token, version, seq (2), handler, event id, ... */
		if (ev[0] == J3_TOKEN && ev[4] == J3_HANDLER_AVR8 && size > 5 && ev[5] == EVT_BREAK)
			*brk = true;
	}
	return ERROR_OK;
}

static int edbg_wait_break(struct edbg *e, unsigned int timeout_ms)
{
	int64_t deadline = timeval_ms() + timeout_ms;
	do {
		bool brk = false;
		int result = edbg_poll_events(e, &brk);
		if (result != ERROR_OK)
			return result;
		if (brk)
			return ERROR_OK;
		usleep(EDBG_RETRY_MS * 1000);
	} while (timeval_ms() < deadline);
	return ERROR_TIMEOUT_REACHED;
}

static int edbg_running(struct edbg *e, bool *running)
{
	uint8_t cmd[5] = {AVR8_GET, 0, CTX_TEST, TEST_TGT_RUNNING, 1};
	uint8_t value = 0;
	int result = avr8_cmd(e, cmd, sizeof(cmd), &value, 1, 0);
	if (result == ERROR_OK)
		*running = value != 0;
	return result;
}

/* ---- device descriptors (layout as pymcuprog's avr8target.py writes them) ---- */

static void put_le16(uint8_t *p, uint32_t v)
{
	p[0] = v & 0xFF;
	p[1] = (v >> 8) & 0xFF;
}

static int edbg_device_descriptor(struct avr8_link *link)
{
	struct edbg *e = edbg_of(link);
	const struct avr8_device *d = link->config.device;
	uint8_t blob[0x30];
	unsigned int len;
	memset(blob, 0, sizeof(blob));
	if (link->config.phy == AVR8_PHY_UPDI) {
		put_le16(blob + 0x00, d->updi.prog_base);
		blob[0x02] = d->flash_page & 0xFF;
		blob[0x03] = d->eeprom_page;
		put_le16(blob + 0x04, d->updi.nvmctrl_base);
		put_le16(blob + 0x06, d->updi.ocd_base);
		h_u32_to_le(blob + 0x12, d->flash_size);
		put_le16(blob + 0x16, d->eeprom_size);
		put_le16(blob + 0x18, d->updi.userrow_size);
		blob[0x1A] = d->updi.fuses_size;
		put_le16(blob + 0x20, d->updi.eeprom_base);
		put_le16(blob + 0x22, d->updi.userrow_base);
		put_le16(blob + 0x24, d->updi.sigrow_base);
		put_le16(blob + 0x26, d->updi.fuses_base);
		put_le16(blob + 0x28, d->updi.lock_base);
		put_le16(blob + 0x2A, (d->signature[1] << 8) | d->signature[2]);
		blob[0x2C] = (d->updi.prog_base >> 16) & 0xFF;
		blob[0x2D] = (d->flash_page >> 8) & 0xFF;
		blob[0x2E] = d->updi.address_24bit;
		blob[0x2F] = d->updi.hv_implementation;
		len = 0x30;
	} else {
		/* boot start: pymcuprog's choice (last page), which it notes is not exact */
		uint32_t boot = d->flash_size - d->flash_page;
		put_le16(blob + 0x00, d->flash_page);
		h_u32_to_le(blob + 0x02, d->flash_size);
		h_u32_to_le(blob + 0x06, 0);
		h_u32_to_le(blob + 0x0A, boot);
		put_le16(blob + 0x0E, d->sram_start);
		put_le16(blob + 0x10, d->eeprom_size);
		blob[0x12] = d->eeprom_page;
		blob[0x13] = d->ocd.revision ? d->ocd.revision : 3;
		blob[0x14] = 1;		/* page buffers per flash block */
		blob[0x15] = 0;		/* full-page bitstream */
		blob[0x16] = 0;		/* debugWIRE hardware breakpoints (none extra) */
		blob[0x17] = 0;
		blob[0x18] = d->ocd.ocdr;
		blob[0x19] = d->ocd.eearh;
		blob[0x1A] = d->ocd.eearl;
		blob[0x1B] = d->ocd.eecr;
		blob[0x1C] = d->ocd.eedr;
		blob[0x1D] = d->ocd.spmcsr;
		blob[0x1E] = d->ocd.osccal;
		len = 0x1F;
	}
	uint8_t cmd[5 + sizeof(blob)] = {AVR8_SET, 0, CTX_DEVICE, 0, len};
	memcpy(cmd + 5, blob, len);
	return avr8_cmd_logged(e, cmd, 5 + len, NULL, 0, 0, "device descriptor");
}

/* ---- link operations ---- */

static int edbg_open_common(struct avr8_link *link)
{
	struct edbg *e = edbg_of(link);
	const struct avr8_link_config *c = &link->config;
	uint8_t rsp[64];
	unsigned int len = 0;

	/* housekeeping: sign on */
	uint8_t start[2] = {HK_START_SESSION, 0};
	int result = edbg_command(e, J3_HANDLER_HOUSEKEEPING, start, sizeof(start), rsp, sizeof(rsp), &len,
		EDBG_TIMEOUT_MS);
	if (result != ERROR_OK || rsp[0] != RSP_OK) {
		LOG_ERROR("avr8 edbg: housekeeping start session failed");
		return ERROR_FAIL;
	}
	e->session = true;

	uint8_t variant, intf;
	switch (c->phy) {
	case AVR8_PHY_DEBUGWIRE:
		variant = VARIANT_TINYOCD;
		intf = PHY_INTF_DW;
		break;
	case AVR8_PHY_JTAG:
		variant = VARIANT_MEGAOCD;
		intf = PHY_INTF_JTAG;
		break;
	case AVR8_PHY_UPDI:
		variant = VARIANT_TINYX;
		intf = PHY_INTF_UPDI;
		break;
	default:
		LOG_ERROR("avr8 edbg: no debug interface selected");
		return ERROR_FAIL;
	}
	if (avr8_set_u8(e, CTX_CONFIG, CFG_VARIANT, variant) != ERROR_OK ||
			avr8_set_u8(e, CTX_CONFIG, CFG_FUNCTION, FUNC_DEBUGGING) != ERROR_OK ||
			avr8_set_u8(e, CTX_PHYSICAL, PHY_INTERFACE, intf) != ERROR_OK)
		return ERROR_FAIL;
	if (c->phy == AVR8_PHY_UPDI) {
		if (avr8_set_u16(e, CTX_PHYSICAL, PHY_XM_PDI_CLK, c->clock_khz ? c->clock_khz : 750) != ERROR_OK)
			return ERROR_FAIL;
	} else if (c->phy == AVR8_PHY_JTAG) {
		unsigned int khz = c->clock_khz ? c->clock_khz : 200;
		if (avr8_set_u16(e, CTX_PHYSICAL, PHY_MEGA_PRG_CLK, khz) != ERROR_OK ||
				avr8_set_u16(e, CTX_PHYSICAL, PHY_MEGA_DBG_CLK, khz) != ERROR_OK)
			return ERROR_FAIL;
	}
	if (edbg_device_descriptor(link) != ERROR_OK)
		return ERROR_FAIL;

	uint8_t activate[3] = {AVR8_ACTIVATE_PHYSICAL, 0, 0};
	uint8_t id[4] = {0};
	result = avr8_cmd(e, activate, sizeof(activate), id, sizeof(id), 0);
	if (result != ERROR_OK && e->last_failure == FAIL_INVALID_PHYSICAL_STATE) {
		uint8_t deactivate[2] = {AVR8_DEACTIVATE_PHYSICAL, 0};
		avr8_cmd(e, deactivate, sizeof(deactivate), NULL, 0, 0);
		result = avr8_cmd(e, activate, sizeof(activate), id, sizeof(id), 0);
	}
	if (result != ERROR_OK) {
		LOG_ERROR("avr8 edbg: activating the physical interface failed: 0x%02x (%s)", e->last_failure,
			edbg_failure_name(e->last_failure));
		return ERROR_FAIL;
	}
	e->physical = true;
	LOG_INFO("avr8 edbg: %s interface active, ID %02x %02x %02x %02x", link->ops->name, id[0], id[1], id[2],
		id[3]);
	return ERROR_OK;
}

static void edbg_close(struct avr8_link *link)
{
	struct edbg *e = edbg_of(link);
	if (!e)
		return;
	if (e->hid || e->sock >= 0) {
		if (e->physical) {
			uint8_t deactivate[2] = {AVR8_DEACTIVATE_PHYSICAL, 0};
			avr8_cmd(e, deactivate, sizeof(deactivate), NULL, 0, 0);
		}
		if (e->session) {
			uint8_t rsp[16], end[3] = {HK_END_SESSION, 0, 0};
			unsigned int len;
			edbg_command(e, J3_HANDLER_HOUSEKEEPING, end, sizeof(end), rsp, sizeof(rsp), &len, EDBG_TIMEOUT_MS);
		}
	}
	if (e->hid)
		hid_close(e->hid);
	if (e->sock >= 0)
		close_socket(e->sock);
	free(e);
	link->priv = NULL;
}

static struct edbg *edbg_alloc(void)
{
	struct edbg *e = calloc(1, sizeof(*e));
	if (e)
		e->sock = -1;
	return e;
}

static unsigned int edbg_report_size(uint16_t vid, uint16_t pid)
{
	/* Microchip high-speed probes use 512-byte HID reports (the same table cmsis_dap_usb_hid.c keeps) */
	static const uint16_t pids_512[] = {0x2140, 0x2141, 0x2144, 0x2111, 0x2157, 0x2169, 0x216a, 0x2170};
	if (vid == 0x03eb)
		for (unsigned int i = 0; i < ARRAY_SIZE(pids_512); i++)
			if (pids_512[i] == pid)
				return 512;
	return 64;
}

static int edbg_hid_open(struct avr8_link *link)
{
	struct edbg *e = edbg_alloc();
	if (!e)
		return ERROR_FAIL;
	link->priv = e;
	if (hid_init() != 0)
		return ERROR_FAIL;
	wchar_t wserial[128];
	const wchar_t *serial = NULL;
	if (link->config.serial && *link->config.serial) {
		mbstowcs(wserial, link->config.serial, ARRAY_SIZE(wserial) - 1);
		wserial[ARRAY_SIZE(wserial) - 1] = 0;
		serial = wserial;
	}
	e->hid = hid_open(link->config.vid, link->config.pid, serial);
	if (!e->hid) {
		LOG_ERROR("avr8 edbg: no CMSIS-DAP HID probe %04x:%04x found", link->config.vid, link->config.pid);
		return ERROR_FAIL;
	}
	e->packet_size = edbg_report_size(link->config.vid, link->config.pid);
	return edbg_open_common(link);
}

static int edbg_tcp_open(struct avr8_link *link)
{
	struct edbg *e = edbg_alloc();
	if (!e)
		return ERROR_FAIL;
	link->priv = e;
	e->packet_size = 64;
	char port[16];
	snprintf(port, sizeof(port), "%u", link->config.port ? link->config.port : 4441);
	struct addrinfo hints = {.ai_family = AF_UNSPEC, .ai_socktype = SOCK_STREAM}, *res = NULL;
	const char *host = link->config.host && *link->config.host ? link->config.host : "localhost";
	if (getaddrinfo(host, port, &hints, &res) != 0 || !res) {
		LOG_ERROR("avr8 edbg: cannot resolve %s", host);
		return ERROR_FAIL;
	}
	for (struct addrinfo *a = res; a; a = a->ai_next) {
		e->sock = socket(a->ai_family, a->ai_socktype, a->ai_protocol);
		if (e->sock < 0)
			continue;
		if (connect(e->sock, a->ai_addr, a->ai_addrlen) == 0)
			break;
		close_socket(e->sock);
		e->sock = -1;
	}
	freeaddrinfo(res);
	if (e->sock < 0) {
		LOG_ERROR("avr8 edbg: cannot connect to CMSIS-DAP TCP server %s:%s", host, port);
		return ERROR_FAIL;
	}
	socket_recv_timeout(e->sock, EDBG_ERASE_TIMEOUT_MS);
	int one = 1;
	setsockopt(e->sock, IPPROTO_TCP, TCP_NODELAY, (const char *)&one, sizeof(one));
	return edbg_open_common(link);
}

static int edbg_stop(struct edbg *e)
{
	uint8_t cmd[3] = {AVR8_STOP, 0, 1};
	int result = avr8_cmd_logged(e, cmd, sizeof(cmd), NULL, 0, 0, "stop");
	if (result != ERROR_OK)
		return result;
	/* the break event follows; consume it (a core already stopped may not send one) */
	edbg_wait_break(e, 300);
	return ERROR_OK;
}

static int edbg_attach(struct avr8_link *link)
{
	struct edbg *e = edbg_of(link);
	int result;
	if (link->config.phy == AVR8_PHY_UPDI) {
		/* UPDI: leaving programming mode attaches and breaks (pymcuprog avrdebugger.py) */
		uint8_t enter[2] = {AVR8_PROG_MODE_ENTER, 0}, leave[2] = {AVR8_PROG_MODE_LEAVE, 0};
		result = avr8_cmd_logged(e, enter, sizeof(enter), NULL, 0, 0, "enter programming mode");
		if (result == ERROR_OK)
			result = avr8_cmd_logged(e, leave, sizeof(leave), NULL, 0, 0, "leave programming mode");
	} else {
		uint8_t attach[3] = {AVR8_ATTACH, 0, 1};
		result = avr8_cmd_logged(e, attach, sizeof(attach), NULL, 0, 0, "attach");
	}
	if (result != ERROR_OK)
		return result;
	e->attached = true;
	if (edbg_wait_break(e, 2000) != ERROR_OK) {
		bool running = false;
		if (edbg_running(e, &running) != ERROR_OK || running)
			return edbg_stop(e);
	}
	return ERROR_OK;
}

static int edbg_detach(struct avr8_link *link)
{
	struct edbg *e = edbg_of(link);
	if (!e->attached)
		return ERROR_OK;
	uint8_t clear[2] = {AVR8_SW_BREAK_CLEAR_ALL, 0};
	avr8_cmd(e, clear, sizeof(clear), NULL, 0, 0);
	uint8_t hwclear[3] = {AVR8_HW_BREAK_CLEAR, 0, 1};
	avr8_cmd(e, hwclear, sizeof(hwclear), NULL, 0, 0);
	uint8_t run[2] = {AVR8_RUN, 0};
	avr8_cmd(e, run, sizeof(run), NULL, 0, 0);
	uint8_t detach[2] = {AVR8_DETACH, 0};
	int result = avr8_cmd_logged(e, detach, sizeof(detach), NULL, 0, 0, "detach");
	e->attached = false;
	return result;
}

static int edbg_halt(struct avr8_link *link)
{
	return edbg_stop(edbg_of(link));
}

static int edbg_run(struct avr8_link *link)
{
	uint8_t cmd[2] = {AVR8_RUN, 0};
	return avr8_cmd_logged(edbg_of(link), cmd, sizeof(cmd), NULL, 0, 0, "run");
}

static int edbg_step(struct avr8_link *link)
{
	struct edbg *e = edbg_of(link);
	uint8_t cmd[4] = {AVR8_STEP, 0, 1, 1};
	int result = avr8_cmd_logged(e, cmd, sizeof(cmd), NULL, 0, 0, "step");
	if (result != ERROR_OK)
		return result;
	result = edbg_wait_break(e, 2000);
	if (result != ERROR_OK)
		LOG_WARNING("avr8 edbg: no break event after the step");
	return ERROR_OK;
}

static int edbg_reset(struct avr8_link *link)
{
	struct edbg *e = edbg_of(link);
	uint8_t cmd[3] = {AVR8_RESET, 0, 1};
	int result = avr8_cmd_logged(e, cmd, sizeof(cmd), NULL, 0, 0, "reset");
	if (result != ERROR_OK)
		return result;
	if (edbg_wait_break(e, 2000) != ERROR_OK) {
		bool running = false;
		if (edbg_running(e, &running) == ERROR_OK && running)
			return edbg_stop(e);
	}
	return ERROR_OK;
}

static int edbg_poll(struct avr8_link *link, bool *halted)
{
	bool brk = false;
	int result = edbg_poll_events(edbg_of(link), &brk);
	if (result == ERROR_OK)
		*halted = brk;
	return result;
}

static int edbg_read_pc(struct avr8_link *link, uint32_t *pc)
{
	uint8_t cmd[2] = {AVR8_PC_READ, 0}, data[4] = {0};
	int result = avr8_cmd_logged(edbg_of(link), cmd, sizeof(cmd), data, 4, 0, "PC read");
	if (result == ERROR_OK)
		*pc = le_to_h_u32(data) * 2;	/* words to bytes */
	return result;
}

static int edbg_write_pc(struct avr8_link *link, uint32_t pc)
{
	uint8_t cmd[6] = {AVR8_PC_WRITE, 0};
	h_u32_to_le(cmd + 2, pc / 2);
	return avr8_cmd_logged(edbg_of(link), cmd, sizeof(cmd), NULL, 0, 0, "PC write");
}

/* SREG and SP: UPDI through the OCD memory type, classic parts in the I/O space (0x5D-0x5F) */
static int edbg_read_regs(struct avr8_link *link, uint8_t regs[32], uint8_t *sreg, uint16_t *sp)
{
	struct edbg *e = edbg_of(link);
	int result = avr8_mem_read(e, MT_REGFILE, 0, regs, 32);
	if (result != ERROR_OK)
		return result;
	uint8_t v[3];
	if (link->config.phy == AVR8_PHY_UPDI) {
		result = avr8_mem_read(e, MT_OCD, OCD_SP, v, 2);
		if (result == ERROR_OK)
			result = avr8_mem_read(e, MT_OCD, OCD_SREG, v + 2, 1);
	} else {
		result = avr8_mem_read(e, MT_SRAM, 0x5D, v, 3);
	}
	if (result == ERROR_OK) {
		*sp = v[0] | (v[1] << 8);
		*sreg = v[2];
	}
	return result;
}

static int edbg_write_regs(struct avr8_link *link, const uint8_t regs[32], uint8_t sreg, uint16_t sp)
{
	struct edbg *e = edbg_of(link);
	int result = avr8_mem_write(e, MT_REGFILE, 0, regs, 32, 0);
	if (result != ERROR_OK)
		return result;
	uint8_t v[3] = {sp & 0xFF, sp >> 8, sreg};
	if (link->config.phy == AVR8_PHY_UPDI) {
		result = avr8_mem_write(e, MT_OCD, OCD_SP, v, 2, 0);
		if (result == ERROR_OK)
			result = avr8_mem_write(e, MT_OCD, OCD_SREG, v + 2, 1, 0);
		return result;
	}
	return avr8_mem_write(e, MT_SRAM, 0x5D, v, 3, 0);
}

static int edbg_read(struct avr8_link *link, enum avr8_region region, uint32_t offset, uint8_t *buf, uint32_t len)
{
	struct edbg *e = edbg_of(link);
	const struct avr8_device *d = link->config.device;
	bool updi = link->config.phy == AVR8_PHY_UPDI;
	switch (region) {
	case AVR8_REGION_FLASH:
		if (e->prog_mode && !updi)
			return avr8_mem_read(e, MT_FLASH_PAGE, offset, buf, len);
		if (updi && !d->updi.address_24bit && d->updi.prog_base + d->flash_size <= 0x10000)
			return avr8_mem_read(e, MT_SRAM, d->updi.prog_base + offset, buf, len);
		return avr8_mem_read(e, MT_SPM, offset, buf, len);
	case AVR8_REGION_DATA:
		return avr8_mem_read(e, MT_SRAM, offset, buf, len);
	case AVR8_REGION_EEPROM:
		if (updi)
			return avr8_mem_read(e, MT_SRAM, d->updi.eeprom_base + offset, buf, len);
		return avr8_mem_read(e, MT_EEPROM, offset, buf, len);
	case AVR8_REGION_FUSES:
		return updi ? avr8_mem_read(e, MT_SRAM, d->updi.fuses_base + offset, buf, len)
			: avr8_mem_read(e, MT_FUSES, offset, buf, len);
	case AVR8_REGION_LOCK:
		return updi ? avr8_mem_read(e, MT_SRAM, d->updi.lock_base + offset, buf, len)
			: avr8_mem_read(e, MT_LOCKBITS, offset, buf, len);
	case AVR8_REGION_SIGNATURE:
		return updi ? avr8_mem_read(e, MT_SRAM, d->updi.sigrow_base + offset, buf, len)
			: avr8_mem_read(e, MT_SIGNATURE, offset, buf, len);
	case AVR8_REGION_USERSIG:
		return updi ? avr8_mem_read(e, MT_SRAM, d->updi.userrow_base + offset, buf, len)
			: avr8_mem_read(e, MT_USER_SIGNATURE, offset, buf, len);
	default:
		return ERROR_FAIL;
	}
}

static int edbg_prog_mode(struct avr8_link *link, bool enter)
{
	struct edbg *e = edbg_of(link);
	if (e->prog_mode == enter)
		return ERROR_OK;
	uint8_t cmd[2] = {enter ? AVR8_PROG_MODE_ENTER : AVR8_PROG_MODE_LEAVE, 0};
	int result = avr8_cmd_logged(e, cmd, sizeof(cmd), NULL, 0, 0,
		enter ? "enter programming mode" : "leave programming mode");
	if (result != ERROR_OK)
		return result;
	e->prog_mode = enter;
	if (!enter) {
		/* the core restarts from reset; UPDI re-attaches and breaks there */
		if (edbg_wait_break(e, 2000) != ERROR_OK) {
			bool running = false;
			if (edbg_running(e, &running) == ERROR_OK && running)
				return edbg_stop(e);
		}
	}
	return ERROR_OK;
}

static int edbg_write(struct avr8_link *link, enum avr8_region region, uint32_t offset, const uint8_t *buf,
	uint32_t len)
{
	struct edbg *e = edbg_of(link);
	const struct avr8_device *d = link->config.device;
	bool updi = link->config.phy == AVR8_PHY_UPDI;
	int result;
	switch (region) {
	case AVR8_REGION_DATA:
		return avr8_mem_write(e, MT_SRAM, offset, buf, len, 0);
	case AVR8_REGION_EEPROM:
		/* never more than one EEPROM page per command, and never across a page boundary */
		result = ERROR_OK;
		while (result == ERROR_OK && len) {
			uint32_t page = d->eeprom_page ? d->eeprom_page : 1;
			uint32_t n = MIN(len, page - offset % page);
			result = avr8_mem_write(e, updi ? MT_EEPROM_ATOMIC : MT_EEPROM,
				(updi ? d->updi.eeprom_base : 0) + offset, buf, n, n);
			offset += n;
			buf += n;
			len -= n;
		}
		return result;
	case AVR8_REGION_FUSES:
	case AVR8_REGION_LOCK:
		if (link->config.phy == AVR8_PHY_DEBUGWIRE) {
			LOG_ERROR("avr8: fuses and lock bits cannot be written over debugWIRE (use ISP)");
			return ERROR_FAIL;
		}
		result = edbg_prog_mode(link, true);
		for (uint32_t i = 0; result == ERROR_OK && i < len; i++) {
			uint32_t base = updi ? (region == AVR8_REGION_FUSES ? d->updi.fuses_base : d->updi.lock_base) : 0;
			result = avr8_mem_write(e, region == AVR8_REGION_FUSES ? MT_FUSES : MT_LOCKBITS, base + offset + i,
				buf + i, 1, 1);
		}
		return result;
	case AVR8_REGION_USERSIG:
		if (!updi)
			return ERROR_FAIL;
		result = edbg_prog_mode(link, true);
		if (result == ERROR_OK)
			result = avr8_mem_write(e, MT_USER_SIGNATURE, d->updi.userrow_base + offset, buf, len, len);
		return result;
	default:
		LOG_ERROR("avr8: this memory region is not writable");
		return ERROR_FAIL;
	}
}

static int edbg_write_flash_page(struct avr8_link *link, uint32_t offset, const uint8_t *page)
{
	struct edbg *e = edbg_of(link);
	const struct avr8_device *d = link->config.device;
	int result;
	if (link->config.phy == AVR8_PHY_DEBUGWIRE) {
		/* debugWIRE has no programming mode: the probe erases and writes the page in debug mode */
		return avr8_mem_write(e, MT_FLASH_PAGE, offset, page, d->flash_page, d->flash_page);
	}
	result = edbg_prog_mode(link, true);
	if (result != ERROR_OK)
		return result;
	uint8_t erase[7] = {AVR8_ERASE, 0, ERASE_APP_PAGE};
	h_u32_to_le(erase + 3, offset);
	result = avr8_cmd_logged(e, erase, sizeof(erase), NULL, 0, EDBG_ERASE_TIMEOUT_MS, "page erase");
	if (result != ERROR_OK)
		return result;
	return avr8_mem_write(e, MT_FLASH_PAGE, offset, page, d->flash_page, d->flash_page);
}

static int edbg_flush(struct avr8_link *link)
{
	return edbg_prog_mode(link, false);
}

static int edbg_erase_chip(struct avr8_link *link)
{
	struct edbg *e = edbg_of(link);
	if (link->config.phy == AVR8_PHY_DEBUGWIRE) {
		LOG_ERROR("avr8: chip erase is not available over debugWIRE (use ISP)");
		return ERROR_FAIL;
	}
	int result = edbg_prog_mode(link, true);
	if (result != ERROR_OK)
		return result;
	uint8_t erase[7] = {AVR8_ERASE, 0, ERASE_CHIP};
	result = avr8_cmd_logged(e, erase, sizeof(erase), NULL, 0, EDBG_ERASE_TIMEOUT_MS, "chip erase");
	int leave = edbg_prog_mode(link, false);
	return result != ERROR_OK ? result : leave;
}

static int edbg_set_sw_breakpoint(struct avr8_link *link, uint32_t address, bool set)
{
	uint8_t cmd[6] = {set ? AVR8_SW_BREAK_SET : AVR8_SW_BREAK_CLEAR, 0};
	h_u32_to_le(cmd + 2, address);	/* byte address, as pymcuprog passes it */
	return avr8_cmd_logged(edbg_of(link), cmd, sizeof(cmd), NULL, 0, 0,
		set ? "software breakpoint set" : "software breakpoint clear");
}

static int edbg_set_hw_breakpoint(struct avr8_link *link, unsigned int slot, uint32_t address, bool set)
{
	if (set) {
		uint8_t cmd[9] = {AVR8_HW_BREAK_SET, 0, 1, slot + 1};
		h_u32_to_le(cmd + 4, address);	/* byte address, as pymcuprog passes it */
		cmd[8] = 3;
		return avr8_cmd_logged(edbg_of(link), cmd, sizeof(cmd), NULL, 0, 0, "hardware breakpoint set");
	}
	uint8_t cmd[3] = {AVR8_HW_BREAK_CLEAR, 0, slot + 1};
	return avr8_cmd_logged(edbg_of(link), cmd, sizeof(cmd), NULL, 0, 0, "hardware breakpoint clear");
}

#define EDBG_OPS(open_fn, label) \
	.name = label, \
	.can_debug = true, \
	.hw_breakpoints = 1, \
	.open = open_fn, \
	.close = edbg_close, \
	.attach = edbg_attach, \
	.detach = edbg_detach, \
	.halt = edbg_halt, \
	.run = edbg_run, \
	.step = edbg_step, \
	.reset = edbg_reset, \
	.poll = edbg_poll, \
	.read_pc = edbg_read_pc, \
	.write_pc = edbg_write_pc, \
	.read_regs = edbg_read_regs, \
	.write_regs = edbg_write_regs, \
	.read = edbg_read, \
	.write = edbg_write, \
	.write_flash_page = edbg_write_flash_page, \
	.flush = edbg_flush, \
	.erase_chip = edbg_erase_chip, \
	.set_sw_breakpoint = edbg_set_sw_breakpoint, \
	.set_hw_breakpoint = edbg_set_hw_breakpoint

const struct avr8_link_ops avr8_edbg_hid_ops = { EDBG_OPS(edbg_hid_open, "edbg-hid") };
const struct avr8_link_ops avr8_edbg_tcp_ops = { EDBG_OPS(edbg_tcp_open, "edbg-tcp") };
