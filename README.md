# Blackglass PocketPad

This repository hosts only the static, zero-install PocketPad controller page.
It does not contain the Blackglass launcher, game library, owner settings, PIN,
or personal account information.

Blackglass places the private pairing address and one-time token in the URL
fragment. Browsers do not send fragments to GitHub Pages. After the owner taps
**Connect controller**, the page exchanges a WebRTC offer with the Blackglass PC
through a short-lived local pairing window; controller reports then travel
directly over the local network.

The controller opens in a minimal PS5-style Gamepad layout. An optional Drive
toggle provides a two-thumb layout with swappable steering side, large brake and
accelerator pads, and accelerator-slide shortcuts for per-game Boost and
Handbrake mappings. Drive is suggested for recognised car games but never
enabled without the player's choice; that choice is remembered for the title.
Both steering surfaces use their full rectangular touch panels, gyro remains
optional, and up to four phones receive independent player slots. Control edges
travel over the direct channel immediately; stale intermediate motion is
coalesced instead of queued.
