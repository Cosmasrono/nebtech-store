// Allocates stock between Kimani Road and the main branch using the handwritten count
// in imports/kimani-road/kimani-road-stock.csv. Selling price 0 = not priced yet; the POS asks
// for the real price the first time it's sold.
//
//   Products on the list (with a counted quantity):
//     Kimani Road gets exactly the counted quantity; whatever else the product had
//     (Kimani Road + main) goes to the main branch. A product not in the system yet is
//     created at Kimani Road.
//   Products NOT on the list:
//     anything sitting at Kimani Road moves to the main branch, and the product is taken
//     off Kimani Road's list.
//   Rows with a blank quantity (not counted yet): stock is left alone, but the product is
//     listed at Kimani Road (with 0 if it had none there) so the till shows it.
//   Afterwards Kimani Road's till lists exactly the products on this list.
//
// Dry run (shows what would change, writes nothing):
//   node --env-file=.env prisma/allocate-kimani-road.js
// Apply (saves a backup to backups/ first):
//   node --env-file=.env prisma/allocate-kimani-road.js --apply
// Options: --file=<csv>  --branch=<name or code of Kimani Road>  --user=<email recorded on stock movements>
const fs = require("node:fs");
const path = require("node:path");
const { PrismaClient } = require("@prisma/client");
const prisma = new PrismaClient();

const arg = (k, d) => (process.argv.find((a) => a.startsWith(`--${k}=`)) || "").split("=").slice(1).join("=") || d;
const APPLY = process.argv.includes("--apply");
const FILE = arg("file", path.join(__dirname, "..", "imports", "kimani-road", "kimani-road-stock.csv"));
const BRANCH = arg("branch", "kimani");

// ── CSV ─────────────────────────────────────────────
function parseCsv(text) {
  const rows = []; let row = [], f = "", q = false;
  const s = text.replace(/^﻿/, "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === '"') { if (s[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true;
    else if (c === ",") { row.push(f); f = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && s[i + 1] === "\n") i++; row.push(f); rows.push(row); row = []; f = ""; }
    else f += c;
  }
  if (f || row.length) { row.push(f); rows.push(row); }
  const [h, ...body] = rows.filter((r) => r.some((x) => x.trim()));
  const keys = h.map((x) => x.trim().toLowerCase());
  return body.map((r) => Object.fromEntries(keys.map((k, i) => [k, (r[i] || "").trim()])));
}
const num = (v) => (v === "" || v == null ? null : Number(String(v).replace(/[^\d.]/g, "")));
function expiry(v) {
  if (!v) return null;
  let m = v.match(/^(\d{1,2})\/(\d{2,4})$/);
  if (m) { const y = m[2].length === 2 ? 2000 + +m[2] : +m[2]; return new Date(Date.UTC(y, +m[1], 0)); }
  m = v.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null;
}

// ── Name matching ───────────────────────────────────
const FORM = /\b(syrup|syr|suspension|susp|tablets?|tabs?|capsules?|caps?|sachets?|cough|gel|emulsion|lung tonic|tonic)\b/g;
const SIZE = /\b\d+(\.\d+)?\s?(ml|mg|g|l)\b/g;
const alnum = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
const keys = (name) => {
  const n = name.toLowerCase();
  return [alnum(n), alnum(n.replace(FORM, " ")), alnum(n.replace(FORM, " ").replace(SIZE, " "))];
};

async function main() {
  const rows = parseCsv(fs.readFileSync(FILE, "utf8"));
  const kimani = (await prisma.branch.findMany()).find(
    (b) => b.name.toLowerCase().includes(BRANCH.toLowerCase()) || b.code.toLowerCase() === BRANCH.toLowerCase(),
  );
  const main = await prisma.branch.findFirst({ where: { isMain: true } });
  if (!kimani) throw new Error(`No branch matching "${BRANCH}". Use --branch=<name or code>.`);
  if (!main) throw new Error("No main branch found.");
  if (kimani.id === main.id) throw new Error("Kimani Road is the main branch — nothing to split.");

  const email = arg("user", null);
  const user = email
    ? await prisma.user.findUnique({ where: { email } })
    : (await prisma.user.findFirst({ where: { roles: { some: { name: "owner" } } } })) || (await prisma.user.findFirst());
  if (!user) throw new Error("No user found to record the stock movements against. Use --user=<email>.");

  const products = await prisma.product.findMany({ select: { id: true, name: true, sku: true, costPrice: true, quantityInStock: true } });
  const bySku = new Map(products.map((p) => [p.sku.toUpperCase(), p]));
  const idx = [new Map(), new Map(), new Map()];
  for (const p of products) keys(p.name).forEach((k, i) => idx[i].set(k, [...(idx[i].get(k) || []), p]));

  // Match each row to an existing product
  const plan = [], problems = [];
  for (const r of rows) {
    let match = null, why = null;
    if (r.sku) { match = bySku.get(r.sku.toUpperCase()) || null; if (!match) why = `SKU ${r.sku} not found`; }
    else {
      const ks = keys(r.name);
      for (let i = 0; i < 3 && !match && !why; i++) {
        const hits = idx[i].get(ks[i]) || [];
        if (hits.length === 1) match = hits[0];
        else if (hits.length > 1) why = `matches ${hits.length} products: ${hits.map((h) => `${h.name} [${h.sku}]`).join(", ")} — put the SKU in the sku column`;
      }
    }
    if (why) { problems.push(`${r.name}: ${why}`); continue; }
    plan.push({ row: r, product: match, qty: num(r.quantity), price: num(r.selling_price), cost: num(r.cost_price), exp: expiry(r.expiry_date) });
  }
  const claimed = new Map();
  for (const p of plan.filter((p) => p.product)) claimed.set(p.product.id, [...(claimed.get(p.product.id) || []), p.row.name]);
  for (const [id, names] of claimed) if (names.length > 1) {
    problems.push(`${names.join(" + ")} all match the same product — add SKUs to tell them apart`);
    for (const p of plan) if (p.product && p.product.id === id) p.skip = true;
  }

  const stocks = await prisma.productBranchStock.findMany({ where: { branchId: { in: [kimani.id, main.id] } } });
  const stockOf = (pid, bid) => stocks.find((s) => s.productId === pid && s.branchId === bid)?.quantityInStock || 0;

  const report = { kimani: [], created: [], uncounted: [], noPrice: [], movedToMain: [] };
  const listed = new Set();
  for (const p of plan) {
    if (p.skip) continue;
    if (p.product) listed.add(p.product.id);
    if (p.qty == null) { report.uncounted.push(`${p.row.name}${p.product ? "" : " (new, created with 0)"}`); continue; }
    if (!p.product) {
      report.created.push(`${p.row.name}: ${p.qty} at Kimani Road @ ${p.price ? p.price : "no price yet (till will ask)"}`);
      continue;
    }
    const k = stockOf(p.product.id, kimani.id), m = stockOf(p.product.id, main.id);
    const rest = Math.max(k + m - p.qty, 0);
    report.kimani.push(`${p.product.name} [${p.product.sku}]  Kimani ${k}→${p.qty}  Main ${m}→${rest}${p.qty > k + m ? `  (+${p.qty - k - m} new units)` : ""}`);
  }
  for (const s of stocks) if (s.branchId === kimani.id && !listed.has(s.productId)) {
    const pr = products.find((x) => x.id === s.productId);
    report.movedToMain.push(`${pr?.name} [${pr?.sku}]  ${s.quantityInStock ? `${s.quantityInStock} → main, ` : ""}removed from Kimani Road`);
  }

  const show = (t, a) => { console.log(`\n${t} (${a.length})`); a.forEach((x) => console.log("  " + x)); };
  console.log(`Kimani Road branch: ${kimani.name} (${kimani.code})   Main branch: ${main.name} (${main.code})   File: ${path.basename(FILE)}`);
  show("On the list, already in the system — split between branches", report.kimani);
  show("On the list, new — will be created at Kimani Road", report.created);
  show("Not on the list — taken off Kimani Road (stock moves to main)", report.movedToMain);
  show("Not counted yet — shown at Kimani Road, stock unchanged", report.uncounted);
  show("Skipped: needs a fix", problems);

  if (!APPLY) { console.log("\nDry run — nothing saved. Re-run with --apply to make these changes."); return; }

  // Backup
  const allBatches = await prisma.productBatch.findMany({ where: { branchId: { in: [kimani.id, main.id] } } });
  const bfile = path.join(__dirname, "..", "backups", `before-kimani-allocation-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  fs.mkdirSync(path.dirname(bfile), { recursive: true });
  fs.writeFileSync(bfile, JSON.stringify({ kimani, main, products, stocks, batches: allBatches }, null, 1));
  console.log(`\nBackup saved: ${bfile}`);

  const now = new Date();
  const setStock = (pid, bid, q) => prisma.productBranchStock.upsert({
    where: { productId_branchId: { productId: pid, branchId: bid } },
    update: { quantityInStock: q }, create: { productId: pid, branchId: bid, quantityInStock: q, initialAllocation: q },
  });
  const move = (pid, type, quantity, notes, extra = {}) =>
    quantity ? prisma.stockMovement.create({ data: { productId: pid, type, quantity, notes, userId: user.id, ...extra } }) : null;

  // 1. Listed products
  for (const p of plan) {
    if (p.skip) continue;
    if (p.qty == null && p.product) {
      if (!stocks.some((x) => x.productId === p.product.id && x.branchId === kimani.id)) await setStock(p.product.id, kimani.id, 0);
      continue;
    }
    if (!p.product) {
      const qty = p.qty ?? 0;
      let cat = await prisma.category.findFirst({ where: { name: p.row.category || "Pharmacy" } });
      if (!cat) cat = await prisma.category.create({ data: { name: p.row.category || "Pharmacy" } });
      const sku = `KR-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
      const prod = await prisma.product.create({ data: {
        name: p.row.name, sku, categoryId: cat.id, sellingPrice: p.price || 0, costPrice: p.cost, quantityInStock: qty,
        totalCost: (p.cost || 0) * qty, packSize: p.row.pack_size || null, dosageForm: p.row.dosage_form || null,
        description: p.row.description || null, isActive: true,
      } });
      await setStock(prod.id, kimani.id, qty);
      if (qty > 0) await prisma.productBatch.create({ data: { productId: prod.id, branchId: kimani.id, quantity: qty, expiryDate: p.exp, costPrice: p.cost, receivedAt: now } });
      await move(prod.id, "purchase", qty, "Opening stock (Kimani Road count)", { branchId: kimani.id });
      continue;
    }
    const pid = p.product.id;
    const k = stockOf(pid, kimani.id), m = stockOf(pid, main.id);
    const total = k + m, rest = Math.max(total - p.qty, 0);
    // Batches: Kimani gets one batch with the counted quantity and expiry; main keeps
    // the earliest-expiring existing batches up to its remaining quantity.
    const pool = allBatches.filter((b) => b.productId === pid && b.quantity > 0)
      .sort((a, b) => (a.expiryDate?.getTime() ?? Infinity) - (b.expiryDate?.getTime() ?? Infinity));
    let need = rest;
    for (const b of pool) {
      const keep = Math.min(b.quantity, need); need -= keep;
      await prisma.productBatch.update({ where: { id: b.id }, data: { branchId: main.id, quantity: keep } });
    }
    if (need > 0) await prisma.productBatch.create({ data: { productId: pid, branchId: main.id, quantity: need, costPrice: p.product.costPrice, receivedAt: now } });
    if (p.qty > 0) await prisma.productBatch.create({ data: {
      productId: pid, branchId: kimani.id, quantity: p.qty, costPrice: p.cost ?? p.product.costPrice, receivedAt: now,
      expiryDate: p.exp ?? pool.find((b) => b.expiryDate)?.expiryDate ?? null,
    } });
    await setStock(pid, kimani.id, p.qty);
    if (rest > 0 || stocks.some((x) => x.productId === pid && x.branchId === main.id)) await setStock(pid, main.id, rest);
    const newTotal = p.product.quantityInStock - total + p.qty + rest;
    await prisma.product.update({ where: { id: pid }, data: {
      quantityInStock: newTotal, ...(p.price && { sellingPrice: p.price }), ...(p.cost != null && { costPrice: p.cost }),
    } });
    if (p.qty < k) await move(pid, "transfer", k - p.qty, "Kimani Road count: surplus moved to main", { fromBranchId: kimani.id, branchId: main.id });
    if (p.qty > k) {
      const fromMain = Math.min(p.qty - k, m);
      await move(pid, "transfer", fromMain, "Kimani Road count: taken from main", { fromBranchId: main.id, branchId: kimani.id });
      await move(pid, "adjustment", p.qty - k - fromMain, "Kimani Road count: more found than recorded", { branchId: kimani.id });
    }
  }

  // 2. Not on the list: Kimani Road stock moves to main
  for (const s of stocks) {
    if (s.branchId !== kimani.id || listed.has(s.productId)) continue;
    await prisma.productBatch.updateMany({ where: { productId: s.productId, branchId: kimani.id }, data: { branchId: main.id } });
    if (s.quantityInStock > 0) {
      await setStock(s.productId, main.id, stockOf(s.productId, main.id) + s.quantityInStock);
      await move(s.productId, "transfer", s.quantityInStock, "Not on Kimani Road list: moved to main", { fromBranchId: kimani.id, branchId: main.id });
    }
    await prisma.productBranchStock.delete({ where: { id: s.id } });
  }
  console.log("Done.");
}

main().catch((e) => { console.error(e.message || e); process.exitCode = 1; }).finally(() => prisma.$disconnect());
