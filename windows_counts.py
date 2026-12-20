import ctypes,sys,subprocess,os,time,threading
sys.path.insert(0,"tools/agentic_qa")
import browser,product
assert os.environ["RUNNER_ENVIRONMENT"]=="github-hosted" and os.environ["QA_TARGET"]=="windows-x64"
def sample():
    data=(ctypes.c_ulonglong*8)()
    data[0]=64
    if ctypes.windll.kernel32.GlobalMemoryStatusEx(data):
        return [data[2]>>20,data[4]>>20]
    return []
def resources():
    while True:
        r=subprocess.run(["tasklist","/FI","IMAGENAME eq floorp.exe","/FO","CSV","/NH"],capture_output=True,timeout=12)
        print("available MiB physical,commit",sample(),"Floorp processes",r.stdout.lower().count(b'floorp.exe'),flush=True)
        time.sleep(4)
orig=browser._case
def track(i,*args):
    print("begin",i,sample(),flush=True)
    row=orig(i,*args)
    print("end",i,row["status"],row["duration_ms"],sample(),flush=True)
    return row
browser._case=track
old=browser.native.HostProcess
class Host(old):
    def __init__(self,*args,**kw):
        super().__init__(*args[:4],subprocess.PIPE,*args[5:],**kw)
        self.flags=set()
        def count():
            for line in iter(lambda:self.process.stdout.readline(8192),b""):
                for tag in (b"out of memory",b"failed to launch",b"crash",b"failed to create",b"ipc error",b"channel error",b"timeout",b"assertion",b"0xc000",b"content process",b"failed to start"):
                    if tag in line.lower(): self.flags.add(tag.decode())
        threading.Thread(target=count,daemon=True).start()
    def close(self):
        super().close()
        print("exit",self.returncode,sorted(self.flags),flush=True)
browser.native.HostProcess=Host
threading.Thread(target=resources,daemon=True).start()
sys.argv=["product.py","run"]
product.main()
import json
rows=json.loads((product.OUTPUT/"results.json").read_text())
if len(rows)!=16 or any(r["status"]!="pass" for r in rows): raise SystemExit(1)
