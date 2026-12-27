#!/bin/bash
# The browser's own Mac: a headless macOS VM (Tart) that runs Safari Technology Preview for the bot. Nothing shows on the
# host: no window, no Dock icon, no focus changes. `service` keeps it on around the clock as a LaunchAgent of its own;
# without it the bot calls up and down around each job.
# Usage: vm.sh create | conf | service | up | down | restart | relay | ssh [cmd] | provision <Preview.app> <preview-window>
set -euo pipefail
state="${MAC_BOT_STATE:-$HOME/Library/Application Support/ElonMuskBot}"
vm=elon-browser
image=ghcr.io/cirruslabs/macos-golden-gate-base:latest
tart="$state/vm/tart.app/Contents/MacOS/tart"
key="$state/vm/id_ed25519"
conf="$state/vm/ssh_config"
port=4022
sock="${TART_HOME:-$HOME/.tart}/vms/$vm/vsock-$port.sock"
export TART_NO_AUTO_PRUNE=1
agent=com.agenticai.elonmusk.vm
job="gui/$(id -u)/$agent"
plist="$HOME/Library/LaunchAgents/$agent.plist"
run_vm=("$tart" run --no-graphics --no-audio --no-clipboard --net-host --vsock-socket "$port" "$vm")
managed() { launchctl print "$job" >/dev/null 2>&1; }
# Read the list first: with pipefail, grep -q quitting early made this say no while the VM was up.
running() { local all; all=$("$tart" list --format json); grep -A8 "\"$vm\"" <<<"$all" | grep '"Running" *: *true' >/dev/null; }
ready() { for _ in $(seq 1 "${1:-45}"); do ssh -F "$conf" "$vm" 'pgrep -xq Dock' 2>/dev/null && return 0; sleep 1; done; return 1; }

write_conf() {
  local dir="${TMPDIR:-/tmp}"
  umask 077
  cat > "$conf" <<CONF
Host $vm
  User admin
  IdentityFile "$key"
  IdentitiesOnly yes
  BatchMode yes
  StrictHostKeyChecking accept-new
  UserKnownHostsFile "$state/vm/known_hosts"
  HostKeyAlias $vm
  # Through a private socket (vsock-relay.c), not the network: macOS keeps background services off local network addresses.
  ProxyCommand /usr/bin/nc -U "$sock"
  ConnectTimeout 45
  ServerAliveInterval 10
  ServerAliveCountMax 3
  ControlMaster auto
  ControlPath ${dir%/}/elon-vm-%C
  ControlPersist 600
  LogLevel ERROR
CONF
}

case "${1:-}" in
  create)
    "$tart" list --quiet | grep -qx "$vm" || "$tart" clone "$image" "$vm"
    "$tart" set "$vm" --cpu 4 --memory 8192 --display 1440x900pt
    [ -f "$key" ] || ssh-keygen -q -t ed25519 -N '' -C elon-browser -f "$key"
    write_conf ;;
  conf) write_conf ;;
  serve) rm -f "${TMPDIR:-/tmp}"/elon-vm-*; exec "${run_vm[@]}" ;; # what the LaunchAgent runs
  service)
    # Its own job, so the VM outlives bot restarts and comes back by itself after a crash or a login.
    cat > "$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict>
<key>Label</key><string>$agent</string>
<key>ProgramArguments</key><array><string>/bin/bash</string><string>$state/vm/vm.sh</string><string>serve</string></array>
<key>EnvironmentVariables</key><dict><key>MAC_BOT_STATE</key><string>$state</string></dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>20</integer>
<key>ProcessType</key><string>Interactive</string>
<key>StandardOutPath</key><string>$state/vm/run.log</string><key>StandardErrorPath</key><string>$state/vm/run.log</string>
</dict></plist>
PLIST
    if managed; then launchctl bootout "$job" || true; sleep 2; fi
    if running; then "$tart" stop "$vm" --timeout 15 || true; fi
    launchctl bootstrap "gui/$(id -u)" "$plist"
    ready 90 ;;
  up)
    if managed; then launchctl kickstart "$job" 2>/dev/null || true
    elif ! running; then
      rm -f "${TMPDIR:-/tmp}"/elon-vm-*
      nohup "${run_vm[@]}" >"$state/vm/run.log" 2>&1 </dev/null &
      disown
    fi
    ready ;;
  restart)
    ssh -F "$conf" -O exit "$vm" 2>/dev/null || true
    if managed; then "$tart" stop "$vm" --timeout 15 2>/dev/null || true; launchctl kickstart -k "$job"; else "$0" down; "$0" up; fi
    ready 90 ;;
  down)
    if managed; then echo "The VM is an always-on service here: launchctl bootout $job stops it." >&2; exit 0; fi
    ssh -F "$conf" -O exit "$vm" 2>/dev/null || true
    "$tart" stop "$vm" --timeout 15 2>/dev/null || true ;;
  ssh) shift; exec ssh -F "$conf" "$vm" "$@" ;;
  relay)
    # First step on a new VM: tart's own channel is enough for these few kilobytes.
    "$tart" exec -i "$vm" /bin/sh -c 'cat > /tmp/vsock-relay.c' < "$(dirname "$0")/vsock-relay.c"
    "$tart" exec -i "$vm" /bin/sh -s <<GUEST
set -e
mkdir -p -m 700 ~admin/.ssh
grep -qxF "$(cat "$key.pub")" ~admin/.ssh/authorized_keys 2>/dev/null || echo "$(cat "$key.pub")" >> ~admin/.ssh/authorized_keys
clang -O2 -Wall -o /tmp/vsock-relay /tmp/vsock-relay.c
sudo install -m 755 /tmp/vsock-relay /usr/local/bin/vsock-relay
sudo tee /Library/LaunchDaemons/com.agenticai.vsock-relay.plist >/dev/null <<PLIST
<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict>
<key>Label</key><string>com.agenticai.vsock-relay</string><key>ProgramArguments</key><array><string>/usr/local/bin/vsock-relay</string><string>$port</string></array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ProcessType</key><string>Interactive</string></dict></plist>
PLIST
sudo launchctl bootout system/com.agenticai.vsock-relay 2>/dev/null || true
sudo launchctl bootstrap system /Library/LaunchDaemons/com.agenticai.vsock-relay.plist
GUEST
    ;;
  provision)
    app="$2"; tool="$3"
    tar -C "$(dirname "$app")" -cf - "$(basename "$app")" | ssh -F "$conf" "$vm" 'sudo rm -rf "/Applications/Safari Technology Preview.app"; sudo tar -C /Applications -xpf -'
    ssh -F "$conf" "$vm" 'cat > /tmp/pw && sudo install -m 755 /tmp/pw /usr/local/bin/preview-window && rm /tmp/pw' < "$tool"
    ssh -F "$conf" "$vm" 'codesign --verify --deep --strict "/Applications/Safari Technology Preview.app" && sudo "/Applications/Safari Technology Preview.app/Contents/MacOS/safaridriver" --enable
      # Key-only SSH: the image ships with a public default password.
      printf "PasswordAuthentication no\nKbdInteractiveAuthentication no\n" | sudo tee /etc/ssh/sshd_config.d/010-elon.conf >/dev/null
      sudo softwareupdate --schedule off >/dev/null 2>&1 || true
      defaults write com.apple.SafariTechnologyPreview AutoOpenSafeDownloads -bool false' ;;
  *) echo "usage: vm.sh create | conf | service | up | down | restart | relay | ssh [cmd] | provision <Preview.app> <preview-window>" >&2; exit 2 ;;
esac
