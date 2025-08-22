# Draft Day — Quickstart (No-Keepers Edition)

This package is a **one-file, no-fuss draft helper** for Sleeper leagues **without keepers**.
It includes a friendly setup wizard—no coding required.

## What’s inside
- **Interactive setup**: `npm run setup` writes your `.env` automatically
- **Ready-to-run scripts**:
  - `npm run draft` — live recommendations during your Sleeper draft
  - `npm run convert:fpros` — convert FantasyPros CSV to our format
  - `npm run convert:fbg` — convert Footballguys CSV to our format
- Clean config (no keeper settings anywhere)

## 1) Install
```bash
npm install
```

## 2) Run the setup (1 minute)
```bash
npm run setup
```
The wizard will try to **autodetect** league settings from your Sleeper **league_id** (or **draft_id**).
If you don’t know it, open your league in the Sleeper app and copy the ID from the URL or league settings.

## 3) Add your rankings (optional, but recommended)
Place CSVs like `fantasypros.csv` and/or `footballguys.csv` next to this README.
Then run:
```bash
npm run convert:fpros
npm run convert:fbg
```
You can edit how sources are weighted in `.env` later.

## 4) Start drafting
```bash
npm run draft
```
You’ll see **on-the-clock suggestions**, clear roster needs, and tier breaks—just follow along.

---

### Tips
- This edition **ignores keepers entirely**—perfect for redraft leagues.
- If your league is **Superflex** or **TE premium**, the setup will ask and adjust automatically.
- Want to share with league-mates? Zip the folder and send it—they just run `npm i && npm run setup`.

**Have fun and good luck!** 🏈
# draft-day
