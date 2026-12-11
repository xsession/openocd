// SPDX-License-Identifier: GPL-2.0-or-later
/* Native TMS320F28M35x C28x flash driver using TI nowFlash F021 algorithms. */
#ifdef HAVE_CONFIG_H
#include "config.h"
#endif
#include "imp.h"
#include <target/c28x.h>
#include <target/register.h>
#include <helper/binarybuffer.h>
#include <helper/time_support.h>

#include "f28m35x_nowflash_algs.inc"

#define F28M35X_FLASH_BASE 0x100000u
#define F28M35X_FLASH_SIZE 0x40000u /* C28x 16-bit words */
#define F28M35X_FREQ_MHZ 100u
#define F28M35X_BUF 0xb000u

static const uint8_t f28m35x_pump_release_code[] = {
	0x22,0x76,0x00,0x8f,0x24,0x4e,0x2f,0xff,0xe7,0x4c,0x30,0xff,
	0x10,0xff,0x50,0x39,0xc4,0x1e,0x1a,0x76,0x00,0x6f
};
static const uint8_t f28m35x_pump_claim_code[] = {
	0x22,0x76,0x00,0x8f,0x24,0x4e,0x2f,0xff,0xe7,0x4c,0x30,0xff,
	0x10,0xff,0x51,0x39,0xc4,0x1e,0x1a,0x76,0x00,0x6f
};

static int f28m35x_write_mem(struct target *t,uint32_t a,const void *b,uint32_t n){return target_write_memory(t,a,1,n,b);}
static int f28m35x_read_mem(struct target *t,uint32_t a,void *b,uint32_t n){return target_read_memory(t,a,1,n,b);}
static int f28m35x_write16(struct target *t,uint32_t a,uint16_t v){uint8_t b[2]={v&255,v>>8};return f28m35x_write_mem(t,a,b,2);}
static int f28m35x_write32(struct target *t,uint32_t a,uint32_t v){uint8_t b[4]={v&255,(v>>8)&255,(v>>16)&255,v>>24};return f28m35x_write_mem(t,a,b,4);}
static int f28m35x_read32(struct target *t,uint32_t a,uint32_t *v){uint8_t b[4];int r=f28m35x_read_mem(t,a,b,4);*v=(uint32_t)b[0]|(b[1]<<8)|((uint32_t)b[2]<<16)|((uint32_t)b[3]<<24);return r;}

static int f28m35x_set_pc(struct target *target,uint32_t pc)
{
	struct reg *reg=register_get_by_name(target->reg_cache,"PC",true);
	uint8_t buf[4]={pc&255,(pc>>8)&255,(pc>>16)&255,pc>>24};
	if(!reg)return ERROR_FAIL;
	return reg->type->set(reg,buf);
}

static int f28m35x_get_pc(struct target *target,uint32_t *pc)
{
	struct reg *reg=register_get_by_name(target->reg_cache,"PC",true);
	if(!reg)return ERROR_FAIL;
	reg->valid=false;
	int r=reg->type->get(reg);
	*pc=buf_get_u32(reg->value,0,reg->size);
	return r;
}

static int f28m35x_halt(struct target *target)
{
	int r=target_halt(target);
	if(r!=ERROR_OK)return r;
	return target_wait_state(target,TARGET_HALTED,3000);
}

static int f28m35x_run_pc(struct target *target,uint32_t pc,int timeout_ms,bool loops)
{
	int r=f28m35x_halt(target);
	if(r!=ERROR_OK)return r;
	r=f28m35x_set_pc(target,pc);
	if(r!=ERROR_OK)return r;
	r=target_resume(target,true,0,false,false);
	if(r!=ERROR_OK)return r;
	if(loops){
		usleep(150000);
		return f28m35x_halt(target);
	}
	/* The nowFlash algorithms return through their CRT epilogue but do not
	 * reliably enter a debug halt.  Use the same execution model as the
	 * validated nowFlash flow: wait for a bounded algorithm-time slice, then
	 * explicitly halt before reading the parameter/result block.  Keeping
	 * these slices short is important on Concerto because the halted M3 must
	 * not be left inactive long enough for a watchdog/reset event. */
	usleep(timeout_ms*1000);
	target_halt(target);
	return target_wait_state(target,TARGET_HALTED,1000);
}

static int f28m35x_claim_pump(struct target *target)
{
	uint32_t v=0;
	int r=f28m35x_read32(target,0x4e24,&v);
	if(r==ERROR_OK&&(v&3)==1)return ERROR_OK;
	r=f28m35x_write_mem(target,0x9000,f28m35x_pump_claim_code,sizeof(f28m35x_pump_claim_code));
	if(r!=ERROR_OK)return r;
	r=f28m35x_run_pc(target,0x9000,0,true);
	if(r!=ERROR_OK)return r;
	r=f28m35x_read32(target,0x4e24,&v);
	if(r==ERROR_OK&&(v&3)==1)return ERROR_OK;
	uint32_t pc=0,ram0=0,ram1=0,ramst0=0,ramst1=0;
	uint8_t helper[sizeof(f28m35x_pump_claim_code)]={0};
	f28m35x_get_pc(target,&pc);
	f28m35x_read_mem(target,0x9000,helper,sizeof(helper));
	f28m35x_read32(target,0x4920,&ram0);
	f28m35x_read32(target,0x4922,&ram1);
	f28m35x_read32(target,0x4930,&ramst0);
	f28m35x_read32(target,0x4932,&ramst1);
	LOG_ERROR("F28M35x C28x flash pump claim failed, CPUMPREQUEST=0x%x pc=0x%x helper=%02x%02x%02x%02x ramctl=%x/%x ramst=%x/%x",
		v,pc,helper[0],helper[1],helper[2],helper[3],ram0,ram1,ramst0,ramst1);
	return ERROR_FAIL;
}

static int f28m35x_release_pump(struct target *target)
{
	int r=f28m35x_write_mem(target,0x9000,f28m35x_pump_release_code,sizeof(f28m35x_pump_release_code));
	if(r!=ERROR_OK)return r;
	r=f28m35x_run_pc(target,0x9000,0,true);
	uint32_t v=0;if(r==ERROR_OK)r=f28m35x_read32(target,0x4e24,&v);
	return (r==ERROR_OK&&(v&3)==0)?ERROR_OK:ERROR_FAIL;
}

static int f28m35x_unlock_init(struct target *target,bool claim_pump)
{
	uint8_t dummy[2];
	for(uint32_t a=0x13fff8;a<=0x13fffe;a+=2)f28m35x_read_mem(target,a,dummy,2);
	for(uint32_t a=0x13fff4;a<=0x13fff6;a+=2)f28m35x_read_mem(target,a,dummy,2);
	f28m35x_read_mem(target,0x13fff2,dummy,2);
	for(uint32_t a=0xae0;a<=0xae6;a+=2)f28m35x_write32(target,a,0xffffffffu);
	for(uint32_t a=0xaf0;a<=0xaf2;a+=2)f28m35x_write32(target,a,0xffffffffu);
	int r=f28m35x_write16(target,0x4300,0);
	if(r==ERROR_OK)r=f28m35x_write16(target,0x4000,0x0100);
	if(r==ERROR_OK)r=f28m35x_write16(target,0x4020,0xffff);
	if(r==ERROR_OK)r=f28m35x_write16(target,0x4180,0);
	if(r!=ERROR_OK)return r;
	uint32_t v;
	if(f28m35x_read32(target,0x4920,&v)==ERROR_OK)f28m35x_write32(target,0x4920,v|0x15);
	if(f28m35x_read32(target,0x4922,&v)==ERROR_OK)f28m35x_write32(target,0x4922,v|0x55);
	for(int i=0;i<100;i++){
		uint32_t x,y;
		if(f28m35x_read32(target,0x4930,&x)==ERROR_OK&&f28m35x_read32(target,0x4932,&y)==ERROR_OK&&x==0x15&&y==0x55)break;
		usleep(10000);
		if(i==99)return ERROR_FAIL;
	}
	return claim_pump?f28m35x_claim_pump(target):ERROR_OK;
}

static int f28m35x_load_alg(struct target *target,const struct f28m35x_alg_info *a)
{
	for(unsigned i=0;i<a->count;i++){
		const struct f28m35x_alg_section *s=&a->sections[i];
		int r=f28m35x_write_mem(target,s->addr,s->data,s->size);
		if(r!=ERROR_OK)return r;
	}
	return ERROR_OK;
}

static int f28m35x_run_alg(struct target *target,const struct f28m35x_alg_info *a,int timeout_ms)
{
	int r=f28m35x_load_alg(target,a);
	if(r==ERROR_OK)r=f28m35x_run_pc(target,a->entry,timeout_ms,false);
	if(r!=ERROR_OK)return r;
	uint32_t st=0;r=f28m35x_read32(target,a->pstatus,&st);
	if(r==ERROR_OK&&st==1)return ERROR_OK;
	uint32_t res[4]={0};
	for(int i=0;i<4;i++)f28m35x_read32(target,a->presult+2*i,&res[i]);
	LOG_ERROR("F28M35x nowFlash algorithm failed: status=0x%x result=%x %x %x %x",st,res[0],res[1],res[2],res[3]);
	return ERROR_FAIL;
}

static int f28m35x_prepare(struct flash_bank *bank)
{
	int r=f28m35x_halt(bank->target);
	if(r==ERROR_OK)r=f28m35x_unlock_init(bank->target,true);
	if(r==ERROR_OK)r=f28m35x_run_alg(bank->target,&f28m35x_pwrite_en_info,500);
	return r;
}

static int f28m35x_erase_now(struct flash_bank *bank,unsigned first,unsigned last)
{
	int r=f28m35x_prepare(bank);
	if(r==ERROR_OK){
		for(unsigned i=first;i<=last;i++){
			uint32_t sa=bank->base+bank->sectors[i].offset;
			f28m35x_write32(bank->target,f28m35x_erasew_info.pcntl,0x4000);
			f28m35x_write32(bank->target,f28m35x_erasew_info.pstart,sa);
			f28m35x_write32(bank->target,f28m35x_erasew_info.plength,0);
			f28m35x_write32(bank->target,f28m35x_erasew_info.pcore,0);
			f28m35x_write32(bank->target,f28m35x_erasew_info.pdelay1,F28M35X_FREQ_MHZ);
			LOG_USER("F28M35x C28x: erasing sector %u at 0x%x",i,sa);
			r=f28m35x_run_alg(bank->target,&f28m35x_erasew_info,6000);
			if(r!=ERROR_OK)break;
			bank->sectors[i].is_erased=1;
		}
	}
	return r;
}

static int f28m35x_write_now(struct flash_bank *bank,const uint8_t *buf,uint32_t offset,uint32_t count)
{
	if(!count)return ERROR_OK;
	if(count&1)return ERROR_FLASH_DST_OUT_OF_BANK;
	int r=f28m35x_prepare(bank);
	uint32_t done=0;
	if(r==ERROR_OK){
		while(done<count){
			uint32_t n=MIN(count-done,128);
			uint32_t addr=bank->base+offset+done/2;
			bool erased_pattern=true;
			for(uint32_t i=0;i<n;i++){
				if(buf[done+i]!=0xff){erased_pattern=false;break;}
			}
			if(erased_pattern){
				done+=n;
				continue;
			}
			r=f28m35x_write_mem(bank->target,F28M35X_BUF,buf+done,n);
			if(r!=ERROR_OK)break;
			const struct f28m35x_alg_info *a=&f28m35x_progw_info;
			f28m35x_write32(bank->target,a->pcntl,0x4000);
			f28m35x_write32(bank->target,a->pbuff,F28M35X_BUF);
			f28m35x_write32(bank->target,a->pstart,addr);
			f28m35x_write32(bank->target,a->plength,n/2);
			f28m35x_write32(bank->target,a->pcore,0);
			f28m35x_write32(bank->target,a->pdelay1,F28M35X_FREQ_MHZ);
			if(a->usecc)f28m35x_write32(bank->target,a->usecc,1);
			r=f28m35x_run_alg(bank->target,a,700);
			if(r!=ERROR_OK)break;
			done+=n;
			LOG_USER("F28M35x C28x: programmed %u/%u bytes",done,count);
		}
	}
	return r;
}

static int f28m35x_verify(struct flash_bank *bank,const uint8_t *buf,uint32_t offset,uint32_t count)
{
	uint8_t *readback=malloc(count);
	if(!readback)return ERROR_FAIL;
	int r=f28m35x_halt(bank->target);
	if(r==ERROR_OK)r=f28m35x_unlock_init(bank->target,false);
	if(r==ERROR_OK)r=target_read_buffer(bank->target,bank->base+offset,count,readback);
	if(r==ERROR_OK){
		for(uint32_t i=0;i<count;i++){
			if(readback[i]!=buf[i]){
				LOG_ERROR("F28M35x C28x verify mismatch at " TARGET_ADDR_FMT " byte %u: got 0x%02x expected 0x%02x",
					bank->base+offset,i,readback[i],buf[i]);
				r=ERROR_FAIL;
				break;
			}
		}
	}
	free(readback);
	int release_r=f28m35x_release_pump(bank->target);
	return r==ERROR_OK?release_r:r;
}

FLASH_BANK_COMMAND_HANDLER(f28m35x_c28x_flash_bank_command)
{
	if(CMD_ARGC!=6)return ERROR_COMMAND_SYNTAX_ERROR;
	if(!target_to_c28x(bank->target)){LOG_ERROR("f28m35x_c28x: target is not C28x");return ERROR_FAIL;}
	if(bank->base!=F28M35X_FLASH_BASE||bank->size!=F28M35X_FLASH_SIZE)return ERROR_FAIL;
	/* Keep discontinuous image sections in one erase/write/verify transaction.
	 * The Concerto flash pump is a shared M3/C28x semaphore and must not be
	 * released and reclaimed between pieces of the same program operation. */
	bank->minimal_write_gap=FLASH_WRITE_CONTINUOUS;
	return ERROR_OK;
}
static int f28m35x_probe(struct flash_bank *bank)
{
	if(bank->sectors)return ERROR_OK;
	bank->num_sectors=14;bank->sectors=calloc(14,sizeof(struct flash_sector));
	if(!bank->sectors)return ERROR_FAIL;
	uint32_t off=0;
	for(unsigned i=0;i<14;i++){
		uint32_t sz=(i<4||i>=10)?0x2000:0x8000;
		bank->sectors[i].offset=off;bank->sectors[i].size=sz;bank->sectors[i].is_erased=-1;off+=sz;
	}
	return ERROR_OK;
}
static int f28m35x_erase_check(struct flash_bank *bank){for(unsigned i=0;i<bank->num_sectors;i++)bank->sectors[i].is_erased=-1;return ERROR_OK;}
static int f28m35x_info(struct flash_bank *bank,struct command_invocation *cmd){command_print_sameline(cmd,"F28M35x C28x native nowFlash driver");return ERROR_OK;}
const struct flash_driver f28m35x_c28x_flash={
	.name="f28m35x_c28x",.usage="flash bank <name> f28m35x_c28x 0x100000 0x40000 2 2 <target>",.commands=NULL,
	.flash_bank_command=f28m35x_c28x_flash_bank_command,.erase=f28m35x_erase_now,.write=f28m35x_write_now,.read=default_flash_read,.verify=f28m35x_verify,
	.probe=f28m35x_probe,.auto_probe=f28m35x_probe,.erase_check=f28m35x_erase_check,.info=f28m35x_info,.free_driver_priv=default_flash_free_driver_priv,
};
