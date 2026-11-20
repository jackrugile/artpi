# Art Pi

Always-on web art display for a Raspberry Pi. Chromium stays in kiosk mode on one GitHub Pages URL; that page cycles a playlist of art every five minutes.

## Playlist

Edit `playlist.json` and push to `main`. The kiosk refetches the playlist on each cycle, so new URLs show up without restarting the Pi.

```json
{
  "intervalSeconds": 300,
  "items": [
    {
      "url": "https://cdpn.io/pen/debug/bNqEPxE/4c80cfa9cede88965f45f7d5cd0a17f6",
      "title": "example"
    }
  ]
}
```

Set `durationSeconds` on an item to override the default interval for that piece. A playlist with a single item stays on that URL; the interval is ignored.

**Iframe caveat:** the cycler loads each URL in a fullscreen iframe. Sites that send `X-Frame-Options` or a strict `frame-ancestors` CSP will not display. CodePen debug URLs usually work.

## Preview locally

```bash
npm run preview
```

To show that local preview on the Pi without deploying, pipe it over SSH:

```bash
npm run pi:dev
```

That starts one dev server on `http://127.0.0.1:4173` and opens it on this PC. The same port is reverse-tunneled to the Pi, and Chromium there loads `http://127.0.0.1:4173`. Leave the session open. Saving `index.html`, CSS, or JS reloads both browsers. `npm run pi:kiosk` is separate and points the display back at GitHub Pages. When you are done:

```bash
npm run pi:kiosk
```

That points the display back at GitHub Pages.

## GitHub Pages

The site deploys from `main` via `.github/workflows/deploy.yml`.

One-time repo setup: **Settings → Pages → Source → GitHub Actions**. After the first successful run the display URL is:

`https://jackrugile.github.io/artpi/`

## Raspberry Pi setup (once)

On the Pi, hide the pointer (Wayland/labwc ignores `unclutter` alone). From this repo on your Mac:

```bash
npm run pi:setup-cursor
```

That copies `pi/kiosk.sh`, installs `unclutter` and `wtype`, and adds a labwc hide-cursor bind. Then restart the display:

```bash
npm run pi:kiosk
```

From this repo on your Mac, you can also copy just the launch script:

```bash
scp pi/kiosk.sh jackrugile@artpi.local:~/artpi-kiosk.sh
ssh jackrugile@artpi.local 'chmod +x ~/artpi-kiosk.sh'
```

Optional autostart after login (Raspberry Pi OS desktop). Create `~/.config/autostart/artpi-kiosk.desktop` on the Pi:

```ini
[Desktop Entry]
Type=Application
Name=Art Pi Kiosk
Exec=/home/jackrugile/artpi-kiosk.sh
X-GNOME-Autostart-enabled=true
```

Then start it:

```bash
npm run pi:kiosk
```

## Pi commands

Run from your Mac. All SSH to `jackrugile@artpi.local`.

| Command | What it does |
| --- | --- |
| `npm run pi:ssh` | Interactive shell |
| `npm run pi:setup-cursor` | Install cursor-hide tools and labwc bind |
| `npm run pi:dev` | Serve locally and show it on the Pi |
| `npm run pi:kiosk` | Kill existing Chromium, start kiosk (Pages) |
| `npm run pi:stop` | Stop Chromium |
| `npm run pi:status` | Hostname, uptime, Chromium process |
| `npm run pi:reboot` | Reboot the Pi |
| `npm run pi:shutdown` | Halt the Pi (wait for the LED to go dark, then unplug) |

`pi:reboot` and `pi:shutdown` prompt for a sudo password unless the Pi user can run those without one.
