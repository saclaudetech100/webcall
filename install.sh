#!/usr/bin/env bash
# =============================================================================
#  WebCall installer for a fresh Debian 12 (bookworm) or 13 (trixie) machine.
#
#  Installs and configures: Node.js + PM2, the app in /opt/webcall, Nginx (HTTPS),
#  Let's Encrypt or a self-signed certificate, coturn (TURN), and ufw.
#  Safe to re-run: it redeploys the code and keeps existing secrets and the database.
#
#  Usage (as root, from the unpacked project folder):
#    ./install.sh                                   # interactive
#    ./install.sh --domain call.example.com --email you@example.com --yes
#    ./install.sh --self-signed --yes               # LAN testing without a domain
#
#  Options:
#    --domain NAME        Public DNS name pointing at this server (enables Let's Encrypt)
#    --email ADDRESS      Email for Let's Encrypt expiry notices
#    --self-signed        Use a self-signed certificate even if a domain is given
#    --public-ip IP       Public IPv4 (auto-detected)
#    --private-ip IP      This machine's LAN IPv4 (auto-detected)
#    --turn-host HOST     Host browsers use for TURN (default: domain, or LAN IP if no domain)
#    --node-major N       Node.js major version to install (default 20)
#    --app-port N         Internal port of the Node app (default 3000)
#    --ssh-port N         SSH port to keep open in ufw (default 22)
#    --skip-firewall      Do not touch ufw
#    --yes                Non-interactive: accept detected defaults
# =============================================================================
set -euo pipefail
shopt -u patsub_replacement 2>/dev/null || true # bash 5.2: keep '&' literal in ${x//a/b}

DOMAIN="${DOMAIN:-}"
EMAIL="${EMAIL:-}"
SELF_SIGNED=0
PUBLIC_IP="${PUBLIC_IP:-}"
PRIVATE_IP="${PRIVATE_IP:-}"
TURN_HOST="${TURN_HOST:-}"
NODE_MAJOR="${NODE_MAJOR:-20}"
APP_PORT="${APP_PORT:-3000}"
SSH_PORT="${SSH_PORT:-22}"
SKIP_FIREWALL=0
YES=0

APP_DIR=/opt/webcall
APP_USER=webcall
APP_HOME=/var/lib/webcall

log()  { printf '\n\033[1;34m==>\033[0m \033[1m%s\033[0m\n' "$*"; }
info() { printf '    %s\n' "$*"; }
warn() { printf '\033[1;33mWARNING:\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31mERROR:\033[0m %s\n' "$*" >&2; exit 1; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --domain) DOMAIN="${2:-}"; shift 2 ;;
    --email) EMAIL="${2:-}"; shift 2 ;;
    --self-signed) SELF_SIGNED=1; shift ;;
    --public-ip) PUBLIC_IP="${2:-}"; shift 2 ;;
    --private-ip) PRIVATE_IP="${2:-}"; shift 2 ;;
    --turn-host) TURN_HOST="${2:-}"; shift 2 ;;
    --node-major) NODE_MAJOR="${2:-}"; shift 2 ;;
    --app-port) APP_PORT="${2:-}"; shift 2 ;;
    --ssh-port) SSH_PORT="${2:-}"; shift 2 ;;
    --skip-firewall) SKIP_FIREWALL=1; shift ;;
    --yes|-y) YES=1; shift ;;
    -h|--help) sed -n '2,30p' "$0"; exit 0 ;;
    *) die "Unknown option: $1 (see --help)" ;;
  esac
done

ask() { # ask "Question" "default" -> echoes answer
  local answer=""
  if [[ $YES -eq 0 && -t 0 ]]; then
    read -r -p "    $1 [${2}]: " answer || true
  fi
  printf '%s' "${answer:-$2}"
}

is_ipv4() { [[ $1 =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; }

render() { # render TEMPLATE OUTPUT KEY VALUE [KEY VALUE ...]
  local content out="$2"
  content="$(<"$1")"
  shift 2
  while [[ $# -gt 0 ]]; do
    content="${content//"$1"/"$2"}"
    shift 2
  done
  printf '%s\n' "$content" > "$out"
}

set_env() { # set_env FILE KEY VALUE  (replace or append)
  local file="$1" key="$2" value="$3"
  if grep -q "^${key}=" "$file"; then
    local tmp; tmp="$(mktemp)"
    awk -v k="$key" -v v="$value" 'BEGIN{FS=OFS="="} $1==k {print k "=" v; next} {print}' "$file" > "$tmp"
    cat "$tmp" > "$file"; rm -f "$tmp"
  else
    printf '%s=%s\n' "$key" "$value" >> "$file"
  fi
}

get_env() { grep -E "^$2=" "$1" 2>/dev/null | head -n1 | cut -d= -f2- || true; }

# ----------------------------------------------------------------------------- checks
[[ $EUID -eq 0 ]] || die "Run this script as root, e.g.:  sudo ./install.sh"
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
[[ -f "$SRC_DIR/package.json" && -d "$SRC_DIR/server" && -d "$SRC_DIR/public" ]] \
  || die "Run install.sh from the WebCall project folder (package.json not found next to it)"

# shellcheck disable=SC1091
. /etc/os-release
if [[ "${ID:-}" != "debian" ]]; then
  warn "This script targets Debian 12/13; detected ${PRETTY_NAME:-unknown}. Continuing anyway."
elif [[ "${VERSION_ID:-}" != "12" && "${VERSION_ID:-}" != "13" ]]; then
  warn "Tested on Debian 12 and 13; detected ${PRETTY_NAME}. Continuing anyway."
fi
[[ "$NODE_MAJOR" =~ ^[0-9]+$ ]] || die "--node-major must be a number"
[[ "$APP_PORT" =~ ^[0-9]+$ ]] || die "--app-port must be a number"

# ----------------------------------------------------------------------------- packages
log "Installing system packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q --no-install-recommends \
  ca-certificates curl gnupg openssl iproute2 rsync \
  nginx coturn ufw sqlite3 certbot \
  build-essential python3

# ----------------------------------------------------------------------------- network facts
log "Detecting network settings"
if [[ -z "$PRIVATE_IP" ]]; then
  PRIVATE_IP="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src"){print $(i+1); exit}}' || true)"
fi
if [[ -z "$PUBLIC_IP" ]]; then
  PUBLIC_IP="$(curl -4 -fsS --max-time 6 https://api.ipify.org 2>/dev/null || curl -4 -fsS --max-time 6 https://ifconfig.me 2>/dev/null || true)"
fi
PRIVATE_IP="$(ask "This machine's LAN IPv4 address" "$PRIVATE_IP")"
PUBLIC_IP="$(ask "Public IPv4 address (as seen from the internet)" "$PUBLIC_IP")"
is_ipv4 "$PRIVATE_IP" || die "Could not determine the LAN IP. Pass --private-ip."
if [[ -n "$PUBLIC_IP" ]] && ! is_ipv4 "$PUBLIC_IP"; then die "Invalid public IP: $PUBLIC_IP"; fi

if [[ -z "$DOMAIN" && $SELF_SIGNED -eq 0 ]]; then
  DOMAIN="$(ask "Domain name pointing to this server (leave empty for a self-signed LAN setup)" "")"
fi
if [[ -n "$DOMAIN" && $SELF_SIGNED -eq 0 ]]; then
  TLS_MODE=letsencrypt
  [[ -n "$EMAIL" ]] || EMAIL="$(ask "Email for Let's Encrypt notices" "")"
  [[ -n "$EMAIL" ]] || die "An email address is required for Let's Encrypt (or use --self-signed)."
else
  TLS_MODE=selfsigned
fi

if [[ -z "$TURN_HOST" ]]; then
  if [[ -n "$DOMAIN" ]]; then TURN_HOST="$DOMAIN"; else TURN_HOST="$PRIVATE_IP"; fi
  TURN_HOST="$(ask "Host name/IP browsers use to reach TURN" "$TURN_HOST")"
fi

if [[ -n "$DOMAIN" ]]; then
  SERVER_NAME="$DOMAIN"
  ORIGINS="https://$DOMAIN"
else
  SERVER_NAME="_"
  ORIGINS="https://$PRIVATE_IP"
  if [[ -n "$PUBLIC_IP" && "$PUBLIC_IP" != "$PRIVATE_IP" ]]; then ORIGINS="$ORIGINS,https://$PUBLIC_IP"; fi
fi

info "LAN IP:      $PRIVATE_IP"
info "Public IP:   ${PUBLIC_IP:-unknown}"
info "Domain:      ${DOMAIN:-none}"
info "TLS:         $TLS_MODE"
info "TURN host:   $TURN_HOST"
info "Origins:     $ORIGINS"

# ----------------------------------------------------------------------------- Node.js + PM2
log "Installing Node.js $NODE_MAJOR and PM2"
if ! command -v node >/dev/null 2>&1 || [[ "$(node -v)" != v${NODE_MAJOR}.* ]]; then
  install -d -m 0755 /etc/apt/keyrings
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key \
    | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_${NODE_MAJOR}.x nodistro main" \
    > /etc/apt/sources.list.d/nodesource.list
  # Prefer NodeSource over Debian's own nodejs package.
  printf 'Package: nodejs\nPin: origin deb.nodesource.com\nPin-Priority: 600\n' > /etc/apt/preferences.d/nodesource
  apt-get update -q
  apt-get install -y -q nodejs
fi
info "node $(node -v), npm $(npm -v)"
if [[ "$NODE_MAJOR" -le 20 ]]; then
  warn "Node.js $NODE_MAJOR is past its end of life (April 2026) and gets no security fixes. Consider re-running with --node-major 22."
fi
npm install -g --no-audit --no-fund pm2@latest >/dev/null
info "pm2 $(pm2 -v 2>/dev/null | tail -n1)"

# ----------------------------------------------------------------------------- app files
log "Deploying the app to $APP_DIR"
if ! id "$APP_USER" >/dev/null 2>&1; then
  useradd --system --create-home --home-dir "$APP_HOME" --shell /usr/sbin/nologin "$APP_USER"
fi
install -d -m 0755 -o root -g root "$APP_DIR"
if [[ "$SRC_DIR" != "$APP_DIR" ]]; then
  rsync -a --delete \
    --exclude node_modules --exclude data --exclude .env --exclude .git \
    "$SRC_DIR"/ "$APP_DIR"/
fi
# Code is owned by root and only readable by the app user, so a compromised app process
# cannot modify its own code. Only data/ is writable.
chown -R root:root "$APP_DIR"
install -d -m 0750 -o "$APP_USER" -g "$APP_USER" "$APP_DIR/data"
(cd "$APP_DIR" && npm ci --omit=dev --no-audit --no-fund)

ENV_FILE="$APP_DIR/.env"
if [[ ! -f "$ENV_FILE" ]]; then
  info "Creating $ENV_FILE with fresh random secrets"
  cp "$APP_DIR/.env.example" "$ENV_FILE"
  set_env "$ENV_FILE" JWT_SECRET "$(openssl rand -hex 32)"
  set_env "$ENV_FILE" TURN_SECRET "$(openssl rand -hex 32)"
else
  info "Keeping existing secrets in $ENV_FILE"
fi
set_env "$ENV_FILE" NODE_ENV production
set_env "$ENV_FILE" HOST 127.0.0.1
set_env "$ENV_FILE" PORT "$APP_PORT"
set_env "$ENV_FILE" ALLOWED_ORIGINS "$ORIGINS"
set_env "$ENV_FILE" COOKIE_SECURE true
set_env "$ENV_FILE" TURN_HOST "$TURN_HOST"
if [[ $TLS_MODE == letsencrypt ]]; then
  set_env "$ENV_FILE" TURN_ENABLE_TLS true
else
  set_env "$ENV_FILE" TURN_ENABLE_TLS false # browsers reject turns: with a self-signed cert
fi
chown root:"$APP_USER" "$ENV_FILE"
chmod 0640 "$ENV_FILE"
TURN_SECRET="$(get_env "$ENV_FILE" TURN_SECRET)"
[[ ${#TURN_SECRET} -ge 32 ]] || die "TURN_SECRET in $ENV_FILE is missing or shorter than 32 characters"

# ----------------------------------------------------------------------------- firewall
if [[ $SKIP_FIREWALL -eq 0 ]]; then
  log "Configuring ufw"
  ufw allow "$SSH_PORT"/tcp comment 'SSH' >/dev/null
  ufw allow 80/tcp comment 'HTTP (ACME + redirect)' >/dev/null
  ufw allow 443/tcp comment 'HTTPS' >/dev/null
  ufw allow 3478/udp comment 'TURN/STUN' >/dev/null
  ufw allow 3478/tcp comment 'TURN over TCP' >/dev/null
  ufw allow 5349/tcp comment 'TURN over TLS' >/dev/null
  ufw allow 5349/udp comment 'TURN over DTLS' >/dev/null
  ufw allow 49152:65535/udp comment 'TURN relay ports' >/dev/null
  ufw --force enable >/dev/null
  ufw status verbose | sed 's/^/    /'
else
  info "Skipping firewall (--skip-firewall)"
fi

# ----------------------------------------------------------------------------- TLS certificate
log "Setting up the TLS certificate ($TLS_MODE)"
install -d -m 0755 /var/www/letsencrypt
NGINX_SITE=/etc/nginx/sites-available/webcall
rm -f /etc/nginx/sites-enabled/default

if [[ $TLS_MODE == letsencrypt ]]; then
  CERT="/etc/letsencrypt/live/$DOMAIN/fullchain.pem"
  KEY="/etc/letsencrypt/live/$DOMAIN/privkey.pem"
  if [[ ! -f "$CERT" ]]; then
    # Temporary HTTP-only site so certbot's HTTP-01 challenge can be answered.
    cat > "$NGINX_SITE" <<EOF
server {
    listen 80;
    listen [::]:80;
    server_name $DOMAIN;
    location ^~ /.well-known/acme-challenge/ { root /var/www/letsencrypt; default_type text/plain; }
    location / { return 503; }
}
EOF
    [[ -e /proc/net/if_inet6 ]] || sed -i '/listen \[::\]/d' "$NGINX_SITE"
    ln -sf "$NGINX_SITE" /etc/nginx/sites-enabled/webcall
    nginx -t
    systemctl enable --now nginx >/dev/null 2>&1 || true
    systemctl reload nginx
    certbot certonly --webroot -w /var/www/letsencrypt -d "$DOMAIN" \
      --email "$EMAIL" --agree-tos --no-eff-email --non-interactive \
      || die "certbot failed. Check that $DOMAIN resolves to $PUBLIC_IP and that port 80 is forwarded to this machine."
  else
    info "Certificate for $DOMAIN already exists"
  fi
  # Renewal: Debian's certbot.timer renews automatically; this hook hands the new
  # certificate to coturn (which runs as user 'turnserver' and cannot read /etc/letsencrypt).
  install -d -m 0755 /etc/letsencrypt/renewal-hooks/deploy
  render "$APP_DIR/deploy/coturn-certbot-hook.sh" /etc/letsencrypt/renewal-hooks/deploy/webcall-coturn.sh \
    __DOMAIN__ "$DOMAIN"
  chmod 0755 /etc/letsencrypt/renewal-hooks/deploy/webcall-coturn.sh
  HSTS='add_header Strict-Transport-Security "max-age=31536000" always;'
else
  CERT=/etc/ssl/webcall/fullchain.pem
  KEY=/etc/ssl/webcall/privkey.pem
  if [[ ! -f "$CERT" ]]; then
    install -d -m 0755 /etc/ssl/webcall
    SAN="IP:$PRIVATE_IP,DNS:localhost"
    if [[ -n "$PUBLIC_IP" && "$PUBLIC_IP" != "$PRIVATE_IP" ]]; then SAN="$SAN,IP:$PUBLIC_IP"; fi
    if [[ -n "$DOMAIN" ]]; then SAN="$SAN,DNS:$DOMAIN"; fi
    openssl req -x509 -newkey rsa:2048 -sha256 -days 825 -nodes \
      -keyout "$KEY" -out "$CERT" -subj "/CN=${DOMAIN:-$PRIVATE_IP}" \
      -addext "subjectAltName=$SAN" \
      -addext "keyUsage=digitalSignature,keyEncipherment" \
      -addext "extendedKeyUsage=serverAuth" 2>/dev/null
    chmod 0600 "$KEY"
    info "Self-signed certificate created for $SAN"
  else
    info "Self-signed certificate already exists ($CERT)"
  fi
  HSTS='# HSTS disabled: self-signed certificate'
fi

# ----------------------------------------------------------------------------- Nginx
log "Configuring Nginx"
NGINX_VER="$(nginx -v 2>&1 | sed -E 's|.*nginx/([0-9.]+).*|\1|')"
if dpkg --compare-versions "$NGINX_VER" ge 1.25.1; then
  LISTEN_HTTP2=""; HTTP2_DIRECTIVE="http2 on;"
else
  LISTEN_HTTP2=" http2"; HTTP2_DIRECTIVE="# (http2 enabled on the listen lines)"
fi
render "$APP_DIR/deploy/nginx-webcall.conf.template" "$NGINX_SITE" \
  __SERVER_NAME__ "$SERVER_NAME" \
  __CERT__ "$CERT" \
  __KEY__ "$KEY" \
  __APP_PORT__ "$APP_PORT" \
  __LISTEN_HTTP2__ "$LISTEN_HTTP2" \
  __HTTP2_DIRECTIVE__ "$HTTP2_DIRECTIVE" \
  __HSTS__ "$HSTS"
if [[ ! -e /proc/net/if_inet6 ]]; then
  # IPv6 is disabled on this machine; nginx would refuse to bind [::] addresses.
  sed -i '/listen \[::\]/d' "$NGINX_SITE"
fi
ln -sf "$NGINX_SITE" /etc/nginx/sites-enabled/webcall
nginx -t
systemctl enable nginx >/dev/null 2>&1
systemctl reload nginx || systemctl restart nginx

# ----------------------------------------------------------------------------- coturn
log "Configuring coturn"
id turnserver >/dev/null 2>&1 || die "The coturn package did not create the 'turnserver' user"
install -d -m 0750 -o root -g turnserver /etc/coturn/certs
# Copy the certificate so coturn (user turnserver) can read it.
install -m 0644 -o turnserver -g turnserver "$CERT" /etc/coturn/certs/fullchain.pem
install -m 0600 -o turnserver -g turnserver "$KEY" /etc/coturn/certs/privkey.pem

TLS_BLOCK="cert=/etc/coturn/certs/fullchain.pem
pkey=/etc/coturn/certs/privkey.pem
cipher-list=\"ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-CHACHA20-POLY1305:ECDHE-RSA-CHACHA20-POLY1305\"
no-tlsv1
no-tlsv1_1"

if [[ -n "$PUBLIC_IP" && "$PUBLIC_IP" != "$PRIVATE_IP" ]]; then
  EXTERNAL_IP="external-ip=$PUBLIC_IP/$PRIVATE_IP"
  RELAY_IP="relay-ip=$PRIVATE_IP"
  ALLOWED_PEER="allowed-peer-ip=$PRIVATE_IP"
elif [[ -n "$PUBLIC_IP" ]]; then
  EXTERNAL_IP="external-ip=$PUBLIC_IP"
  RELAY_IP="# relay-ip: not needed (public IP is on this interface)"
  ALLOWED_PEER="# allowed-peer-ip: not needed (no NAT)"
else
  EXTERNAL_IP="# external-ip: public IP unknown; set it if this server is behind NAT"
  RELAY_IP="# relay-ip: not set"
  ALLOWED_PEER="allowed-peer-ip=$PRIVATE_IP"
fi

TMP_CONF="$(mktemp)"
render "$APP_DIR/deploy/turnserver.conf.template" "$TMP_CONF" \
  __REALM__ "${DOMAIN:-webcall.local}" \
  __TURN_SECRET__ "$TURN_SECRET" \
  __EXTERNAL_IP__ "$EXTERNAL_IP" \
  __RELAY_IP__ "$RELAY_IP" \
  __ALLOWED_PEER__ "$ALLOWED_PEER" \
  __TLS_BLOCK__ "$TLS_BLOCK"
if [[ -f /etc/turnserver.conf && ! -f /etc/turnserver.conf.orig ]]; then
  cp /etc/turnserver.conf /etc/turnserver.conf.orig # keep Debian's annotated example
fi
# The file holds the TURN secret: readable by root and the turnserver group only.
install -m 0640 -o root -g turnserver "$TMP_CONF" /etc/turnserver.conf
rm -f "$TMP_CONF"
# Older Debian packaging only starts coturn when this flag is set.
if [[ -f /etc/default/coturn ]]; then
  if grep -q '^#\?TURNSERVER_ENABLED' /etc/default/coturn; then
    sed -i 's/^#\?TURNSERVER_ENABLED=.*/TURNSERVER_ENABLED=1/' /etc/default/coturn
  else
    echo 'TURNSERVER_ENABLED=1' >> /etc/default/coturn
  fi
fi
systemctl enable coturn >/dev/null 2>&1
systemctl restart coturn
sleep 1
systemctl is-active --quiet coturn || { journalctl -u coturn -n 30 --no-pager; die "coturn failed to start"; }

# ----------------------------------------------------------------------------- PM2
log "Starting the app with PM2"
pm2_app() {
  (cd / && runuser -u "$APP_USER" -- env HOME="$APP_HOME" PM2_HOME="$APP_HOME/.pm2" pm2 "$@")
}
pm2_app startOrReload "$APP_DIR/ecosystem.config.js" --update-env >/dev/null
pm2_app save >/dev/null
# Generates and enables the systemd unit pm2-webcall.service (starts PM2 on boot).
env PATH="$PATH" pm2 startup systemd -u "$APP_USER" --hp "$APP_HOME" >/dev/null
if ! pm2_app describe pm2-logrotate >/dev/null 2>&1; then
  pm2_app install pm2-logrotate >/dev/null 2>&1 \
    && pm2_app set pm2-logrotate:max_size 10M >/dev/null \
    && pm2_app set pm2-logrotate:retain 14 >/dev/null \
    || warn "Could not install pm2-logrotate (optional)"
fi

# ----------------------------------------------------------------------------- checks
log "Checking"
ok=0
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if curl -fsS "http://127.0.0.1:$APP_PORT/healthz" >/dev/null 2>&1; then ok=1; break; fi
  sleep 1
done
if [[ $ok -eq 1 ]]; then info "App is answering on 127.0.0.1:$APP_PORT"; else warn "App is not answering. Check: runuser -u $APP_USER -- env PM2_HOME=$APP_HOME/.pm2 pm2 logs webcall"; fi
if curl -kfsS --resolve "${DOMAIN:-localhost}:443:127.0.0.1" "https://${DOMAIN:-localhost}/healthz" >/dev/null 2>&1; then
  info "Nginx HTTPS proxy works"
else
  warn "HTTPS check through Nginx failed. Check: journalctl -u nginx, /var/log/nginx/error.log"
fi
if systemctl is-active --quiet coturn; then info "coturn is running"; fi

URL="https://${DOMAIN:-$PRIVATE_IP}"
cat <<EOF

=============================================================================
 WebCall is installed.

   Open:          $URL
   App folder:    $APP_DIR   (settings in $APP_DIR/.env)
   Database:      $APP_DIR/data/webcall.db

 Logs:
   App:     runuser -u $APP_USER -- env PM2_HOME=$APP_HOME/.pm2 pm2 logs webcall
   coturn:  journalctl -u coturn -f
   Nginx:   tail -f /var/log/nginx/error.log

 If this server is behind a home router, forward these ports to $PRIVATE_IP:
   TCP 80, 443, 3478, 5349   and   UDP 3478, 5349, 49152-65535
EOF
if [[ $TLS_MODE == selfsigned ]]; then
  cat <<EOF

 Self-signed certificate: every browser shows a warning the first time.
 Choose "Advanced" -> "Proceed" once per device. Fine for testing; use a domain +
 Let's Encrypt for real use:  ./install.sh --domain your.domain --email you@x.y
EOF
fi
echo "============================================================================="
