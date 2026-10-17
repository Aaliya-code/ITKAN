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
echo "  MAIN URL — use this one, anywhere there's internet:"
echo ""
echo "     https://aaliya-code.github.io/ITKAN/biobuzz.html"
echo ""
echo "  Works on any phone with no setup on this Mac at all, and QR codes"
echo "  scanned from any device always open this same URL. Everything below"
echo "  is this folder's LOCAL server — only needed for practice on a"
echo "  school WiFi network with no internet, not for competitions (FTC"
echo "  rule E301 bans hotspots anyway — install the app from the URL"
echo "  above on every device before an event)."
echo ""
echo "──────────────────────────────────────────"
echo ""

if [ -z "$IP" ]; then
  echo "  ⚠  Could not find a network address tablets can reach."
  echo ""
  echo "  At competitions, do NOT run a hotspot (FTC rule E301). Install"
  echo "  the app on every device before the event — it works offline"
  echo "  there, and data moves to the lead by QR."
  echo ""
  echo "  This server is only for practice/off-season WiFi, where your"
  echo "  Mac needs to be joined to the same network as the tablets"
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
BONJOUR_NAME=$(scutil --get LocalHostName 2>/dev/null)
BONJOUR_URL=""
if [ -n "$BONJOUR_NAME" ]; then
  BONJOUR_URL="http://$BONJOUR_NAME.local:8081/biobuzz.html"
fi

echo "  ✅ Local practice server is running!"
echo ""
if [ -n "$BONJOUR_URL" ]; then
  echo "  USE THIS URL on each tablet or phone:"
  echo ""
  echo "     $BONJOUR_URL"
  echo ""
  echo "  Each tablet's saved scouting data is tied to the exact URL it was"
  echo "  loaded from. The IP address above ($IP) can change when the Mac"
  echo "  joins a different network, but the .local name stays the same —"
  echo "  use it so tablets don't lose access to their data between events."
  echo ""
  echo "  (IP-based URL still works if .local doesn't resolve on a tablet:"
  echo "   $URL )"
else
  echo "  On each tablet or phone:"
  echo ""
  echo "     $URL"
fi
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
echo "  QR SYNC: the hosted URL at the top of this message always gets"
echo "  camera access for the in-app scanner (Export > Scan QR), since it's"
echo "  https. The local practice URLs above do NOT, unless opened as"
echo "  http://localhost:8081/biobuzz.html on this exact Mac. No scanner?"
echo "  Scan with the phone's own Camera app instead — it opens the app"
echo "  and imports automatically, no camera permission needed either way."
echo ""
echo "  (Running on port 8081 so this can run alongside the"
echo "   REBUILT 2026 scout server on port 8080 if needed.)"
echo ""
echo "──────────────────────────────────────────"

python3 -m http.server 8081
