#!/bin/bash
cd "$(dirname "$0")"

# Find a usable local IP — try all en interfaces, skip loopback and /32 tethering addresses
IP=""
for iface in $(ifconfig -l); do
  CANDIDATE=$(ipconfig getifaddr "$iface" 2>/dev/null)
  if [ -z "$CANDIDATE" ]; then continue; fi
  if [ "$CANDIDATE" = "127.0.0.1" ]; then continue; fi
  # Skip /32 USB tethering addresses
  MASK=$(ifconfig "$iface" 2>/dev/null | awk '/inet /{print $4}')
  if [ "$MASK" = "0xffffffff" ]; then continue; fi
  IP="$CANDIDATE"
  break
done

clear
echo "╔══════════════════════════════════════════╗"
echo "║    BIOBUZZ 2026 — Scout Server           ║"
echo "╚══════════════════════════════════════════╝"
echo ""

if [ -z "$IP" ]; then
  echo "  ⚠  Could not find a network address tablets can reach."
  echo ""
  echo "  Make sure your Mac is joined to the hotspot WiFi"
  echo "  (not just connected via USB cable)."
  echo ""
  echo "  Current interfaces:"
  ifconfig -l | tr ' ' '\n' | while read i; do
    A=$(ipconfig getifaddr "$i" 2>/dev/null)
    [ -n "$A" ] && echo "    $i → $A"
  done
  echo ""
  read -p "Press Enter to close..."
  exit 1
fi

URL="http://$IP:8081/biobuzz.html"

echo "  ✅ Server is running!"
echo ""
echo "  On each tablet or phone:"
echo ""
echo "     $URL"
echo ""
echo "  Steps:"
echo "  1. Open Safari and go to the URL above"
echo "  2. Tap the Share button (box with arrow)"
echo "  3. Tap 'Add to Home Screen'"
echo "  4. Tap 'Add' — done!"
echo ""
echo "  The icon will appear on the home screen."
echo "  Press Ctrl+C to stop the server."
echo ""
echo "  (Running on port 8081 so this can run alongside the"
echo "   REBUILT 2026 scout server on port 8080 if needed.)"
echo ""
echo "──────────────────────────────────────────"

python3 -m http.server 8081
