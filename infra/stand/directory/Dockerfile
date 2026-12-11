# Samba AD DC for the stand (active-directory-sync, task 5.1): corp.local domain, LDAPS with a self-signed certificate.
FROM debian:bookworm-slim
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends samba samba-ad-provision samba-ad-dc samba-dsdb-modules samba-vfs-modules winbind krb5-user ldb-tools openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/* /etc/samba/smb.conf
COPY entrypoint.sh seed.sh /usr/local/bin/
RUN chmod +x /usr/local/bin/entrypoint.sh /usr/local/bin/seed.sh
EXPOSE 636
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
