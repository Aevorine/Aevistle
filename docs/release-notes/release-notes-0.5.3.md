# Aevistle 0.5.3

## Automatic updates, on by default

- Aevistle checks GitHub at launch and once a day. When a newer release exists,
  it downloads the installer or APK in the background.
- Installation still asks first. The app never closes, restarts or replaces
  itself while you are using it.
- **Settings → Updates** has an **Automatic updates** switch, on by default.
  Turning it off stops the startup check, the daily check and the background
  download. Manual **Check for updates** keeps working.
- The choice is stored in settings and survives a restart. Desktop and Android
  share it. The browser preview says plainly that it cannot check for updates.

## Interface

- Warm-paper visual refresh with grouped sidebar navigation, an ink primary
  action, and hairline surfaces.
- Desktop Home is now a dashboard: greeting, today's send figures, every
  destination as a compact card, and the next sends beside them.
- Desktop Settings uses a left index rail beside the cards instead of a
  two-line strip of twenty chips.
- Fixed the 360dp Settings identity card truncating “No mail account yet”.
- README screenshots rebuilt against the current interface in English and
  Chinese.

## Reliability and security

- Dependency advisories cleared at the high threshold: `npm audit` is clean at
  `high`, and `electron-builder --dir` was run with the upgraded `tar` to prove
  packaging still works.
- CI is green on Node 22 and 24, including the layout, tap-target, contrast,
  inbox-scale and signing probes.
- Browser-preview update errors are localized instead of surfacing an English
  network line inside a Chinese card.

Only 0.5.3 and 0.5.2 are retained. Check `SHA256SUMS.txt` and its detached GPG
signature before installation; desktop updates also verify the Ed25519 update
manifest. Private signing keys and mailbox data are excluded from the release.
