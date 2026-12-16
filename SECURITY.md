# Security

## Reporting a vulnerability
Please use GitHub's **private vulnerability reporting** (the "Report a vulnerability" button under this repository's Security tab). Do not open a public issue for security problems. Expect an acknowledgement within a few days; this is a hobby project maintained on a best-effort basis.

## Trust model
- There are no accounts. A session is a short-lived room code shared by scanning a QR code or typing it.
- The signaling Worker relays only the WebRTC handshake (SDP/ICE) and presence messages between the two peers in a room. It does not see or store content, and rooms are held in memory, expiring after inactivity.
- All content (text, links, files, voice notes) travels directly between the two browsers over an encrypted WebRTC data channel. If a TURN relay is used, it forwards encrypted traffic only.
- Anyone who learns a live room code can attempt to join it; a room holds two peers, so the first two to connect win. Treat the QR code/room code like a short-lived secret and do not share it publicly.
- Peers trust each other: content received from the other device (including links and text) is untrusted input and is rendered defensively, but you should only pair with devices you control or people you trust.
- The link-preview endpoint fetches third-party URLs server-side and is SSRF-hardened and rate-limited.

## Out of scope
Denial of service via volume, social engineering, and issues in third-party services you deploy to.
