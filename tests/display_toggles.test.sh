#!/bin/bash
################################################################################
# tests/display_toggles.test.sh - the on/off toggles in menus/display.sh must
# survive a save and a reload.
#
# Regression test for a bug where the default-on toggles were read back with
# jq's `.x // true`: `//` also replaces a saved `false`, so switching a button
# off was saved correctly but read back as ON, and the next save of any
# setting wrote it back on.
#
# Runs in a scratch directory with stub `sudo`/`chown` and a stub "kiosk user
# exists" check, so it needs no root and cannot touch a real kiosk.
#
#   bash tests/display_toggles.test.sh
################################################################################
set -u

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT

PASS=0 FAIL=0
ok()  { PASS=$((PASS + 1)); echo "  ok   - $1"; }
bad() { FAIL=$((FAIL + 1)); echo "  FAIL - $1"; }
expect() { # expect "description" actual wanted
    if [[ "$2" == "$3" ]]; then ok "$1"; else bad "$1 (got '$2', wanted '$3')"; fi
}

mkdir -p "$T/bin"
cat > "$T/bin/sudo" << 'EOF'
#!/bin/bash
# Stub sudo: drop "-u USER" and run the command as-is.
if [[ "$1" == "-u" ]]; then shift 2; fi
exec "$@"
EOF
printf '#!/bin/bash\nexit 0\n' > "$T/bin/chown"
chmod +x "$T/bin/sudo" "$T/bin/chown"
export PATH="$T/bin:$PATH"

export KIOSK_USER=kiosk KIOSK_DIR="$T/app" CONFIG_PATH="$T/app/config.json"
mkdir -p "$KIOSK_DIR"

# shellcheck disable=SC1091
source "$REPO/lib/menu.sh" >/dev/null 2>&1
source "$REPO/lib/config.sh"
source "$REPO/menus/display.sh"
kiosk_user_exists() { return 0; }
is_service_active() { return 1; }     # no "reload the kiosk now?" prompt

fresh() {
    echo '{"tabs":[{"url":"https://example.com","duration":0,"name":"x"}],"untouchedKey":"keep"}' > "$CONFIG_PATH"
    load_existing_config
}
saved() { jq -r ".$1" "$CONFIG_PATH"; }

# name | toggle action | config key | shell variable
TOGGLES=(
    "pause button|action_toggle_pause_button|enablePauseButton|ENABLE_PAUSE_BUTTON"
    "keyboard button|action_toggle_keyboard_button|enableKeyboardButton|ENABLE_KEYBOARD_BUTTON"
    "navigation button|action_toggle_nav_button|enableNavButton|ENABLE_NAV_BUTTON"
    "scanner assist|action_toggle_scan_assist|enableScanAssist|ENABLE_SCAN_ASSIST"
)

for row in "${TOGGLES[@]}"; do
    IFS='|' read -r name action key var <<< "$row"
    echo "== $name"
    fresh
    expect "$name: on by default" "${!var}" "true"

    "$action" >/dev/null 2>&1
    expect "$name: off is saved" "$(saved "$key")" "false"
    printf -v "$var" '%s' "unset"; load_existing_config
    expect "$name: still off after a reload" "${!var}" "false"

    # An unrelated save must not turn it back on (the original symptom).
    action_toggle_history_buttons >/dev/null 2>&1
    expect "$name: still off after saving another setting" "$(saved "$key")" "false"

    printf -v "$var" '%s' "unset"; load_existing_config
    "$action" >/dev/null 2>&1
    expect "$name: back on is saved" "$(saved "$key")" "true"
    expect "$name: other settings are preserved" "$(saved untouchedKey)" "keep"
done

echo
echo "$PASS passed, $FAIL failed"
[[ $FAIL -eq 0 ]]
