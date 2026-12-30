import sys,socket
op,sid=sys.argv[1:]
s=socket.socket(socket.AF_UNIX)
s.settimeout(26)
s.connect('/run/meridian-pages.sock')
s.sendall(f'{op} {sid}\n'.encode())
response=s.makefile('rb').readline(2048)
if not response: sys.exit('Page sandbox unavailable')
sys.stdout.buffer.write(response)
