# Reverse Telephone

A zero-backend multiplayer party game: record a phrase, pass it along as **reversed audio**, let your friends imitate the backward nonsense, then reveal the full chain.

Built with **pure HTML, CSS, and vanilla JavaScript (ES Modules)** — no build step, no server, no dependencies to install.

## How it works

1. **Lobby** — One player creates a room and shares the 4-letter code (or the invite link).
2. **Turn 1** — The first player records a short phrase (max 5 seconds).
3. **Chain turns** — The next player hears that recording *reversed* (up to 3 replays) and tries to imitate it. Their imitation is then reversed and passed on.
4. **Reveal** — Everyone listens to the full chain, both normal and reversed, and plays the whole sequence from start to finish.

## Tech

- **Networking:** [Trystero](https://github.com/dmotz/trystero) (WebRTC) over the Nostr strategy (pinned CDN import) — peer-to-peer, no backend.
- **Audio:** Web Audio API (`MediaRecorder`, `AudioContext`, `OfflineAudioContext`) with downsampling to 16 kHz mono and 16-bit PCM WAV encoding for broad browser support (including iOS Safari).
- **Hosting:** Static files only. Works on GitHub Pages out of the box.

## Run locally

Because the game uses ES modules, serve the folder with any static file server (opening `index.html` directly as `file://` may block module loading in some browsers).

Examples:

```bash
# Python
python -m http.server 8000

# Node (npx)
npx serve .
```

Then open `http://localhost:8000`.

## Deploy to GitHub Pages (works out of the box)

1. Create a new GitHub repository (or use this folder's repo).
2. Push these files to the `main` branch (the repo root should contain `index.html`, `style.css`, `game.js`).
3. In GitHub: **Settings → Pages**.
4. Under **Build and deployment**:
   - **Source:** *Deploy from a branch*
   - **Branch:** `main` / `/ (root)`
5. Click **Save**. GitHub Pages will publish your site at:
   `https://<your-username>.github.io/<repo-name>/`

That's it — no build action needed.

## Notes

- Microphone access requires a secure context (`https://` or `localhost`). GitHub Pages serves over HTTPS, so it works out of the box.
- For the best cross-device experience, share the invite link (`?room=CODE`) so players can join in one tap.
- Audio is transferred peer-to-peer between browsers in small chunks. Keep turns short (5 seconds max) for snappy transfers.
