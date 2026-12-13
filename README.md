# BeautyReborn

A small web app for running a privately owned skin care studio: clients, inventory,
treatments performed, gift cards, and the books.

All data lives in a single SQLite file you can copy, back up, or move at will.
Nothing is sent anywhere.

By default it listens on `127.0.0.1` only, so on your own computer it needs no
login and no setup. In that mode it only answers at `localhost` or `127.0.0.1`,
so a website you visit cannot reach it under another name. Point it at the network (`BR_HOST=0.0.0.0`, or run the
container) and a password becomes mandatory — see
[Running on TrueNAS SCALE](#running-on-truenas-scale).

## Getting started

```bash
npm install
npm start
```

Then open **http://127.0.0.1:4000**.

Want to look around with realistic numbers first?

```bash
npm run seed       # loads ~5 months of demo clients, visits, stock and expenses
```

`seed` refuses to run if the database already has clients, so it cannot clobber
real records. To start over for real, delete the `data/` folder.

### First things to set up

1. **Setup → New service type** — add the treatments you offer with their standard
   prices. Logging a visit then becomes two clicks. Each service can also have its
   *usual products*, such as 12 ml of peel solution and 5 ml of cleanser, which
   picking the service fills in on a visit. You don't have to set them up front:
   the first time you log products for a service, the form offers to save them
   as its usual ones, and offers to update them when a visit uses different
   amounts.
2. **Inventory → New product** — add what you stock, the way it comes and the
   way you use it: a cream in 500 ml bottles used by the ml is *bottle*, *500*,
   *ml*; sheet masks in boxes of 10 are *box*, *10*, *piece*; something used or
   sold whole is *tube*, *1*, *tube*. Cost, *retail price* and *reorder level*
   are per pack. Leave the retail price at 0 for back-bar-only product.
   Receiving and selling are in whole packs, use in treatments is in ml or
   pieces, and stock reads as full packs plus the open one: "2 bottles + 380 ml".
   *Count* takes a shelf count the same way. Each delivery updates the cost to
   the average of what you have paid.
   When a delivery arrives, use **Inventory → Receive an order** to enter the
   whole receipt at once: one line per product (type a new name to add the
   product there and then), lines not for stock such as spatulas become
   expenses, and discount, tax and shipping are spread over the lines by price,
   so every product's cost includes its share. The form checks the lines
   against the receipt total, and you can attach photos or a PDF of the
   receipt. Editing or deleting the order later updates the stock, costs and
   expenses to match. With receipt reading set up, adding a photo fills the
   order in for you to check.
3. **Clients → New client** — or add them as you go.

If you sell packages, set a *package price* on each service in step 1 — that's the
rate a pre-paid client is charged. See
[Pre-paid accounts and package pricing](#pre-paid-accounts-and-package-pricing).

## What it does

| Page | What lives there |
|---|---|
| **Dashboard** | Month-to-date revenue and net income, what was collected today, what needs reordering, gift cards expiring soon, clients you have not seen in 90 days |
| **Clients** | Contact details, skin type, allergies, notes, plus each client's full visit history, pre-paid balance, gift cards and retail purchases |
| **Services** | Every treatment: date, client, service, rate, price, gratuity, payment method, gift card or pre-paid credit applied, product consumed, notes |
| **Supplier orders** | Each receipt as entered, with its lines, discount, tax, shipping, total and photos (on the Inventory page) |
| **Inventory** | Products bought in packs and used in ml or pieces, with live stock on hand as full packs plus the open one, and the full movement ledger behind it (received, sold, used, counted, written off) |
| **Gift cards** | Issue, track, redeem, void. Shows the balance on every card and the total you still owe |
| **Pre-paid accounts** | Load funds onto a client's account, spend them at your package rate, refund what's left. Lives on each client's page |
| **Expenses** | Rent, utilities, insurance and the like, grouped by category |
| **Accounting** | The books on two bases, a month-by-month trend, and breakdowns by service, payment method, category and client |
| **Setup** | Your service menu, CSV exports, and a plain-language note on how the accounting works |

## How the accounting works

Two numbers matter and they are not the same, so both are reported side by side.

**Earned basis** is profitability — revenue is counted on the day the treatment
happened:

- Service price and gratuity are revenue on the service date. Gratuity is included
  in revenue because you are the one performing the work; it is also reported on its
  own line so you can see it separately.
- Retail sales are revenue when the product leaves the shelf.
- Product becomes a *cost* only when it is sold, used in a treatment, or written
  off — not when it is bought.
- Redeeming a gift card **is** revenue, even though no money changes hands that day.
  Apply it on the visit or, for a product, with *Paid with gift card* on the Sell
  form: the visit or sale carries the revenue and the card covers part of what the
  client owes. A redemption made on the Gift cards page itself, tied to neither, is
  counted as revenue on its own line.
- Spending pre-paid credit is revenue too, at the package price for that service.

**Cash basis** is what actually hit the bank:

- Selling a gift card is cash in, but not revenue yet — it sits as a liability until
  the card is used. The dashboard and the Gift cards page both show that outstanding
  balance.
- Loading pre-paid funds works identically: cash the day the client pays you, a
  liability until they use it. Refunding what's left is cash out.
- Buying inventory is cash out on the day you pay for it.
- Voiding a gift card that still has value on it asks what happened to that value.
  A refund is cash out on the day you void it. Anything not refunded lapses and
  is earned revenue that day, on its own line, capped at what was actually paid
  for the card, so a free or promotional card earns nothing by lapsing. Either way
  the card stops counting as a liability, and the original sale stays as cash in
  the month it was sold.

So a month with heavy gift-card sales looks great on cash and ordinary on earnings,
and the month those cards get redeemed looks the other way around. That is correct,
and it is why both statements are shown.

Stock on hand, gift card balances and pre-paid account balances are never stored as
a number that can drift — each is derived from its ledger of movements, so the
figure and its history can never disagree.

## Pre-paid accounts and package pricing

Clients can load money onto their account up front and then draw services from it
at a cheaper rate.

**Set the rates.** On **Setup → service menu**, each service has a *standard price*
and an optional *package price*. The package price is what a client pays when the
visit comes out of their pre-paid balance. Leave it at 0 and that service always
charges the standard price, even to a pre-paid client. A package price above the
standard price is refused.

**Load the funds.** On a client's page, **Load funds**. Record what they paid and
how. Top them up as often as you like; the account page shows every movement and
the running balance.

**Log the visit.** When you log a service for a client who has credit, the form
fills in *Paid from pre-paid credit* with as much of the price as their credit
covers, after any gift card. Lower or clear it to collect more on the day; the
form shows what is left to collect and asks only how it was paid. Credit can pay
for any service: one with no package price is simply charged its normal price.

For a service that has a package price, a client with credit is charged the
package price by default, and the credit drawn follows. Switch *Rate* back to
*Standard price* for a visit that should not get it; that choice holds until you
change the client or the service. Price and credit both stay editable. The package
option only appears when the client actually has credit.

**What it does to the books.** Loading funds is cash, not revenue — it's money you
owe the client in treatments, so it sits as a liability (shown on the dashboard and
on Accounting) until they use it. Each visit paid from credit earns the package
price on the day it happens. Accounting's *Standard versus package pricing* table
shows how many visits went at each rate and what each earned, so you can judge
whether the discount is paying for itself.

**Refunds and corrections.** *Refund* pays a balance back out and counts as cash
out. *Correct balance* fixes a mistake and asks you to say why. Neither can take an
account below zero, and credit already spent on a visit can only be undone by
editing or deleting that visit.

## Your data

Everything is in `data/beautyreborn.db`, plus any receipt photos in `data/receipts/`.
Nothing is sent anywhere, with one exception you choose to use: when you press
*Read this receipt*, that one photo or PDF, with your product names, goes to Anthropic's
API to be read (see [Reading receipts automatically](#reading-receipts-automatically)).

```bash
npm run backup     # timestamped copy into data/backups/
```

That uses SQLite's online backup, so it is safe to run while the app is open. Copy
`data/backups/` somewhere off this machine from time to time — an external drive or
a cloud folder. That one file is the whole business record; copy `data/receipts/`
too if you want the receipt photos.

CSV exports for clients, services, products, stock movements, gift cards and
expenses are on the Accounting and Setup pages, for a spreadsheet or an accountant.

## Running on TrueNAS SCALE

Tested approach for SCALE 24.10 (Electric Eel) and newer, where apps are Docker
Compose. The image is built by GitHub from this repo on every push to `main`
(after the UI tests pass) and published as `ghcr.io/luor1205/beautyreborn`, so
nothing is built on the NAS.

### 1. Create a dataset for the data

In the UI: **Datasets → add a dataset**, e.g. `apps/beautyreborn`. Then from the
shell, make a `data` folder inside it that the container's user can write to:

```bash
mkdir -p /mnt/POOL/apps/beautyreborn/data
chown -R 1000:1000 /mnt/POOL/apps/beautyreborn/data
```

Replace `POOL` with your pool name throughout. The uid `1000` is the unprivileged
`node` user the image runs as — if this is wrong the app stops at startup and tells
you so explicitly rather than failing mysteriously.

It must be a **local ZFS dataset**, not an NFS or SMB share. SQLite needs real file
locking and network filesystems do not provide it reliably.

### 2. Install it as a Custom App

**Apps → Discover Apps → Custom App → Install via YAML**, then paste the contents
of `docker-compose.yml` from this repo with `POOL` replaced by your pool name. It
pulls `ghcr.io/luor1205/beautyreborn:latest` and sets `restart: unless-stopped`, a
read-only root filesystem, `no-new-privileges`, and a healthcheck.

Your database, receipt photos, password and API key stay on the NAS: none of them
are in the repo or the image.

### 3. Set the password

Open `http://truenas.local:4000` (or your NAS's IP). Because it is now reachable
over the network, the first screen asks you to create a password — until you do,
every page and API call is refused, so there is no window in which it sits open.

If you would rather set it up front, add this to the `environment:` block before
installing and it will be applied on first start:

```yaml
      BR_PASSWORD: your-password-here
```

Forgotten it later? From the NAS shell:

```bash
docker exec -it beautyreborn node src/set-password.js 'a new password'
```

### Updating

1. Push to `main` and wait for **Actions → Test and publish image** on GitHub to go
   green (a few minutes). If the tests fail, nothing is published.
2. Snapshot the dataset, so a bad update can be undone (a new version may change
   the database):
   ```bash
   zfs snapshot POOL/apps/beautyreborn@pre-$(date +%F-%H%M)
   ```
3. **Apps → beautyreborn → Edit → Save**, with no changes. Because the YAML says
   `pull_policy: always`, the app checks GitHub for a newer image as it starts and
   downloads it. TrueNAS may still say the app is *up to date*: it does not
   notice new versions of a Custom App's image, so go by GitHub, not that label.

Check the YAML says `pull_policy: always`. With `never` (sometimes left over from
an image built on the NAS) Save keeps running the old image; with no line at all,
Docker downloads the image only the first time.

If an update does not take, download the image from the NAS shell and save again:

```bash
sudo docker pull ghcr.io/luor1205/beautyreborn:latest
```

If a save fails, TrueNAS puts the app's previous YAML back: open Edit again and
check the `image:` line before retrying.

With `pull_policy: always` the app also checks GitHub when the NAS restarts; if
GitHub cannot be reached at that moment, it may not start until it can.

**Rolling back.** Each build is also tagged `sha-<commit>` (listed under the
repo's **Packages**). Roll the dataset back to the snapshot, then set `image:` to
that tag, e.g. `ghcr.io/luor1205/beautyreborn:sha-1a2b3c4`, and save. Set it back
to `:latest` to follow updates again.

**Building it yourself instead.** `docker build -t beautyreborn:1 .` in a clone of
this repo on the NAS, then set `image: beautyreborn:1`.

### After an upgrade

The interface loads each page as a separate module, so a browser tab left open
across an upgrade keeps running the old code. The app watches the server's build
id and offers a **Reload now** banner when they differ, so you do not have to think
about it — but if a page looks like it is missing something you just deployed, a
plain reload is always the answer. Code and markup are served `no-store`, so no
hard reload or cache clearing is ever needed.

### Backups

The TrueNAS way is best here: set a **periodic snapshot task** plus a **replication
task** on `apps/beautyreborn`, and ZFS handles versioned, off-box copies of the
database and receipt photos for you. Snapshots are atomic, so they are safe to take while the app is
running.

The app's own `npm run backup` still works inside the container if you want a plain
`.db` file:

```bash
docker exec -it beautyreborn node src/backup.js   # lands in /data/backups
```

### Reaching it securely

The container speaks plain HTTP. On a home LAN behind a router that is usually
accepted, but the password travels in the clear on your network, so:

- **Do not port-forward this to the internet.** If you want access from outside,
  use Tailscale or WireGuard and reach the NAS over the VPN.
- For HTTPS on the LAN, put it behind a reverse proxy that terminates TLS, and set
  `BR_TRUST_PROXY=1` so the session cookie is marked `Secure`.
- Behind Cloudflare Tunnel, set `BR_TRUST_PROXY=cloudflare` (the compose file does).
  Without it, every visitor looks like the tunnel, so ten wrong passwords from
  anyone would lock everyone out of signing in for 15 minutes. Only set either
  value when that proxy really is in front: otherwise a visitor can send the
  header themselves and dodge the limit. For the same reason, don't leave the
  app's port open beyond what the tunnel needs. Cloudflare Access in front of the
  tunnel keeps strangers away from the login page altogether.

## Options

| Variable | Default | Purpose |
|---|---|---|
| `BR_PORT` | `4000` | Port to listen on |
| `BR_HOST` | `127.0.0.1` | Set to `0.0.0.0` to let other devices reach it. Doing so makes a password mandatory |
| `BR_DATA_DIR` | `./data` | Where the database lives |
| `BR_PASSWORD` | — | Sets the owner password on first start if none exists. Never overwrites an existing one |
| `ANTHROPIC_API_KEY` | — | Turns on reading receipt photos into orders. See [Reading receipts automatically](#reading-receipts-automatically) |
| `BR_TRUST_PROXY` | `0` | `1` behind a reverse proxy (the visitor's address is the one that proxy adds to `X-Forwarded-For`); `cloudflare` behind Cloudflare Tunnel (from `CF-Connecting-IP`) |

## Reading receipts automatically

Adding a photo or PDF of a receipt to an order can fill the order in: supplier,
date, number, each line matched to your products (or described as a new one),
discount, tax, shipping and total. Nothing is saved until you have checked it and
pressed *Receive order*, and the total check still applies.

It uses Claude (`claude-opus-5-5`) through Anthropic's API, which needs an API key:

1. Create a key at console.anthropic.com → API keys (add a little credit under
   Billing). A receipt costs a few cents to read.
2. Give it to the app as `ANTHROPIC_API_KEY`. On TrueNAS, add it under the app's
   `environment:` (Apps → beautyreborn → Edit), then redeploy:
   ```yaml
   ANTHROPIC_API_KEY: sk-ant-...
   ```
   Running it directly: `ANTHROPIC_API_KEY=sk-ant-... npm start`.

Without a key, everything else works as before and the order form says reading is
not set up. Photos are shrunk to at most 2400 px in the browser before upload, which
keeps them readable and small. Only JPEG, PNG, WebP, GIF and PDF can be read; on an
iPhone, the photo picker converts HEIC to JPEG for you.

The photo and your active product names are sent to Anthropic with each reading.
Under Anthropic's commercial terms, API data is not used to train models.

## Tests

```bash
npm run test:ui                                   # against a local instance
BR_URL=http://truenas.local:4000 npm run test:ui  # against the container
```

Needs the app running and demo data seeded. Start the app with `BR_RECEIPT_READER=fake`
to test filling an order from a photo without calling the API (it returns a made-up
receipt).

Drives the real interface in headless Chrome: fills in each form, submits it, and
checks the server recorded what it should — including that applying a gift card to a
service reduces that card's balance, that product used in a treatment comes off the
shelf at cost, and that over-applying a gift card is refused with a readable message.
Skipped automatically if Chrome is not installed.

GitHub runs the same tests on every push and pull request, and publishes the image
only when they pass (`.github/workflows/image.yml`).

## Layout

```
src/db.js       schema; money is integer cents, dates are YYYY-MM-DD
src/api.js      the JSON API and all the reporting queries
src/auth.js     password login: scrypt hash, DB-backed sessions, route guards
src/server.js   express app, loopback-only by default
public/js/      the interface: core.js (shared widgets), chart.js, views/
Dockerfile      two-stage build; better-sqlite3 compiled against the runtime Node
docker-compose.yml  ready to paste into a TrueNAS SCALE Custom App
.github/workflows/image.yml  tests, then builds and publishes the image to ghcr.io
```
