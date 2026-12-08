import socket, threading, time, sys, os
listen_port = int(sys.argv[1]) if len(sys.argv)>1 else 3335
target_port = int(sys.argv[2]) if len(sys.argv)>2 else 3333
log_path = sys.argv[3] if len(sys.argv)>3 else '.build/rsp-tap.log'
lock=threading.Lock()
def log(line):
    with lock:
        with open(log_path,'ab') as f:
            f.write((line+'\n').encode('ascii','replace'))
def summarize(buf):
    out=[]; i=0
    while i<len(buf):
        b=buf[i]
        if b==3:
            out.append('<CTRL-C>'); i+=1
        elif b in (43,45):
            out.append(chr(b)); i+=1
        elif b==36:
            j=buf.find(b'#',i+1)
            if j>=0 and j+2<len(buf):
                out.append(buf[i:j+3].decode('latin1','replace'))
                i=j+3
            else:
                out.append(buf[i:].decode('latin1','replace')); break
        else:
            j=i+1
            while j<len(buf) and buf[j] not in (3,36,43,45): j+=1
            out.append(buf[i:j].decode('latin1','replace')); i=j
    return ' '.join(out)

def pump(src,dst,label):
    try:
        while True:
            data=src.recv(8192)
            if not data: break
            log('%s %s'%(label,summarize(data)))
            dst.sendall(data)
    except Exception as e:
        log('%s ERROR %r'%(label,e))
    try: dst.shutdown(socket.SHUT_WR)
    except Exception: pass

open(log_path,'wb').close()
ls=socket.socket(); ls.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1)
ls.bind(('127.0.0.1',listen_port)); ls.listen(5)
print('listening',listen_port,'forwarding',target_port,flush=True)
while True:
    c,a=ls.accept()
    log('=== CONNECT %r %.3f ==='%(a,time.time()))
    try:
        s=socket.create_connection(('127.0.0.1',target_port),timeout=5)
    except Exception as e:
        log('CONNECT-TARGET-ERROR %r'%e); c.close(); continue
    threading.Thread(target=pump,args=(c,s,'C>S'),daemon=True).start()
    threading.Thread(target=pump,args=(s,c,'S>C'),daemon=True).start()
