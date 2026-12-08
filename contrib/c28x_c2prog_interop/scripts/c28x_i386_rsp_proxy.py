#!/usr/bin/env python3
"""Experimental i386-shaped RSP proxy for OpenOCD's C28x backend.

This is only a low-level GDB compatibility shim: run control, registers,
memory, monitor commands, and hardware breakpoints. It is not C28x disassembly
or source-level TI COFF/DWARF debugging.
"""
import argparse, socket, socketserver, threading

# OpenOCD C28x order: PC,SP,ACC,P,XT,ST0,ST1,XAR0..7,IER,IFR,DP,DBGIER,RPC.
C28X_SIZES=[4,2,4,4,4,2,2]+[4]*8+[2,2,2,2,4]
C28X_OFF=[]; p=0
for n in C28X_SIZES: C28X_OFF.append(p); p+=n

# i386 core: eax,ecx,edx,ebx,esp,ebp,esi,edi,eip,eflags,cs,ss,ds,es,fs,gs,
# st0..st7 (80-bit), fctrl,fstat,ftag,fiseg,fioff,foseg,fooff,fop.
I386_SIZES=[4]*16+[10]*8+[4]*8
I386_NAMES=('eax ecx edx ebx esp ebp esi edi eip eflags cs ss ds es fs gs'.split()+
            ['st%d'%i for i in range(8)]+
            'fctrl fstat ftag fiseg fioff foseg fooff fop'.split())
# ACC,P,XT,XAR0,SP,XAR1,XAR2,XAR3,PC,ST0,ST1,DP,IER,IFR,DBGIER,RPC,
# then XAR4-XAR7 in st0-st3; remaining x87/control values are padding.
I386_TO_C28X=[2,3,4,7,1,8,9,10,0,5,6,17,15,16,18,19,11,12,13,14]+[None]*12

def xml_doc():
    regs=[]
    for i,(n,bits) in enumerate(zip(I386_NAMES,[32]*16+[80]*8+[32]*8)):
        typ='data_ptr' if n=='esp' else 'code_ptr' if n=='eip' else 'i387_ext' if n.startswith('st') else 'int32'
        grp=' group="float"' if i>=24 else ''
        regs.append('<reg name="%s" bitsize="%d" type="%s"%s/>'%(n,bits,typ,grp))
    return (('<?xml version="1.0"?>\n<!DOCTYPE target SYSTEM "gdb-target.dtd">\n'
             '<target version="1.0">\n<architecture>i386</architecture>\n'
             '<feature name="org.gnu.gdb.i386.core">\n'+'\n'.join(regs)+'\n</feature>\n</target>\n').encode())
XML=xml_doc()

def hx(d): return d.hex().encode()
def unesc(d):
    out=bytearray();i=0
    while i<len(d):
        if d[i]==0x7d and i+1<len(d): out.append(d[i+1]^0x20);i+=2
        else: out.append(d[i]);i+=1
    return bytes(out)
def esc(d):
    out=bytearray()
    for b in d:
        if b in (0x23,0x24,0x2a,0x7d): out += bytes((0x7d,b^0x20))
        else: out.append(b)
    return bytes(out)
def fromhex_or_raw(d):
    try:return bytes.fromhex(d.decode())
    except Exception:return unesc(d)

def decode_g(payload):
    raw=fromhex_or_raw(payload)
    if len(raw)<sum(C28X_SIZES):return payload
    vals=[]
    for i,n in enumerate(C28X_SIZES): vals.append(int.from_bytes(raw[C28X_OFF[i]:C28X_OFF[i]+n],'little'))
    out=bytearray()
    for idx,size in zip(I386_TO_C28X,I386_SIZES):
        v=0 if idx is None else vals[idx]
        out += v.to_bytes(4,'little')+bytes(max(0,size-4))
    return hx(out)

def xml_chunk(q):
    try:
        off_s,len_s=q.split(b':')[-1].split(b',',1);off=int(off_s,16);ln=int(len_s,16)
    except Exception:return b'E01'
    c=XML[off:off+ln]
    return (b'l' if off+len(c)>=len(XML) else b'm')+esc(c)

class Conn:
    def __init__(self,sock): self.sock=sock;self.buf=bytearray();self.lock=threading.Lock()
    def read(self):
        while True:
            try:start=self.buf.index(ord('$'))
            except ValueError:start=-1
            if start>=0:
                escf=False
                for i in range(start+1,len(self.buf)):
                    b=self.buf[i]
                    if b==ord('#') and not escf and i+2<len(self.buf):
                        pkt=bytes(self.buf[start+1:i]);del self.buf[:i+3];return pkt
                    if escf:escf=False
                    elif b==ord('}'):escf=True
            d=self.sock.recv(4096)
            if not d:raise EOFError
            self.buf+=d
    def write(self,pkt): self.sock.sendall(b'$'+pkt+b'#%02x'%(sum(pkt)&255))
    def cmd(self,pkt):
        with self.lock:
            self.write(pkt);r=self.read();self.sock.sendall(b'+');return r

def preg(server,cidx):
    r=server.cmd(('p%x'%cidx).encode())
    if r.startswith(b'E'):return r,None
    raw=fromhex_or_raw(r);n=C28X_SIZES[cidx]
    return None,int.from_bytes(raw[:n],'little')

class Handler(socketserver.BaseRequestHandler):
    def handle(self):
        up=socket.create_connection((self.server.uh,self.server.up),timeout=5)
        c=Conn(self.request);s=Conn(up)
        try:
            while True:
                try:pkt=c.read()
                except EOFError:break
                c.sock.sendall(b'+')
                if self.server.verbose:print('C>',pkt[:150],flush=True)
                # Software breakpoints cannot patch flash; use the two C28x analysis units.
                if len(pkt)>1 and pkt[:1] in (b'Z',b'z') and pkt[1:2]==b'0':pkt=pkt[:1]+b'1'+pkt[2:]
                reply=None
                if pkt.startswith(b'qXfer:features:read:'): reply=xml_chunk(pkt)
                elif pkt==b'g':
                    r=s.cmd(pkt);reply=decode_g(r) if not r.startswith(b'E') else r
                elif pkt.startswith(b'p') and len(pkt)>1:
                    try:rno=int(pkt[1:],16)
                    except ValueError:rno=99
                    if rno<len(I386_TO_C28X) and I386_TO_C28X[rno] is not None:
                        err,val=preg(s,I386_TO_C28X[rno])
                        width=I386_SIZES[rno]
                        reply=err or hx(val.to_bytes(4,'little')+bytes(max(0,width-4)))
                    elif rno<len(I386_SIZES): reply=hx(bytes(I386_SIZES[rno]))
                elif pkt.startswith(b'P') and b'=' in pkt:
                    try:
                        lhs,rhs=pkt[1:].split(b'=',1);rno=int(lhs,16)
                    except ValueError:rno=99;rhs=b''
                    if rno<len(I386_TO_C28X) and I386_TO_C28X[rno] is not None:
                        cidx=I386_TO_C28X[rno]
                        try:raw=bytes.fromhex(rhs.decode())
                        except Exception:raw=unesc(rhs)
                        width=C28X_SIZES[cidx]
                        reply=s.cmd(('P%x='%cidx).encode()+hx(raw[:width].ljust(width,b'\0')))
                if pkt.startswith(b'qRcmd,'):
                    s.write(pkt)
                    while True:
                        r=s.read();s.sock.sendall(b'+')
                        if self.server.verbose:print('S>',r[:150],flush=True)
                        c.write(r)
                        if not r.startswith(b'O') or r==b'OK':break
                    continue
                if reply is None:reply=s.cmd(pkt)
                if self.server.verbose:print('S>',reply[:150],flush=True)
                c.write(reply)
        except (EOFError,OSError,ConnectionError):pass
        finally:up.close()

class Server(socketserver.ThreadingTCPServer):allow_reuse_address=True;daemon_threads=True

def main():
    ap=argparse.ArgumentParser();ap.add_argument('--listen',default='127.0.0.1:3334');ap.add_argument('--upstream',default='127.0.0.1:3333');ap.add_argument('--verbose',action='store_true');a=ap.parse_args()
    lh,lp=a.listen.rsplit(':',1);uh,up=a.upstream.rsplit(':',1)
    srv=Server((lh,int(lp)),Handler);srv.uh=uh;srv.up=int(up);srv.verbose=a.verbose
    print('C28x i386 compatibility proxy listening on %s, upstream %s'%(a.listen,a.upstream),flush=True);srv.serve_forever()
if __name__=='__main__':main()
