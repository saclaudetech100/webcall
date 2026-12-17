# WebCall

Self-hosted browser-to-browser **voice calls with screen sharing**. Users register, see who is
online and call each other. During a call either person can share a tab, a window or the
whole screen, optionally with tab or system audio. Media flows peer-to-peer over WebRTC. When
a direct path is impossible, your own coturn server relays it.

- **Backend:** Node.js 20+ · Express · `ws` signaling · SQLite (better-sqlite3) · bcrypt · JWT in an httpOnly cookie · PM2
- **Frontend:** vanilla HTML/CSS/JS ES modules, no build step, responsive
- **Infrastructure:** Nginx (HTTPS, WebSocket proxy) · coturn (TURN, time-limited credentials) · ufw

---

## Contents

1. [Features](#features)
2. [File tree](#file-tree)
3. [How it works, and decisions that matter](#how-it-works-and-decisions-that-matter)
4. [Run locally (development)](#run-locally-development)
5. [Production install on Debian 12/13: one command](#production-install-on-debian-1213-one-command)
6. [Production install: manual steps](#production-install-manual-steps)
7. [VirtualBox and home-network notes](#virtualbox-and-home-network-notes)
8. [Bandwidth: estimating TURN usage](#bandwidth-estimating-turn-usage)
9. [Test checklist](#test-checklist)
10. [Logs and troubleshooting](#logs-and-troubleshooting)
11. [Updating, backup, moving to a VPS](#updating-backup-moving-to-a-vps)
12. [Configuration reference](#configuration-reference)

---

## Features

**Calls**
- Register, log in, log out (unique, case-insensitive usernames)
- Live online-users list with "available / in a call" status and search
- Call → ringing → incoming popup (accept/decline) · busy detection · hang up · 30 s no-answer timeout
- Mute/unmute (the peer sees "X is muted"), call timer, connection indicator:
  *Connecting / Connected · Direct / Connected · Relay (TURN) / Reconnecting*, plus round-trip time
- Call history: who, when, duration, answered / missed / declined / busy, and whether the screen was shared
- Ringtone, ringback and busy tones (Web Audio, no files), browser notification and a flashing tab title for incoming calls
- Error handling: microphone blocked or missing, peer goes offline, network drop (automatic ICE restart),
  user already in a call, WebSocket auto-reconnect with backoff, the same account opened in another tab
- ICE candidates that arrive before the remote description are queued and applied afterwards

**Screen sharing**
- "Share screen" during a call via `getDisplayMedia()`: tab, window or entire screen
- Optional tab/system audio (Chromium browsers) as a **separate** track, so the microphone is never touched
- Added to the existing `RTCPeerConnection` and renegotiated with the **perfect negotiation** pattern, so
  either side can start or stop at any time, glare included
- The viewer gets a large video with the sharer's name and a fullscreen button (or double-click).
  The sharer gets a "You are sharing…" banner with a Stop button and live bitrate/fps
- The browser's own "Stop sharing" bar is handled (`track.onended`)
- Quality profiles: **Text and slides** (`contentHint: "detail"`, 1.5 Mbps, 15 fps, keep resolution) or
  **Video and motion** (`"motion"`, 2.5 Mbps, 30 fps, keep frame rate), applied with `RTCRtpSender.setParameters`
- Only one sharer at a time, enforced by the server, with a clear message for the second person
- Unsupported browsers (phones, tablets, old browsers, plain HTTP) get a disabled button and an explanation.
  They can still *watch* a shared screen.
- Sharing stops automatically when the call ends

---

## File tree

```
webcall/
├── install.sh                       One-shot installer for Debian 12/13 (re-run to update)
├── package.json / package-lock.json
├── ecosystem.config.js              PM2 process file (1 instance, fork mode)
├── .env.example                     All settings, documented; copy to .env
├── .gitignore
├── README.md
├── server/
│   ├── index.js                     Express app, security headers, static files, shutdown
│   ├── config.js                    Loads and validates .env
│   ├── db.js                        SQLite schema and queries (users, calls)
│   ├── auth.js                      JWT cookie sessions, credential validation
│   ├── api.js                       REST: register, login, logout, me, turn, history
│   ├── signaling.js                 WebSocket server: auth, whitelist, call state machine, relay
│   ├── turn.js                      Time-limited coturn credentials (HMAC-SHA1)
│   └── rateLimit.js                 Fixed-window and token-bucket limiters
├── public/
│   ├── index.html                   Single page: auth, lobby, call, incoming popup, share dialog
│   ├── css/style.css
│   └── js/
│       ├── app.js                   UI and call flow controller
│       ├── call.js                  CallSession: RTCPeerConnection, perfect negotiation, screen share
│       ├── signaling.js             WebSocket client: reconnect, heartbeat, outbox
│       ├── api.js                   fetch wrapper
│       └── tones.js                 Ringtone, ringback, busy and end tones
└── deploy/
    ├── nginx-webcall.conf.template  HTTPS + WebSocket reverse proxy
    ├── turnserver.conf.template     coturn config (use-auth-secret, private ranges denied)
    ├── coturn-certbot-hook.sh       Let's Encrypt renewal hook that hands the cert to coturn
    └── update-public-ip.sh          Optional cron job for dynamic home IPs
```

---

## How it works, and decisions that matter

```
 Browser A ──HTTPS/WSS──┐                       ┌──HTTPS/WSS── Browser B
                        ▼                       ▼
                  Nginx :443 ──► Node (127.0.0.1:3000): REST + /ws signaling + SQLite
 Browser A ◄════════ SRTP audio/video, peer-to-peer (or via coturn :3478/5349) ════════► Browser B
```

1. Both browsers keep a WebSocket to `/ws`. The server knows who is online and is the **single source of
   truth for call state** (ringing, active, who is sharing). Clients cannot invent calls or talk to users
   they are not in a call with.
2. A call: `call-request` → server checks busy/offline → `incoming-call` to B and `call-ringing` to A →
   B accepts → `call-accepted` to both. The caller (impolite peer) creates the offer. SDP and ICE are
   relayed only between the two members of that call.
3. Screen share: getDisplayMedia (in the click handler) → `screen-start` (server grants the single share
   slot) → `addTransceiver(video, sendonly)` → `negotiationneeded` → new offer/answer. Stopping does
   `replaceTrack(null)` and direction `inactive`, which renegotiates. The transceiver is reused next time,
   so repeated shares do not keep adding m-lines.

### Decisions that affect security

| Decision | Why |
|---|---|
| JWT in an **httpOnly, SameSite=Strict, Secure** cookie named `__Host-webcall` | JavaScript cannot read it, so XSS cannot steal sessions. It is never sent cross-site (CSRF), and the `__Host-` prefix stops subdomains from overwriting it. |
| **Origin check on the WebSocket upgrade** and on every POST | Browsers attach cookies to WebSocket handshakes from *any* site. Without the check, an evil page could open a socket as your user (Cross-Site WebSocket Hijacking). |
| JWT verified with a **pinned algorithm** (HS256), and the user re-checked in the DB | Blocks `alg: none` and algorithm-confusion tricks. Deleted users lose access at once. |
| **Whitelist** of 10 message types with strict validators; SDP ≤ 60 KB, frame ≤ 64 KB, binary frames refused | Unknown or malformed input is dropped, and the server forwards only re-built, sanitised objects. |
| Rate limits: login (per IP, plus failures per username), register, `call-request` 10/min, screen-start 20/min, signaling token bucket (40 burst, 15/s), WebSocket upgrades per IP; Nginx `limit_req` on top | Slows brute force, call spam and floods without bothering normal use (ICE trickling is bursty, which is why signaling uses a token bucket). |
| bcrypt cost 12, constant-time dummy compare for unknown users, passwords limited to 72 bytes | No username enumeration through timing; no silent truncation of long passwords. |
| **TURN credentials are HMAC-signed and expire** (default 4 h); `/api/turn` requires login | The shared secret never leaves the server. A leaked credential stops working by itself. |
| coturn **`denied-peer-ip`** for all private, loopback, link-local and special ranges, plus `no-tcp-relay` | Otherwise anyone with credentials could use your TURN server to reach your LAN, your router or the server's own services (SSRF through TURN). |
| Strict **CSP** (`script-src 'self'`, no inline code), `frame-ancestors 'none'`, `Permissions-Policy` | Limits the damage of any XSS; stops clickjacking; only this site may use the mic or display capture. All user data is rendered with `textContent`. |
| Node listens on **127.0.0.1** only; code owned by root, only `data/` writable by the `webcall` user; `.env` mode 0640 | The app is reachable only through Nginx, and a compromised process cannot rewrite its own code. |
| `trust proxy = loopback` | Real client IPs (for rate limits) come from Nginx; outsiders cannot spoof `X-Forwarded-For`. |

### Decisions that affect call reliability

| Decision | Why |
|---|---|
| **Perfect negotiation** (callee polite, caller impolite) with SDP/ICE processed strictly in order | Both sides can renegotiate at any time (share/stop, ICE restart). Simultaneous offers are resolved automatically; the tests trigger real glare. |
| The callee adds its mic **after** the first offer (reusing the offer's transceiver) | Avoids a needless glare on the very first negotiation. |
| **ICE candidate queue** until `setRemoteDescription` has run; early SDP/ICE buffered until the peer connection exists | Candidates often arrive first, and `addIceCandidate` would throw. |
| **ICE restart** on `disconnected` (3–5 s) or `failed`, with **fresh TURN credentials** first | Recovers from Wi-Fi/4G switches and long calls whose credentials expired. The call ends only after 30 s without recovery. |
| Signaling outage ≠ call end: a **15 s grace period** on the server, an outbox on the client, `hello` reconciliation on reconnect | Audio is peer-to-peer and keeps playing while the WebSocket reconnects. If the peer really is gone, the call ends with "X went offline". |
| App-level heartbeat (client 20 s ping / 8 s pong timeout) plus server WebSocket pings (25 s) | Detects half-open sockets (sleeping laptop, NAT timeout) in seconds instead of minutes. |
| **Server-owned 30 s ring timeout**; the client has its own fallback | Fires even if the caller closed the tab. |
| Screen audio on a **separate transceiver**; mute = `track.enabled=false` | Sharing system audio never replaces or breaks the microphone, and mute/unmute needs no renegotiation. |
| Each remote audio stream gets its own `<audio>` element | Mic and shared audio play together with no fragile track matching. |
| **One PM2 instance** (fork mode) | Call state is in memory. Cluster mode would split users across processes that cannot see each other. One process easily handles hundreds of concurrent users, since media never touches Node. |
| TURN offered over UDP 3478, TCP 3478 and TLS 5349 | Covers strict firewalls that block UDP or only allow "HTTPS-like" traffic. |

---

## Run locally (development)

Browsers allow the microphone and screen capture on `http://localhost` without HTTPS.

```bash
cd webcall
npm install
npm run dev
```

Open <http://localhost:3000> in two different browsers (or one normal and one private window),
register two users and call. Without `.env` the server makes random development secrets and
disables TURN, which is fine on one machine.

To test from **another device on your LAN** you need HTTPS: use the self-signed install below,
or put any TLS reverse proxy in front and add its origin to `ALLOWED_ORIGINS`.

---

## Production install on Debian 12/13: one command

Copy the project folder to the server (for example with `scp -r webcall user@server:`), then:

```bash
cd webcall
sudo ./install.sh --domain call.example.com --email you@example.com
```

For LAN testing **without a domain** (self-signed certificate, browsers show a one-time warning):

```bash
sudo ./install.sh --self-signed
```

The script installs and configures everything: apt packages, Node.js (NodeSource), PM2 with boot
start-up, the app in `/opt/webcall` with a generated `.env`, ufw, the certificate, Nginx and coturn.
It ends with health checks and prints the URL and the ports to forward. Run `./install.sh --help` for
options (`--public-ip`, `--turn-host`, `--node-major`, `--skip-firewall`, `--yes`, …).

> **Node.js version:** the script installs Node 20 as requested, but **Node 20 reached end-of-life in
> April 2026** and no longer gets security fixes. The app runs unchanged on Node 22 and 24; prefer
> `sudo ./install.sh --node-major 22 …`.

With a domain, its DNS **A record must already point to your public IP**, and **port 80 must reach
the server** (router port-forward) before you run the script, because Let's Encrypt checks over HTTP.

---

## Production install: manual steps

These are the same steps `install.sh` performs, if you prefer to do it by hand. Run as root.
Replace `call.example.com`, `203.0.113.7` (public IP) and `192.168.1.50` (VM LAN IP).

### 1. Packages

```bash
apt-get update
apt-get install -y --no-install-recommends ca-certificates curl gnupg openssl iproute2 rsync \
  nginx coturn ufw sqlite3 certbot build-essential python3
```

### 2. Node.js 20 and PM2

```bash
install -d -m 0755 /etc/apt/keyrings
curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg
echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_20.x nodistro main" > /etc/apt/sources.list.d/nodesource.list
printf 'Package: nodejs\nPin: origin deb.nodesource.com\nPin-Priority: 600\n' > /etc/apt/preferences.d/nodesource
apt-get update && apt-get install -y nodejs
npm install -g pm2
```

### 3. App user, files and `.env`

```bash
useradd --system --create-home --home-dir /var/lib/webcall --shell /usr/sbin/nologin webcall
rsync -a --exclude node_modules --exclude data --exclude .env ./ /opt/webcall/
chown -R root:root /opt/webcall
install -d -m 0750 -o webcall -g webcall /opt/webcall/data
cd /opt/webcall && npm ci --omit=dev
cp .env.example .env
sed -i "s|^JWT_SECRET=.*|JWT_SECRET=$(openssl rand -hex 32)|; s|^TURN_SECRET=.*|TURN_SECRET=$(openssl rand -hex 32)|" .env
nano .env        # set ALLOWED_ORIGINS=https://call.example.com and TURN_HOST=call.example.com
chown root:webcall .env && chmod 0640 .env
```

### 4. Firewall (ufw)

Allow SSH **before** enabling ufw, or you lock yourself out.

```bash
ufw allow 22/tcp
ufw allow 80/tcp
ufw allow 443/tcp
ufw allow 3478/udp
ufw allow 3478/tcp
ufw allow 5349/tcp
ufw allow 5349/udp
ufw allow 49152:65535/udp
ufw --force enable
```

### 5. Certificate

Let's Encrypt (webroot; a temporary port-80 site must serve `/.well-known/acme-challenge/` from
`/var/www/letsencrypt`):

```bash
mkdir -p /var/www/letsencrypt
certbot certonly --webroot -w /var/www/letsencrypt -d call.example.com --email you@example.com --agree-tos --no-eff-email
```

Or self-signed, for LAN testing:

```bash
mkdir -p /etc/ssl/webcall
openssl req -x509 -newkey rsa:2048 -sha256 -days 825 -nodes \
  -keyout /etc/ssl/webcall/privkey.pem -out /etc/ssl/webcall/fullchain.pem \
  -subj "/CN=192.168.1.50" -addext "subjectAltName=IP:192.168.1.50,DNS:localhost"
```

### 6. Nginx

Copy `deploy/nginx-webcall.conf.template` to `/etc/nginx/sites-available/webcall` and replace the
`__PLACEHOLDERS__`. The parts that matter for WebSockets:

```nginx
map $http_upgrade $webcall_connection_upgrade { default upgrade; '' close; }
...
location = /ws {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;                    # required for the WS handshake
    proxy_set_header Connection $webcall_connection_upgrade;   # required for the WS handshake
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_read_timeout 1h;                                     # do not cut idle sockets
}
```

`getUserMedia` (microphone) and `getDisplayMedia` (screen) only work in a **secure context**:
`https://` or `http://localhost`. Over plain HTTP from another device, the app shows a red banner
and disables calling.

On nginx ≥ 1.25.1 (Debian 13) use `http2 on;`; on 1.22 (Debian 12) use `listen 443 ssl http2;`.

```bash
ln -sf /etc/nginx/sites-available/webcall /etc/nginx/sites-enabled/webcall
rm -f /etc/nginx/sites-enabled/default
nginx -t && systemctl reload nginx
```

### 7. coturn

Copy `deploy/turnserver.conf.template` to `/etc/turnserver.conf` and fill in:

```ini
use-auth-secret
static-auth-secret=<same value as TURN_SECRET in /opt/webcall/.env>
realm=call.example.com
external-ip=203.0.113.7/192.168.1.50     # behind NAT: public/private.  On a VPS: external-ip=<public IP>
relay-ip=192.168.1.50
min-port=49152
max-port=65535
cert=/etc/coturn/certs/fullchain.pem
pkey=/etc/coturn/certs/privkey.pem
# ...plus the denied-peer-ip block from the template
```

**Debian detail, certificate permissions:** coturn runs as the user `turnserver`, which cannot read
`/etc/letsencrypt/live/…` (root only, private key 0600). Do not loosen the permissions of the whole
Let's Encrypt tree. Copy the certificate to a coturn-owned folder, and let a certbot **deploy hook**
repeat that after every renewal:

```bash
sed 's/__DOMAIN__/call.example.com/' deploy/coturn-certbot-hook.sh > /etc/letsencrypt/renewal-hooks/deploy/webcall-coturn.sh
chmod 0755 /etc/letsencrypt/renewal-hooks/deploy/webcall-coturn.sh
/etc/letsencrypt/renewal-hooks/deploy/webcall-coturn.sh      # run once now
certbot renew --dry-run                                     # checks that renewals will work
```

Then:

```bash
chown root:turnserver /etc/turnserver.conf && chmod 0640 /etc/turnserver.conf   # it contains the secret
sed -i 's/^#\?TURNSERVER_ENABLED=.*/TURNSERVER_ENABLED=1/' /etc/default/coturn
systemctl enable coturn && systemctl restart coturn
journalctl -u coturn -n 50 --no-pager
```

### 8. Start with PM2 and enable at boot

```bash
cd / && runuser -u webcall -- env HOME=/var/lib/webcall PM2_HOME=/var/lib/webcall/.pm2 pm2 start /opt/webcall/ecosystem.config.js
runuser -u webcall -- env HOME=/var/lib/webcall PM2_HOME=/var/lib/webcall/.pm2 pm2 save
pm2 startup systemd -u webcall --hp /var/lib/webcall      # creates and enables pm2-webcall.service
```

---

## VirtualBox and home-network notes

**Bridged networking.** In VirtualBox: *Settings → Network → Adapter 1 → Attached to: Bridged
Adapter*, and pick the host's active network card (wired is more reliable than Wi-Fi bridging). The VM
then gets its own LAN IP from your router, like any other device. Give it a **DHCP reservation**
(fixed IP) in the router, so port forwards and `external-ip` stay valid.

**Router port forwarding** to the VM's LAN IP (for example 192.168.1.50):

| Protocol | Ports | Purpose |
|---|---|---|
| TCP | 80 | Let's Encrypt validation, redirect to HTTPS |
| TCP | 443 | Website and WebSocket signaling |
| UDP + TCP | 3478 | STUN/TURN |
| TCP (+UDP) | 5349 | TURN over TLS (DTLS) |
| UDP | 49152–65535 | TURN relay ports (can be narrowed, see below) |

If your router dislikes a 16k-port range, narrow it to, say, `49152-51151` in **both**
`/etc/turnserver.conf` (`min-port`/`max-port`) and the forward/ufw rule. Each relayed call uses about 2–4 ports.

**CGNAT warning.** Many ISPs (often mobile, fibre and cable) put you behind carrier-grade NAT. You then
have no public IPv4 of your own, and **port forwarding cannot work**. To check, compare the WAN IP in your
router's status page with what <https://api.ipify.org> shows. If they differ, or the WAN IP is in
`100.64.0.0/10`, you are behind CGNAT. Options: ask the ISP for a public IPv4 (sometimes free, sometimes
paid), or run the whole stack on a small VPS (recommended; see below). Tunnels such as Cloudflare
Tunnel do not help, because TURN needs raw UDP.

**Dynamic DNS.** Home IPs change. Use a DDNS name (DuckDNS, No-IP, dynv6, your registrar's API, or the
DDNS client built into many routers) as your domain; Let's Encrypt works fine with it. coturn also embeds
the public IP (`external-ip`), so keep that in sync too:

```bash
install -m 0755 /opt/webcall/deploy/update-public-ip.sh /usr/local/sbin/webcall-update-ip
echo '*/5 * * * * root /usr/local/sbin/webcall-update-ip' > /etc/cron.d/webcall-update-ip
```

**NAT loopback (hairpin).** If phones on your **own** Wi-Fi cannot open `https://call.example.com` while
devices outside can, your router lacks NAT loopback. Fix it with local DNS: a router DNS override, a
Pi-hole entry, or `/etc/hosts` mapping the domain to `192.168.1.50`.

---

## Bandwidth: estimating TURN usage

Most calls connect **directly** (the indicator shows *Direct*) and cost your server nothing. TURN is
used only when both sides cannot reach each other directly: symmetric NAT, mobile carrier NAT, corporate
firewalls. That is typically 10–25 % of calls, more when many users are on mobile data.

For a **relayed** call, every media stream enters the server once and leaves once. So server traffic
equals the sum of both directions' bitrates, both **in and out**.

| What is flowing | Approx. bitrate (incl. packet overhead) | Server traffic per hour (in + out) |
|---|---|---|
| Voice only (Opus, both directions) | 2 × ~50 kbit/s = 0.1 Mbit/s | ~45 MB in + 45 MB out ≈ **90 MB/h** |
| Voice + screen, "Text and slides" (1.5 Mbit/s cap) | ~1.6 Mbit/s | ~0.7 GB in + 0.7 GB out ≈ **1.4 GB/h** |
| Voice + screen, "Video and motion" (2.5 Mbit/s cap) | ~2.6 Mbit/s | ~1.2 GB in + 1.2 GB out ≈ **2.3 GB/h** |
| + tab/system audio | +~0.13 Mbit/s | +~60 MB/h each way |

Rule of thumb: **GB per hour per direction ≈ Mbit/s × 0.45**.

Example month: 200 hours of calls, 20 % relayed, half of them with screen sharing (detail profile):
`200 h × 20 % = 40 relayed hours → 20 h × 0.09 GB + 20 h × 1.4 GB ≈ 30 GB` of total server traffic.

**Upload capacity** matters more than volume on a home line. Each relayed screen share needs its
full bitrate of *upload* from your server. With 10 Mbit/s upload you can relay about three
simultaneous screen shares (keep headroom). Voice-only relays are negligible (0.05 Mbit/s each).
To hard-cap a single session, uncomment `max-bps` in `/etc/turnserver.conf`
(bytes per second per direction; 500000 ≈ 4 Mbit/s).

Static text and slides are often far below the cap: the encoder only sends changes.

---

## Test checklist

Do these with **two devices on different networks**. For example, a laptop on home Wi-Fi and a
phone on mobile data (Wi-Fi off), or a friend's computer.

1. **Health**
   - `curl -k https://call.example.com/healthz` → `{"ok":true}`
   - `systemctl status coturn nginx pm2-webcall` → all active
2. **Accounts and presence:** register two users; each sees the other in *Online* within a second.
3. **Voice call:** call, hear ringback; the callee sees the popup, hears the ringtone and gets a
   notification if the tab is in the background (click *Enable notifications* once). Accept and talk
   both ways. Check the timer and *Connected · Direct* or *Connected · Relay (TURN)*.
4. **Controls and errors:**
   - Mute shows "X is muted" to the other side.
   - Decline → the caller sees "declined".
   - No answer for 30 s → "did not answer" and a missed call for the callee.
   - A third user calling someone in a call → "is in another call".
   - Block the microphone in the browser → clear message.
   - Close one tab mid-call → the other sees "hung up" or "went offline".
   - Toggle Wi-Fi off/on for a few seconds mid-call → *Reconnecting…*, then back to *Connected*.
5. **TURN with the Trickle ICE page.** Log in, open `https://call.example.com/api/turn` and copy a
   `turn:` URL, `username` and `credential`. Paste them into
   <https://webrtc.github.io/samples/src/content/peerconnection/trickle-ice/> and click *Gather
   candidates*. You must see rows of type **`relay`** with your **public IP**. No relay rows means
   wrong secret, ports not forwarded, or a wrong `external-ip`. *"401"* errors mean the secret in
   `.env` and `/etc/turnserver.conf` differ, or the server clock is wrong (`timedatectl`).
6. **Force a relayed call:** in both browsers' DevTools console run
   `localStorage.setItem('webcall.forceRelay', '1')`, reload, call. The indicator must say
   **Relay (TURN)** and audio and screen sharing must work. Undo with
   `localStorage.removeItem('webcall.forceRelay')`.
7. **Screen sharing, from both sides:**
   - A shares a tab with *Text and slides*: B sees it large with "A's screen" and Fullscreen works;
     A sees the red banner with Mbps/fps.
   - While A shares, B clicks Share → "A is already sharing".
   - A stops via the **browser's own "Stop sharing" bar** → B's view closes.
   - B shares a window with *Video and motion* → A sees it. B stops with the banner button.
   - Start and stop several times in a row, from both sides.
   - On a phone, the Share button is disabled with an explanation, but the phone can watch a share.
   - Hang up while sharing → capture ends on the sharer (the browser's sharing indicator disappears).
8. **System/tab audio (Chrome/Edge):** tick *Also share audio*, choose a tab playing a video and turn on
   *Share tab audio* in the picker. B hears the video **and** A's voice. Mute A's mic: the video
   sound continues. (Entire-screen system audio is available on Windows and ChromeOS; on macOS and
   Linux Chrome offers tab audio.)
9. **History:** both users see the calls with answered/missed/declined, the durations, and a
   *Screen shared* tag on calls that had a share.
10. **Reboot test:** `reboot`, then confirm the site, PM2 and coturn come back by themselves.

---

## Logs and troubleshooting

```bash
# App logs (PM2 runs as the 'webcall' user)
runuser -u webcall -- env PM2_HOME=/var/lib/webcall/.pm2 pm2 logs webcall
runuser -u webcall -- env PM2_HOME=/var/lib/webcall/.pm2 pm2 status
runuser -u webcall -- env PM2_HOME=/var/lib/webcall/.pm2 pm2 restart webcall

# coturn
journalctl -u coturn -f
# Nginx
tail -f /var/log/nginx/error.log /var/log/nginx/access.log
# Firewall
ufw status verbose
# Is coturn listening?
ss -lunpt | grep -E '3478|5349'
```

Tip: add `alias wpm2='runuser -u webcall -- env PM2_HOME=/var/lib/webcall/.pm2 pm2'` to root's `~/.bashrc`.

In the browser, open `chrome://webrtc-internals` (Chrome/Edge) or `about:webrtc` (Firefox) during a
call to see candidates, the selected pair, bitrates and frame rates.

| Symptom | Likely cause |
|---|---|
| Red "not served over HTTPS" banner | Site opened via `http://` from another device; use `https://` |
| Login works, header stays "Reconnecting…" | `ALLOWED_ORIGINS` does not match the address in the browser bar exactly (scheme + host + port), or Nginx lacks the `Upgrade`/`Connection` headers |
| Call rings, then "Could not set up the audio connection" | Neither direct nor relay works: check the TURN test above, the port forwards and `external-ip` |
| Works on the LAN, fails from outside | Port forwards missing, CGNAT, or `external-ip` not set |
| Relay works only in one direction | UDP range 49152–65535 not forwarded or not allowed by ufw |
| Remote screen stays "Waiting for the shared screen…" | Very low bandwidth; check `chrome://webrtc-internals` on both sides |
| "Microphone access was blocked" | Allow it via the lock/tune icon in the address bar, then retry |

---

## Updating, backup, moving to a VPS

**Update** after changing code: copy the new project folder to the server and re-run the
installer. It keeps `.env` (secrets) and `data/` (users, history), redeploys and reloads PM2:

```bash
sudo ./install.sh --yes --domain call.example.com --email you@example.com
```

**Backup** (safe while running, thanks to SQLite's online backup):

```bash
sqlite3 /opt/webcall/data/webcall.db ".backup '/root/webcall-$(date +%F).db'"
cp /opt/webcall/.env /root/webcall.env.backup
```

**Move to a VPS:**
1. Run `install.sh --domain …` on the VPS.
2. Stop the app there: `runuser -u webcall -- env PM2_HOME=/var/lib/webcall/.pm2 pm2 stop webcall`.
3. Copy the backup database to `/opt/webcall/data/webcall.db` (owner `webcall`). Copy the old
   `JWT_SECRET` into the new `.env` if you want existing logins to stay valid.
4. Start the app again and point the DNS A record to the VPS.

On a VPS the public IP is usually on the interface itself, so the installer writes
`external-ip=<public IP>` without a mapping, and no router or CGNAT issues apply.

---

## Configuration reference

All settings live in `/opt/webcall/.env`; see `.env.example` for comments. Restart after changes:
`runuser -u webcall -- env PM2_HOME=/var/lib/webcall/.pm2 pm2 restart webcall --update-env`.

| Variable | Default | Meaning |
|---|---|---|
| `NODE_ENV` | `production` | `production` requires real secrets and Secure cookies |
| `HOST`, `PORT` | `127.0.0.1`, `3000` | Where Node listens (behind Nginx) |
| `TRUST_PROXY` | `loopback` | Which proxy may set `X-Forwarded-For` |
| `ALLOWED_ORIGINS` | – | Comma-separated exact origins, e.g. `https://call.example.com` |
| `JWT_SECRET` | – | ≥ 32 random characters |
| `SESSION_HOURS` | `12` | Login lifetime |
| `COOKIE_SECURE` | `true` in production | Secure flag and `__Host-` cookie name |
| `DB_PATH` | `data/webcall.db` | SQLite file |
| `BCRYPT_ROUNDS` | `12` | Password hashing cost |
| `CALL_TIMEOUT_SECONDS` | `30` | No-answer timeout |
| `RECONNECT_GRACE_SECONDS` | `15` | How long a disconnected user's call is kept |
| `TURN_HOST` | – | coturn host for browsers; empty disables TURN |
| `TURN_SECRET` | – | Must equal `static-auth-secret` in `/etc/turnserver.conf` |
| `TURN_TTL_SECONDS` | `14400` | Credential lifetime (refreshed before each call and ICE restart) |
| `TURN_PORT`, `TURN_TLS_PORT` | `3478`, `5349` | coturn ports |
| `TURN_ENABLE_TLS` | `true` | Offer `turns:`; set `false` with self-signed certificates |

Screen-share bitrate and frame-rate profiles are in `public/js/call.js` (`SCREEN_PROFILES`).

### Browser support

| | Voice | Share screen | Share tab/system audio | Watch a share |
|---|---|---|---|---|
| Chrome / Edge / Brave / Opera (desktop) | ✓ | ✓ | ✓ | ✓ |
| Firefox (desktop) | ✓ | ✓ | – | ✓ |
| Safari 15.4+ (macOS) | ✓ | ✓ | – | ✓ |
| Mobile browsers (Android, iOS/iPadOS) | ✓ | – (button disabled with explanation) | – | ✓ |
