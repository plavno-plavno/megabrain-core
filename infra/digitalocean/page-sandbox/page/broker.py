import fcntl,os,re,subprocess,sys,json,shutil,socket,time
from pathlib import Path
os.umask(0o027)
sock=socket.socket(fileno=0)
sock.settimeout(3)
req=sock.makefile('rb').readline(96)
m=re.fullmatch(rb'(start|stop) ([0-9a-f]{20})\n',req)
if not m:sys.exit(1)
op=m[1].decode()
sid=m[2].decode()
name='page-sbx-'+sid
run=Path('/run/page-sandbox')/sid
out=Path('/srv/page-sandbox/out')/sid
guard=open('/run/meridian-page.lock','a')
fcntl.flock(guard,fcntl.LOCK_EX)
def cleanup():
 subprocess.run(['docker','rm','-f',name],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=14)
 for p in [run,out]:
  if p.exists():shutil.rmtree(p)
if op=='stop':
 cleanup()
 sock.sendall(b'{}\n')
else:
 active=subprocess.check_output(['docker','ps','--no-trunc','--format','{{.ID}}','--filter','label=page-sandbox.session'],text=True).split()
 if active:
  if len(active)!=1: raise RuntimeError('Page sandbox in use')
  current=json.loads(subprocess.check_output(['docker','inspect',active[0]]))[0]
  config=current['Config']
  if current['Name']!='/'+name or config['Labels'].get('page-sandbox.session')!=sid:
   raise RuntimeError('Page sandbox in use')
  # Same run after a worker restart. Preserve the live build and its review gate.
  endpoint=run/'api.sock'
  if endpoint.is_socket() and not endpoint.is_symlink() and out.is_dir():
   token=next(x.split('=',1)[1] for x in config['Env'] if x.startswith('SANDBOX_REVIEW_TOKEN='))
   data=dict(id=sid,mode='uds',socket=str(endpoint),reviewToken=token,out=str(out),managedLease=True)
   sock.sendall((json.dumps(data)+'\n').encode())
   sys.exit(0)
 cleanup()
 try:
  data=json.loads(subprocess.check_output(['/bin/bash','/opt/meridian/page/run.sh',sid],timeout=22,stderr=subprocess.PIPE,env={'PATH':'/usr/local/bin:/usr/bin:/bin'}))
  endpoint=run/'api.sock'
  if not endpoint.is_socket() or endpoint.is_symlink(): raise RuntimeError('No socket')
  os.chown(endpoint,-1,987,follow_symlinks=False)
  os.chmod(endpoint,0o660)
  os.chown(run,-1,987)
  os.chmod(run,0o750)
  # Expire this instance only, never a later retry with the same deterministic name.
  cid=subprocess.check_output(['docker','inspect','--format','{{.Id}}',name],text=True).strip()
  subprocess.run(['systemd-run','--quiet','--on-active=30m','/usr/bin/docker','rm','-f',cid],check=True,timeout=3)
  data.update(socket=str(endpoint),managedLease=True)
  sock.sendall((json.dumps(data)+'\n').encode())
 except Exception:
  cleanup()
  raise
