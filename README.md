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

The top edge stays clear of mobile browser controls and the utility dock lives
at the bottom. Swap exchanges complete hand blocks. Per-game Settings remember
Xbox or PlayStation-compatible output, Gamepad/Drive, handed layout and motion
mode. Drive motion is steering-only; the Redout-style Anti-grav model separates
steering, strafe and pitch across the two virtual sticks.

Hold the dot on an individual control pad, then drag to a clear space or drop
onto another pad to swap their places. Each game remembers separate Gamepad and
Drive gyro-on/gyro-off arrangements. Pads keep their normal size; swaps that
would overlap are rejected. Settings can reset the current arrangement.
Drive has no D-pad, and its two-axis touch stick hides when gyro is enabled.
