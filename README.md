# Stock Tracker

Barcode inventory, rentals and PAT tracking for an events / power / lighting / sound hire company.

## Run it (Docker)

```bash
docker compose up -d --build
```

Open `http://<server>` (port 80, so no port number is needed) for the staff app. The customer-facing **hire site** is the same container on **port 90** — `http://<server>:90` — and is the only port meant to be exposed to the internet; see [Public hire site](#public-hire-site-port-90). The database (SQLite) is the file **`data/inventory.db`** in this project folder, next to `docker-compose.yml`, so it survives rebuilds and is easy to find. (`data/` is git-ignored, so it is never committed.)

Settings are in `docker-compose.yml`:

| Variable | Purpose |
|---|---|
| `LOGO_PATH` | Optional. Logo for the PDF header; default is the bundled `server/assets/FaderUp-Logo-white.png`. It sits directly on the dark blue header, so it should be **white with a transparent background**. To change it, replace that file and rebuild |
| `TZ` | Time zone (matters for PAT "due" dates), default `Europe/London` |
| `BARCODE_DIGITS` | Barcode width, default `5` (`00001`). Numeric codes shorter than this are padded with leading zeros; `0` turns padding off |
| `AUTH_USER` / `AUTH_PASS` | Optional. Set both to require a login (basic auth). **Do this if the server is reachable from the internet, and put it behind HTTPS.** |
| `API_KEY` | Optional. Key the network **Dashboard** sends to read `/api/v1/dashboard` (stock, PAT, rentals, hire-site bookings and activity as one read-only summary). With it set, that address needs the key (`X-API-Key` header) and skips the `AUTH_USER` / `AUTH_PASS` login; without it, the address is like any other page |
| `HIRE_PORT` | The public hire site's port inside the container, default `3090` (published as **90**). `0` turns the site off altogether |
| `HIRE_CONTACT_EMAIL` / `HIRE_CONTACT_PHONE` | Optional. Shown in the hire site's footer so customers can get hold of you |
| `HIRE_LOGO_PATH` | Logo shown at the top of the hire site until you upload your own from *Hire site → Pictures & wording*; default is the bundled `server/assets/FaderUp-Logo-black.png`. Set to an empty string for no logo at all until one is uploaded |
| `HIRE_TRUST_PROXY` | Set to `1` if the hire site sits behind a reverse proxy, so its rate limiting sees the real caller rather than the proxy |

**Backups:** the *Backup* button (bottom of the sidebar) downloads a copy of the database. To restore, stop the container (`docker compose down`) and put the file at `data/inventory.db`. If you copy the file by hand instead, stop the app first (or copy `inventory.db-wal` and `inventory.db-shm` with it, which the app keeps beside it while running).

The first `docker compose up` also runs a tiny one-off `data-perms` helper that creates `data/` and makes it writable by the app's unprivileged user (uid 1000); it exits straight away, which is normal.

**Moving from the old Docker volume:** earlier versions kept the database in a Docker volume called `inventory-data`. To bring that data across, run this once from the project folder before starting the new version:

```bash
docker compose down
mkdir -p data
docker run --rm -v inventory-data:/from -v "$(pwd)/data":/to alpine sh -c "cp -a /from/. /to/ && chown -R 1000:1000 /to"
docker compose up -d --build
```

(On Windows PowerShell use `${PWD}\data` instead of `$(pwd)/data`.) The old volume is left untouched; remove it later with `docker volume rm inventory-data` once you have checked everything is there.

## Public hire site (port 90)

A second, customer-facing website runs in the same container on **port 90**. It is a separate app from the
one on port 80: separate port, separate pages, no admin routes and no login prompt. **Port 90 is the only
one to expose to the internet** — leave port 80 on your own network (or behind `AUTH_USER` / `AUTH_PASS`
and HTTPS), because it can change and delete everything.

What it serves, and nothing else: your sub-categories, the kinds of item in each, and how many are free.
Barcodes, item ids, costs, owners, PAT records, containers and the activity log are not on it at all —
the only thing from the inventory it exposes is a job's quantities, once it exists as a booking. The only
thing a visitor can write is a booking.

### What a customer does

1. **Browse freely.** The front page lists every sub-category as a square tile, in whatever order you have
   arranged them. Opening one shows the kinds of item in it — grouped under section headings like "16A" /
   "32A" if you have set any, which stay pinned as the page scrolls — with how many are available. Opening
   an item shows its about page: details, connectors, length, how many you own, how many are free, and
   whatever wording you have written for it. A search box in the header and a **Stock list** page (every
   kind of item, flat, for someone who already knows what they want) are there too. None of this asks for
   anything.
2. **Give their details.** The first time they try to put something in a **flight case** (the cart) they
   are asked for the hire dates, the client, the event, their name and their email — once, then it is
   remembered on their device and shown in a strip at the top. Nothing before that point needs it.
3. **Fill a flight case.** Quantities are capped at what is actually free for their dates, and the flight
   case page re-checks that every time it is opened.
4. **Book it.** This is not a request that waits for you to accept — it immediately creates a real, active
   rental under the next **job number** (see below), with the flight case's lines on it as kit requirements
   (see **Kit requirements** above: packing it is just scanning any matching barcodes, not specific ones).
   The confirmation page shows the job number, a PDF hire sheet to download (the same client-PDF layout the
   admin side uses), and asks them to get in touch to confirm the details — there is a ready-made "email us"
   button when `HIRE_CONTACT_EMAIL` is set.

### Availability

With no dates chosen, the numbers are simply what is in stock right now. Once dates are given, an item
counts as free unless it is lost, disassembled, in repair or sold, or it is already on an active rental
whose dates overlap. A rental with no end date — or one whose kit is still out past its end date — blocks
every future window, because there is no telling when that kit is coming back. Because a booking is a real
rental from the moment it is made but names kinds and quantities rather than barcodes, unpacked quantities
on *other* overlapping bookings are subtracted too — so two customers can't both be promised the same
unscanned stock before either of them has actually been packed.

### Your side of it: *Hire site* in the sidebar

- **Pictures & wording** is where you set the look and the arrangement:
  - A **Logo** at the top, shown instead of the site's text name. Any size works — it is scaled to fit,
    not cropped square.
  - Every sub-category tile and every kind of item gets a square picture, a name and an about text.
    Pictures are cropped square from the middle and shrunk in the browser before they are saved, so any
    photo works and the database stays small. They live in the database, so the *Backup* button includes
    them.
  - **More pictures** on a kind of item (up to 8, added in its editor) turn the picture on that item's own page
    into a carousel: arrows, a row of small pictures underneath, arrow keys and swipe. The main square picture
    is still the only one used on the tiles, so the front page and category pages do not change.
  - **Combine items** lists several kinds as one, under a name you give it (e.g. 0.5 m and 1 m IEC leads as
    "Short IEC leads"). Tick the items, type the name, press *Combine*; tick a combined item along with others to
    add them to it. Customers see one item whose free count is the total of its kinds and book a quantity of it;
    on the rental that becomes one kit requirement that any mix of those kinds fills. A combined item has its own
    picture and wording; *Take out* removes one kind from it and *Split up* lists them all separately again.
  - **Linked sets** (items joined by pair or child links, see *Linked kit*) are listed on the site as one item, e.g. "Shure TX + Shure RX", with an *Includes* list; their parts are not listed on their own. A set is free only when every part of it is free for the dates. Booking one puts one kit requirement on the rental, which counts as packed once every part of a set is scanned onto it. A set gets its own picture and wording, but cannot be put in a combined item
  - **Multi-part items** hire several kinds that only work together as ONE item, with a set number of each — e.g. 1 transmitter + 1 receiver + 4 belt packs. Press *Make multi-part item*, tick each part, set how many are in one, name it and press the button. The parts are no longer listed on their own; the item is free only when there are enough free of every part (so 2 TX, 2 RX and 8 packs make 2). Its page on the site says it is a multi-part item and lists everything included with quantities. A booking puts one kit requirement on the rental, packed once a complete set of parts is on it. Quantities can be changed in its editor; *Take out* and *Split up* undo it
  - **Keeping things off the site:** untick *Show this on the hire site* in any item's editor (or use *Hide the whole product from the hire site* on its product page) and that whole kind is never listed — handy for remote controls. To leave out single barcodes instead (5 owned, 1 kept back = 4 offered), use *Mark not for hire* on the item page, or *Hire site → Not for hire* on ticked items in the inventory. Either way they can still go out on rentals you make yourself, and a linked set is offered without them
  - **Reorder** switches the lists into Move up / Move down order, and (for item kinds) lets you type a
    **section** such as "16A" or "32A" that groups it on the public page. Changes save as you make them.
- **Bookings** is the history: dates, client, who booked it, what they asked for, and a link to the rental
  it created. There is nothing to accept or decline — that already happened — this is just the record.

The catalogue is your inventory, so there is no second list to maintain: add stock and it appears. The one
thing to know is that a "kind of item" is a group of identical items — the same grouping the Stock
overview uses (category, type, description, connectors, length) — so editing one of those fields in the
inventory moves an item into a different group, which has its own picture, wording, order and section.

## Scanning

A USB / Bluetooth barcode scanner works like a keyboard: it types the code and presses Enter. The app listens for that on **every page**, so nothing needs to be focused. (Typing into a form field is left alone.) The scanner always starts in **Lookup**. Use the mode buttons in the bar at the top, or press **Esc** to go back to Lookup. Pressing **Scan OUT** takes you to the Rentals page and **Store** to the Containers page, so you can pick which one (unless one is already open). PAT testing is not in the bar: it only works on the **PAT testing** page, switches on when you open it and off when you leave:

| Mode | What a scan does |
|---|---|
| **Lookup** | Opens the item / container |
| **Scan OUT** | Adds the item to the selected rental. Opening a rental page selects this mode for you. Scanning a *case* puts the case on the rental and adds everything inside it, packed into that case |
| **Return** | Returns the item to active inventory. Works on any page, no rental needed. Also restores Lost / Disassembled items. Scanning a *case* only marks the **case** as back: its items are **not** returned, so every item has to be scanned in individually (the scan tells you how many are still out) |
| **Store** | Puts the item in the selected container (opening a container page selects this). Scanning a container barcode switches the target container. If that case has been added to a rental (and not scanned back yet), the item goes out on that rental too, packed in the case. An item that is **out on a rental** is returned and stored in the one scan, so kit coming home can go straight back into its container without a separate Return scan (unless the container is itself out on an active rental: on the same rental the scan packs the item into it, on a different one it is refused) |
| **PAT test** | Only on the PAT testing page. Records a pass or fail (chosen on that page) for today. If the item was already PAT tested in the last 24 hours, nothing is recorded and a warning sound plays; scan it again straight away to record it anyway |

Each outcome has its own sound (open **Sound** in the bar to hear them all): out, return, store, found, PAT pass, PAT fail, lookup, duplicate/warn, blocked, unknown barcode, and "out but PAT needs attention".

Rules: an item must be scanned OUT onto a rental or picked from the rental's **Add items** list (an unknown barcode can be added straight from the scan bar). Items that are lost, disassembled, in repair, **sold**, PAT-failed, or already out on another rental are blocked from going out.

## Barcodes

Barcodes are zero-padded numbers like `00001`, shared by items and containers (a code can only belong to one thing). Because spreadsheets and hand-typing drop leading zeros (`12` instead of `00012`), any all-digit code shorter than 5 digits is padded back automatically. That applies to typing, scanning, bulk add and CSV import, so `12` and `00012` are the same barcode.

## Features

- **Items:** category → type (Power: cable/adapter/splitter/distro; Lighting: cable/light/unit; Sound: cable/audio), male & female connector for cables/adapters/splitters, length, description, and **owner** (the company, or you personally: *Company* is the default, and *Me (personal)* items get a "Mine" badge). Owner is a field on the add/edit form and in bulk add, and an optional `owner` column (`company` or `me`) in CSV import
- **Categories:** Power, Lighting and Sound (and the types above) are only the starting set. The **Categories** page adds your own categories and sub-categories (types) from the browser, each with a choice of connector boxes: none, male + female end, or input + outputs. That choice can be changed later from the drop-down next to each sub-category (items already in it keep what they have stored). Lighting lights, effects and controllers get a male + female end. One with no items in it can be deleted again
- **Connector layouts:** for items that need more than a male and female end. *+ New connector layout* on the Categories page opens a screen to design one: name it, add connector boxes (each either *one connector*, e.g. "Mains in", or a *list with quantities*, e.g. "Outputs: 4 × 16A"), reorder them and see a live preview of the item form (or start from a preset such as *Lighting fixture*). Then pick *Layout: …* in a sub-category's connector drop-down and its items get those boxes. The values show on the item page, inventory, product page and hire site, print on the hire sheets and case labels, and export as a `connectors` CSV column. A layout in use can be edited but not deleted
- **Distros:** a Power type with one input connector and a list of outputs (e.g. 6 × 16A Cee, 2 × 13A). Shown as IN → OUT chips, printed as `In: … / Out: …` on the hire PDFs (identical distros combine on the client copy), and importable from CSV via `input_connector` and `outputs` (`6x 16A Cee (blue); 2x 13A (BS1363)`)
- **Inventory:** search across every field, sort by any column, filters (including owner), CSV export (with an `owner` column). Tick items (or use *Select all N matching* to tick everything the current filters show) and *Set owner to…* to change many at once; ticks are kept while you page and filter. The Stock overview can also be limited to your own kit or the company's
- **Highest barcode:** the top of the Inventory page shows the highest number barcode in use (items and containers share the numbering) and the next one after it, so you know what to put on the next new item. Codes with letters in them, like temporary boxes (`T0001`), don't count
- **Replacement cost:** every item can have a replacement cost in £ (on the add/edit form and product edit, `replacement_cost` in CSV import and export, and *Set replacement cost to…* on ticked items). The Stock overview shows the total and each line's value; both hire PDFs print it per line (the client copy as *each* and *total*) with a total replacement value for the job
- **Gaps in the numbering:** in barcode order, a very small red arrow at the left edge marks where barcode numbers are missing (between `00013` and `00015`, say). A number used by a container does not count as missing
- **Duplicate:** *Duplicate* on an item page opens the add form filled in with that item's details, ready for a new barcode. *Save & add another* keeps them for the next one
- **Weight:** every item can have a weight in kg (on the add/edit form, `weight_kg` in CSV import and export). Tick items in the inventory and use *Set weight to…* to do many at once. A case label prints the **NET** weight of its contents beside the barcode
- **Power consumption:** every item can have a power draw in watts (on the add/edit form, `power_w` in CSV import and export). Tick items in the inventory and use *Set power to…* to do many at once
- **Products:** a product is every item with the same details (the same grouping as the Stock overview and the hire site). In the inventory, clicking an item's row (anywhere but its barcode) opens its **product page**: the hire site's picture of it (add or change it right there — the hire site shows the same one), how many you have, how many are available, on rental, in repair (broken), lost…, every barcode with where it is (click a count to show just those), and its details. **+ Add items of this product** takes a list of new barcodes (scan them straight in) and adds each with the product's details; *Add one (full form)* opens the add form already filled in. Clicking the barcode still opens that one item. Stock overview lines link to their product page too
  - **Edit product** changes every item of the product at once (sold ones too). Only the fields you actually change are written; anything left alone stays as it is on each item, and owner and location (which belong to each item) aren't on the form. If the items don't all have the value you're replacing (say two weigh 1.2 kg and one 1.5 kg), nothing is saved until you choose: set all of them, only change the ones that had the value shown, or leave that field alone. If the new details make it identical to another product, you're asked whether to merge the two or go back and change them. Changing the description, type, connectors or length gives the product a new address; its hire-site picture, wording and combined item, and any rental kit requirements for it, move with it
- **Product pick-list:** the add-item form and Bulk add have a **Product** box at the top: start typing something you already have, pick it, and category, type, description, connectors, length, PAT, cost, weight and power are all filled in from it (from its most recently added item). Owner, location and container are left for you
- **Linked kit (pairs and children):** on an item page, *Linked kit* links it to other barcodes. A **pair** is two items that only work together (a transmitter and its receiver); a **child** is an accessory that goes out with its parent (a power adapter) — a child can belong to more than one parent. When an item goes out on a job, scanning it says what else it needs, and the top of the rental warns about any linked kit not on the job yet, with *Add to job* for whatever is in stock
  - **Child category:** an accessory that can be *any* item of a kind rather than one barcode (any 2 m IEC lead, say), with a quantity. Choose *Add a child category* in *Linked kit*, then pick the category, sub-category and kind, or scan any barcode of that kind and its kind is picked. On a job, any matching items fill it; until they do, the rental shows "any 2 × IEC lead" missing with *Add 2 to job*
  - **Linked sets:** items joined by pair or child links (however indirectly) count as **one set** in the Stock overview, not one of each. Identical sets share a line, and a set is only *available* when every part of it is in stock. Click a set to see what is in each one; an item's page shows the whole set it belongs to under *What is included*
- **Bulk add:** scan or paste barcodes, generate a numbered range (e.g. 00101–00150), or import a CSV
- **Rentals:** every rental gets a sequential **job number** (`JOB-0001`, `JOB-0002`, …) the moment it is created, whether that's the admin's own **New rental** form or a booking from the hire site — one shared counter, shown on the Rentals list, the rental page and both PDFs. Create, scan items in and out (or click **Add items** on a rental to search/filter the in-stock list, tick the ones you want and add them in one go), complete/reopen (**completing a rental marks every item that has not been returned as LOST**, with a note on the item; the confirmation tells you how many; a lost item can be found later and restored by scanning it in Return mode), and export two PDFs (upright A4) from the rental page. They are made to be told apart at a glance: the internal copy has a charcoal header, an amber **INTERNAL COPY** badge and a "staff use only" line, the client copy has a blue header and a green **CLIENT COPY** badge, and every page footer repeats the label. Add `?orientation=landscape` to a PDF link for the wide layout:
  - The top of a rental shows the job's **total weight** and **power consumption** (with the current at 230 V) of everything on it that hasn't come back yet. Its lines are listed under a heading per category (with that section's count, weight and power); a pair partner sits straight after its partner (⇄) and an accessory is indented under its parent (↳), with linked kit that hasn't been scanned yet shown greyed out where it belongs
  - **Mark as ended** on a rental says the job is over without closing it: nothing more can be scanned or added onto it, only returned, and it drops out of the Scan OUT list. Every case on it is emptied (what was in each one is written down first, and the Cases panel on the rental keeps showing it under *In it when the job ended*, alongside which case each line was in); any temporary boxes on it are closed there and then. What was in them is still out and has to be scanned back.
  - **Returned by mistake:** if an item is returned from a job and then scanned or added back onto the same job, the return is wiped from that job's sheet — the line is simply out again, as it was Nothing is marked lost and *Complete rental* works exactly as before; *Undo ended* lets kit go out on it again
  - Both PDFs are built afresh from the rental every time the button is pressed or the link is refreshed
  - **Internal PDF**: every item with its barcode, PAT date (N/A when it has none or needs none) and a return tick-box. Sorted by type, then male end, female end, length and description, so identical kit sits together rather than in barcode order
  - **Client PDF**: no barcodes, PAT dates or notes. Identical items are combined into one line with a quantity (4 × 10m 16A lead shows as "4"). Items only combine if type, description, both ends and length all match. Each line shows its total weight (a "+" means some of them have no weight recorded), each category heading adds its section up ("POWER · 12 items · 45.5 KG"), and the header shows the job's total weight
- **Kit requirements:** on a rental, **Add by quantity** lets you ask for "10 of this kind of item" (the same grouping the Stock overview uses) instead of picking 10 specific barcodes. Packing it is then just scanning any 10 matching items — the requirement's progress bar reads off what is already out on the rental, so there is nothing extra to keep in sync. A booking from the hire site arrives with these already filled in from what the customer asked for
- **Containers:** own barcode, scan items in, scan the container to send its contents out. Two kinds: **permanent cases** (the ones you always use, kept in your inventory) and **temporary boxes** (one-offs for a job: just give it a name and it gets a new barcode, `T0001`, `T0002`…; a number is never handed out twice, even if a box is deleted). Adding a case to a rental, or scanning it OUT, sends everything stored in it out on the rental, packed into it, and anything scanned into it afterwards follows. **Close box** on a temporary box's page finishes it for good: what was in it is written down, it is emptied, and it moves to the *Closed* tab, where its page still shows what was in it and every rental it was on. A closed box can't be scanned, stored into or used on a rental again. *Close finished temporary boxes* closes every one that was used on a rental, is empty and is not on an active rental. Permanent cases and open temporary boxes appear in every case drop-down
- **Organising a shipment:** on a rental, the **Cases** panel lists the cases on it (add a permanent case or a temporary box, or make a new temporary box on the spot). Each line has a *Case* drop-down to pack it into a case; tick several lines and use *Assign to case* to do many at once, filter the lines by case, or choose *Pack into* in the **Add items** picker so new items go straight into a case. *Label* on a case prints its 4″ × 6″ label with the contents (from what is packed into it), client, event and box number ("2 of 3") already filled in from the rental. **Print all case labels** at the top of that panel prints every case on the job in one PDF, one label per page, ready to print in one go
- **Cases (same contents every time):** tick *This is a Case* when making or editing a container (e.g. a kit case that always holds 3 plugs, 2 chargers and a remote). Its page then has **Expected contents**: *Edit list* lets you add kinds of item (pick category → sub-category → item, or scan any one of them) with how many belong in it. The list shows what should be in it next to what actually is, line by line (OK / N missing / too many), plus anything in it that isn't on the list. Scanning the case in Lookup mode opens that page
- **Case labels:** *Print label* on a container page makes a 4″ × 6″ label in the style of the old hand-made ones: FaderUp logo and date across the top, Client | Event | Box No., a Contents box (filled from what is in the case, counted like `8 X 16A to 13A 4 way`, and editable), and a Code 128 barcode of the case's barcode so it can be scanned like any other. If everything from the case is out on one rental, client, event and date are pre-filled from it. *Open to print* shows the PDF (print it at actual size / 100% on the label printer); *Download PDF* saves it. The logo is `server/assets/FaderUp-Logo-black.png` (black on white; replace the file or set `LABEL_LOGO_PATH` to change it)
- **Markers & comments:** mark items Lost / Disassembled / Repair with a note, leave comments, full activity history
- **Sold:** *Mark as sold* on an item page (add a note for who / how much). The item stays on the inventory register (filter by status *Sold*) but is inert: it can't be scanned in or out in any mode, added to a rental, stored in a container or PAT tested, and it drops out of the PAT counts. *Undo sale* on its page restores it; scanning never does.
- **PAT testing:** per-item interval (default 12 months), overdue / due-soon / failed / never-tested views, record by scan or by button. A mistaken test can be removed with **Delete** in the item's PAT history: its last-test and due dates are recalculated from the tests that remain (none left = never tested). Deleting a failed test does not move the item out of Repair; restore it yourself
- **Weights at a glance:** the inventory list has a Weight column (sortable). The Stock overview's first box shows how many items you own, in how many kinds, their total weight and how many have no weight recorded; each line shows its total weight, and each category heading ("Lighting · …") adds up the whole category's weight. The Total cost box says how many items have no cost recorded
- **Stock overview:** how many of each kind of item you own and how many are available right now. Items with identical details (category, type, description, connectors, length; capitals don't matter) are grouped into one line, labelled with their most common spelling. Each line shows the total, the available count (in stock) with a small bar, and where the rest are (on rental, repair, lost, disassembled). Click a number to see those items in the inventory. Search, filter by category, or sort by most owned / least available. Sold items are not counted (they are no longer yours)
- **Dashboard:** stock by type and state, PAT status, active rentals, items needing attention (with the note typed when each was flagged lost / repair / disassembled), recent activity

## Development

Needs Node 22.13+ (uses the built-in `node:sqlite`, so there are no native modules).

```bash
npm install
npm start          # staff app on http://localhost:3000, hire site on http://localhost:3090, data in ./data
```

Both apps run in the one process and share the database. `HIRE_PORT=0 npm start` leaves the hire site out.
