#!/usr/bin/env python3
"""OpenOCD-only F28M35x C28x flash programmer.

This utility drives TI's target-resident nowFlash F021 algorithms through an
already-running OpenOCD instance.  It does not use UniFlash, DSLite, or the CCS
debug server.  The proprietary nowFlash algorithm library is supplied by a TI
CCS installation and is not vendored into OpenOCD.
"""
import argparse
import socket,struct,time,re,sys,os

class Telnet:
 def __init__(self,port=4444,host='127.0.0.1'):
  self.s=socket.create_connection((host,port),timeout=3);self.rd(.3)
 def rd(self,t=.15):
  self.s.settimeout(t);o=b''
  while 1:
   try:d=self.s.recv(4096)
   except socket.timeout:break
   if not d:break
   o+=d
  return o.decode('latin1','replace')
 def cmd(self,c,t=.18):
  self.s.sendall(c.encode()+b'\n');time.sleep(.02);return self.rd(t)
 def close(self):self.s.close()

class RSP:
 def __init__(self,port=3334,host='127.0.0.1'):
  self.sock=socket.create_connection((host,port),timeout=5);self.sock.settimeout(5);self.buf=b'';self.sock.sendall(b'+')
 def readpkt(self):
  while 1:
   st=self.buf.find(b'$');en=self.buf.find(b'#',st+1) if st>=0 else -1
   if st>=0 and en>=0 and len(self.buf)>=en+3:
    p=self.buf[st+1:en];self.buf=self.buf[en+3:];self.sock.sendall(b'+');return p
   d=self.sock.recv(4096)
   if not d:raise ConnectionError('gdb server closed')
   self.buf+=d
 def cmd(self,c):
  b=c.encode();self.sock.sendall(b'$'+b+b'#%02x'%(sum(b)&255))
  while 1:
   p=self.readpkt()
   if not (p.startswith(b'O') and p!=b'OK'):return p
 def write(self,word_addr,data):
  if len(data)&1:data+=b'\xff'
  pos=word_addr;off=0
  while off<len(data):
   chunk=data[off:off+256]
   p=self.cmd('M%x,%x:%s'%(pos,len(chunk),chunk.hex()))
   if p!=b'OK':raise RuntimeError('write failed at %x: %r'%(pos,p))
   pos+=len(chunk)//2;off+=len(chunk)
 def read(self,word_addr,nbytes):
  out=b'';pos=word_addr
  while len(out)<nbytes:
   chunk=min(256,nbytes-len(out))
   if chunk&1:chunk+=1
   p=self.cmd('m%x,%x'%(pos,chunk))
   if len(p)!=chunk*2:raise RuntimeError('read failed at %x: %r'%(pos,p))
   out+=bytes.fromhex(p.decode());pos+=chunk//2
  return out[:nbytes]
 def close(self):self.sock.close()

def ar_member(path,wanted):
 d=open(path,'rb').read();pos=8
 if not d.startswith(b'!<arch>\n'):raise ValueError(path+' is not an ar archive')
 while pos+60<len(d):
  h=d[pos:pos+60];pos+=60;n=h[:16].decode('ascii','replace').strip().rstrip('/');sz=int(h[48:58]);b=d[pos:pos+sz];pos+=(sz+1)&~1
  if n==wanted:return b
 raise KeyError(wanted+' not in '+path)

def parse_coff_c28x(d):
 """Parse TI-COFF v2 for C28x. Section sizes are in 16-bit words; raw data is size*2 bytes."""
 magic,nsec,tim,symptr,nsyms,opthdr,flags,target=struct.unpack_from('<HHIIIHHH',d,0)
 if magic!=0xc2:raise ValueError('not TI-COFF v2')
 strp=symptr+nsyms*18
 def nm(nb):
  if nb[:4]==b'\0\0\0\0':
   o=struct.unpack('<I',nb[4:])[0];e=d.index(b'\0',strp+o);return d[strp+o:e].decode('ascii','replace')
  return nb.rstrip(b'\0').decode('ascii','replace')
 ss=[];base=22+opthdr
 for i in range(nsec):
  o=base+i*48;n=nm(d[o:o+8]);pa,va,sz,ptr=struct.unpack_from('<IIII',d,o+8)
  raw=d[ptr:ptr+sz*2] if sz and ptr else b''
  ss.append(dict(name=n,addr=pa,vaddr=va,words=sz,raw=raw))
 sy={}
 for i in range(nsyms):
  o=symptr+i*18
  try:n=nm(d[o:o+8])
  except Exception:continue
  sy[n]=struct.unpack_from('<I',d,o+8)[0]
 return ss,sy

def merge_segments(segs,gap_limit=0x100):
 # Input/output data byte arrays; addresses are C28x word addresses.
 segs=sorted(segs)
 if not segs:return []
 out=[];cs,cd=segs[0]
 end=cs+(len(cd)+1)//2
 for a,d in segs[1:]:
  aw=a;ew=a+(len(d)+1)//2
  if aw-end<=gap_limit:
   cd=cd+b'\xff'*((aw-end)*2)+d;end=ew
  else:
   out.append((cs,cd));cs,cd=a,d;end=ew
 out.append((cs,cd))
 return out

def c28x_image_segments(path):
 secs,sy=parse_coff_c28x(open(path,'rb').read())
 out=[]
 for s in secs:
  if not s['words'] or not s['raw']:continue
  n=s['name'];a=s['addr']
  # TI-COFF carries separate run/load addresses for copy sections.  For the
  # validated bootloader .TI.ramfunc runs in L0 at 0x8000 but its vaddr/load
  # address is flash word address 0x138000.  Use the load address whenever it
  # lands in C28x flash instead of hard-coding that layout.
  la=s['vaddr'] if 0x100000<=s['vaddr']<0x140000 else a
  if n=='.TI.ramfunc' and 0x100000<=la<0x140000:
   out.append((la,s['raw'],n+'(load)'))
  elif la>=0x100000 and la<0x140000 and n in ('.text','.econst','.cinit','.binit','.blversion','codestart'):
   out.append((la,s['raw'],n))
 return sorted(out),sy,secs

class C28xFlash:
 def __init__(self,telnet,rsp,libdir):
  self.t=telnet;self.r=rsp;self.libdir=libdir
  self.lib=os.path.join(libdir,'f021_c28x.nfl')
 def write16(self,a,v):self.r.write(a,struct.pack('<H',v&0xffff))
 def write32(self,a,v):self.r.write(a,struct.pack('<I',v&0xffffffff))
 def read32(self,a):return struct.unpack('<I',self.r.read(a,4))[0]
 def unlock_and_init(self,claim_pump=True):
  t=self.t;t.cmd('targets tms320f28m35x.c28x');t.cmd('halt 1000',.5)
  # TI f28m35h52c1_c28.gel Unlock_CSM/Unlock_ECSL/ReadFlashEXE.
  for a in (0x13fff8,0x13fffa,0x13fffc,0x13fffe,0x13fff4,0x13fff6,0x13fff2):self.r.read(a,2)
  for a in (0xae0,0xae2,0xae4,0xae6,0xaf0,0xaf2):self.write32(a,0xffffffff)
  # nowFlash F28M35x.C28x.xml CommonParameters.
  self.write16(0x4300,0)       # disable flash ECC while debugging/loading
  self.write16(0x4000,0x0100)  # RWAIT=1
  self.write16(0x4020,0xffff)  # force active mode for all banks
  self.write16(0x4180,0)       # disable cache/prefetch
  # TI C28x_Ram_Init(): initialize M0/M1/message RAMs and L0-L3.
  self.write32(0x4920,self.read32(0x4920)|0x15)
  self.write32(0x4922,self.read32(0x4922)|0x55)
  for _ in range(100):
   if self.read32(0x4930)==0x15 and self.read32(0x4932)==0x55:break
   time.sleep(.01)
  else:raise RuntimeError('C28x RAM initialization timeout')
  if claim_pump:self.claim_pump()
 def run_ram_code(self,word_addr,code,timeout=.2):
  self.r.write(word_addr,code)
  got=self.r.read(word_addr,len(code))
  if got!=code:raise RuntimeError('RAM helper write verify failed at %x'%word_addr)
  self.t.cmd('halt 1000',.4)
  self.t.cmd('reg PC 0x%x'%word_addr,.2)
  self.t.cmd('resume',.15)
  time.sleep(timeout)
  self.t.cmd('halt 1000',.5)
 def pump_helper(self,release=False):
  # Tiny EALLOW-protected CPUMPREQUEST writer assembled with cl2000.
  # It writes 0x4ce73951 to claim, or 0x4ce73950 to release, then loops.
  code=bytearray(bytes.fromhex('2276008f244e2fffe74c30ff10ff5139c41e1a76006f'))
  if release:code[14]=0x50
  self.run_ram_code(0x9000,bytes(code),.12)
  want=0 if release else 1
  got=struct.unpack('<I',self.r.read(0x4e24,4))[0]&3
  if got!=want:raise RuntimeError('flash pump semaphore %s failed: CPUMPREQUEST=%x'%('release' if release else 'claim',got))
 def claim_pump(self):self.pump_helper(False)
 def release_pump(self):self.pump_helper(True)
 def load_alg(self,name):
  alg=ar_member(self.lib,name);secs,sy=parse_coff_c28x(alg)
  for s in secs:
   if s['words'] and s['raw'] and s['name'] in ('.text','.cinit'):
    self.r.write(s['addr'],s['raw'])
    got=self.r.read(s['addr'],min(16,len(s['raw'])))
    if got!=s['raw'][:len(got)]:raise RuntimeError('algorithm load verify failed %s at %x'%(s['name'],s['addr']))
  return sy
 def run_alg(self,sy,timeout=.5,entry=None):
  # c28x_resume's optional address path is unreliable in the current driver;
  # set PC explicitly, verify it, then use plain resume.
  if entry is None:entry=sy.get('wd_disable',sy['_c_int00'])  # disable watchdog, then enter CRT
  self.t.cmd('halt 1000',.4)
  out=self.t.cmd('reg PC 0x%x'%entry,.2)
  chk=self.t.cmd('reg PC',.2)
  m=re.search(r'PC \(/32\): 0x([0-9a-fA-F]+)',chk)
  if not m or int(m.group(1),16)!=entry:raise RuntimeError('could not set C28x PC: '+out+chk)
  self.t.cmd('resume',.15)
  time.sleep(timeout)
  self.t.cmd('halt 1000',.5)
  pctxt=self.t.cmd('reg PC',.2)
  m=re.search(r'PC \(/32\): 0x([0-9a-fA-F]+)',pctxt)
  return int(m.group(1),16) if m else 0,pctxt
 def result(self,sy):
  vals=[self.read32(sy['_presult']+2*i) for i in range(4)]
  status=self.read32(sy['_pstatus'])
  return status,vals
 def smoke_pwrite(self):
  sy=self.load_alg('pwrite_en.alg')
  pc,log=self.run_alg(sy,.25)
  status,vals=self.result(sy)
  if status!=1:raise RuntimeError('pwrite_en failed pc=%x status=%x result=%s'%(pc,status,[hex(x) for x in vals]))
  print('pwrite_en smoke test passed (pc=0x%x)'%pc)
 def erase_sector(self,sy,sector_addr,freq_mhz=100):
  self.write32(sy['_pcntl'],0x4000)
  self.write32(sy['_pstart'],sector_addr)
  self.write32(sy['_plength'],0)
  self.write32(sy['_pcore'],0)
  self.write32(sy['_pdelay1'],freq_mhz)
  pc,log=self.run_alg(sy,6.0)
  status,vals=self.result(sy)
  if status!=1:raise RuntimeError('erasew failed pc=%x status=%x result=%s sector=%x'%(pc,status,[hex(x) for x in vals],sector_addr))
 def program_chunk(self,sy,flash_addr,data,buf=0xb000,freq_mhz=100):
  if len(data)&1:data+=b'\xff'
  self.r.write(buf,data)
  self.write32(sy['_pcntl'],0x4000)
  self.write32(sy['_pbuff'],buf)
  self.write32(sy['_pstart'],flash_addr)
  self.write32(sy['_plength'],len(data)//2) # C28x algorithm length is in 16-bit words
  self.write32(sy['_pcore'],0)
  self.write32(sy['_pdelay1'],freq_mhz)
  if '_useAutoEccGeneration' in sy:self.write32(sy['_useAutoEccGeneration'],1)
  pc,log=self.run_alg(sy,.7)
  status,vals=self.result(sy)
  if status!=1:
   raise RuntimeError('progw failed pc=%x status=%x result=%s flash=%x words=%x'%(pc,status,[hex(x) for x in vals],flash_addr,len(data)//2))
 def program_image(self,segs,chunk_words=64,freq_mhz=100):
  self.unlock_and_init()
  self.smoke_pwrite()
  esy=self.load_alg('erasew.alg')
  sector_starts=[]
  for base,image in segs:
   end=base+(len(image)+1)//2
   a=base&~0x1fff
   while a<end:
    # F28M35xh sectors: four 0x2000-word sectors, six 0x8000-word sectors,
    # then four 0x2000-word sectors at the top of flash.
    sector_starts.append(a)
    a += 0x2000 if a<0x108000 or a>=0x138000 else 0x8000
  for sa in sorted(set(sector_starts)):
   print('erasing C28x sector at 0x%x'%sa)
   self.erase_sector(esy,sa,freq_mhz=freq_mhz)
   got=self.r.read(sa,16)
   if any(x!=0xff for x in got):raise RuntimeError('sector erase verify failed at 0x%x: %s'%(sa,got.hex()))
  sy=self.load_alg('progw.alg')
  total=sum(len(d) for a,d in segs);done=0
  for base,image in segs:
   print('C28x image 0x%x..0x%x (%u bytes)'%(base,base+len(image)-1,len(image)))
   chunk_bytes=chunk_words*2
   for off in range(0,len(image),chunk_bytes):
    part=image[off:off+chunk_bytes]
    if len(part)&1:part+=b'\xff'
    addr=base+off//2
    if all(x==0xff for x in part):
     print('  skipping erased 0x%x len=%u'%(addr,len(part)))
     done+=len(part);continue
    self.program_chunk(sy,addr,part,freq_mhz=freq_mhz)
    got=self.r.read(addr,len(part))
    if got!=part:
     diff=next((i for i,(a,b) in enumerate(zip(got,part)) if a!=b),0)
     raise RuntimeError('verify mismatch at 0x%x byteoff %x got %02x want %02x'%(addr,diff,got[diff],part[diff]))
    done+=len(part)
    print('  programmed+verified 0x%x len=%u (%u/%u)'%(addr,len(part),done,total))
  self.release_pump()
  print('C28x programming complete')

def main(argv=None):
 parser=argparse.ArgumentParser(
  description='Program an F28M35x C28x flash image through OpenOCD and TI nowFlash algorithms.'
 )
 parser.add_argument('image',help='C28x TI-COFF/ELF image to parse and program (validated with TI-COFF .out)')
 parser.add_argument('--nowflash-libraries',
  help='Directory containing TI f021_c28x.nfl, for example C:/ti/ccs2040/ccs/ccs_base/c2000/nowFlash/libraries')
 parser.add_argument('--host',default='127.0.0.1',help='OpenOCD host (default: 127.0.0.1)')
 parser.add_argument('--telnet-port',type=int,default=4444,help='OpenOCD telnet port (default: 4444)')
 parser.add_argument('--gdb-port',type=int,default=3334,help='OpenOCD C28x GDB port (default: 3334)')
 parser.add_argument('--freq-mhz',type=int,default=100,help='C28x CPU frequency passed to nowFlash (default: 100)')
 parser.add_argument('--chunk-words',type=int,default=64,help='programming chunk size in C28x words (default: 64)')
 parser.add_argument('--verify-only',action='store_true',help='only compare flash contents; do not erase or program')
 args=parser.parse_args(argv)

 raw,isy,secs=c28x_image_segments(args.image)
 if not raw:raise SystemExit('no C28x flash sections found in '+args.image)
 print('image sections',[(hex(a),len(d),n) for a,d,n in raw])
 segs=merge_segments([(a,d) for a,d,n in raw],gap_limit=0x20)
 print('merged segments',[(hex(a),len(d)) for a,d in segs])
 t=Telnet(args.telnet_port,args.host);r=RSP(args.gdb_port,args.host)
 try:
  if args.verify_only:
   # After reset/boot the C28x security zones are locked even on an unprogrammed
   # password device.  Use the same non-destructive debug unlock path before
   # reading flash.  No nowFlash library is needed for this mode.
   flasher=C28xFlash(t,r,args.nowflash_libraries or '')
   flasher.unlock_and_init(claim_pump=False)
   ok=True
   for base,image in segs:
    got=r.read(base,len(image));match=got==image
    print('verify 0x%x len=%u %s'%(base,len(image),'OK' if match else 'MISMATCH'))
    ok=ok and match
   return 0 if ok else 1
  if not args.nowflash_libraries:
   parser.error('--nowflash-libraries is required unless --verify-only is used')
  C28xFlash(t,r,args.nowflash_libraries).program_image(
   segs,chunk_words=args.chunk_words,freq_mhz=args.freq_mhz
  )
 finally:
  r.close();t.close()
 return 0
if __name__=='__main__':sys.exit(main())
