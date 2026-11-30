# Blackglass PocketPad

This repository hosts only the static, zero-install PocketPad controller page.
It does not contain the Blackglass launcher, game library, owner settings, PIN,
or personal account information.

Blackglass places the private pairing address and one-time token in the URL
fragment. Browsers do not send fragments to GitHub Pages. After the owner taps
**Connect controller**, the page exchanges a WebRTC offer with the Blackglass PC
through a short-lived local pairing window; controller reports then travel
directly over the local network.

The controller supports touch, four-player slot assignment, precision motion
steering, guided calibration, left-handed mirroring and per-game tuning.
