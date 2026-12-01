# Kimani Road stock (from handwritten sheets, 1 Dec 2026)

Files:
- `kimani-road-stock.csv`: the full list, 93 items. The allocation script reads this file.
- `kimani-road-ready.csv`: the 25 items with prices.
- `kimani-road-needs-prices.csv`: the 68 items without prices.

## Split stock between Kimani Road and the main branch
    node --env-file=.env prisma/allocate-kimani-road.js            # dry run, shows the plan
    node --env-file=.env prisma/allocate-kimani-road.js --apply    # saves a backup, then applies

- Products on the list: Kimani Road gets exactly the counted quantity, and the rest goes to the main branch.
- Products not on the list: any Kimani Road stock moves to the main branch.
- Items on the list that aren't in the system yet are created at Kimani Road.
- Rows with a blank quantity are skipped until counted.
- If a name matches the wrong product (or several), put that product's SKU in the `sku` column and re-run.

Rows marked CHECK in `description` were hard to read. The bottom of page 3 was cut off below Coldex-E.

Selling price 0 means the item isn't priced yet. The first time a cashier taps it at the POS, a box asks for the real price. The price is saved to the product, so later sales use it. A sale can't go through at price 0.
