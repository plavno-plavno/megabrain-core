#!/bin/sh
# First run: certificates, domain, seeding. Thereafter — samba in foreground only.
# Passwords come from the stand .env via environment variables and are never printed.
set -eu
: "${DIRECTORY_ADMIN_PASSWORD:?}" "${DIRECTORY_READER_PASSWORD:?}" "${DIRECTORY_USER_PASSWORD:?}"
TLS=/var/lib/samba/private/stand-tls
if [ ! -f /var/lib/samba/private/sam.ldb ]; then
  mkdir -p "$TLS"
  # Custom CA and server certificate: cortex verifies it against the configured CA (ldaps://127.0.0.1 or dc.corp.local).
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=megabrain stand CA" -keyout "$TLS/ca-key.pem" -out "$TLS/ca.pem" 2>/dev/null
  openssl req -newkey rsa:2048 -nodes -subj "/CN=dc.corp.local" -keyout "$TLS/key.pem" -out "$TLS/req.pem" 2>/dev/null
  printf 'subjectAltName=DNS:dc.corp.local,DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n' > "$TLS/ext.cnf"
  openssl x509 -req -in "$TLS/req.pem" -CA "$TLS/ca.pem" -CAkey "$TLS/ca-key.pem" -CAcreateserial -days 3650 -extfile "$TLS/ext.cnf" -out "$TLS/cert.pem" 2>/dev/null
  chmod 600 "$TLS/key.pem" "$TLS/ca-key.pem"
  samba-tool domain provision --realm=CORP.LOCAL --domain=CORP --server-role=dc --dns-backend=SAMBA_INTERNAL \
    --adminpass="$DIRECTORY_ADMIN_PASSWORD" --use-rfc2307 \
    --option="tls enabled = yes" --option="tls keyfile = $TLS/key.pem" --option="tls certfile = $TLS/cert.pem" --option="tls cafile = $TLS/ca.pem" \
    --option="dns forwarder = 127.0.0.11" >/tmp/provision.log 2>&1 || { tail -20 /tmp/provision.log; exit 1; }
  samba-tool domain passwordsettings set --complexity=off --min-pwd-length=8 --min-pwd-age=0 --max-pwd-age=0 >/dev/null
  seed.sh
fi
exec samba -i --debug-stdout -d 1
