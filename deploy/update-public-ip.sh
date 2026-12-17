#!/usr/bin/env bash
# Keeps coturn's external-ip in sync with a changing public IP (home connections with a
# dynamic address). Install as root:
#   install -m 0755 deploy/update-public-ip.sh /usr/local/sbin/webcall-update-ip
#   echo '*/5 * * * * root /usr/local/sbin/webcall-update-ip' > /etc/cron.d/webcall-update-ip
# Your dynamic-DNS client (DuckDNS, No-IP, router built-in) keeps the DNS name updated;
# this script only fixes the address coturn puts into its relay candidates.
set -euo pipefail

CONF=/etc/turnserver.conf
current_line="$(grep -E '^external-ip=' "$CONF" || true)"
[[ -n "$current_line" ]] || exit 0 # no NAT mapping configured

public_ip="$(curl -4 -fsS --max-time 6 https://api.ipify.org || curl -4 -fsS --max-time 6 https://ifconfig.me || true)"
[[ "$public_ip" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || exit 0 # lookup failed; try again later

value="${current_line#external-ip=}"
old_public="${value%%/*}"
if [[ "$value" == */* ]]; then private_part="/${value#*/}"; else private_part=""; fi

if [[ "$old_public" != "$public_ip" ]]; then
  sed -i "s|^external-ip=.*|external-ip=${public_ip}${private_part}|" "$CONF"
  systemctl restart coturn
  logger -t webcall "public IP changed ${old_public} -> ${public_ip}; coturn restarted"
fi
