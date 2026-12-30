import { gunzipSync } from "zlib";
import { Prisma, SupplierFeed, SupplierItem } from "@prisma/client";
import { prisma } from "@/db/prisma";
import { ApiError } from "@/utils/ApiError";
import { createProduct } from "@/modules/marketplace/catalog/service";
import { uploadImage } from "@/modules/uploads/imageUpload";
import { usdRates } from "@/utils/usdRates";
import { FeedRow, parseFeed } from "./feedParser";
import { safeDownload } from "./safeFetch";

// Products come only from a list the supplier provides (a CSV feed link or
// file) — nothing here reads their shop pages.

const MAX_FEED_BYTES = 40 * 1024 * 1024;
const MAX_UNZIPPED_BYTES = 150 * 1024 * 1024;
const MAX_ITEMS = 5000;
const PAGE_SIZE = 50;

export interface FeedInput {
  name: string;
  url?: string | null;
  currency: string;
  markupPercent: number;
  markupUsd: number;
  stockWhenAvailable: number;
  keywords?: string | null;
  autoUpdate: boolean;
}

export async function listFeeds() {
  const feeds = await prisma.supplierFeed.findMany({ orderBy: { createdAt: "asc" }, include: { _count: { select: { items: true } } } });
  const linked = await prisma.supplierItem.groupBy({ by: ["feedId"], where: { productId: { not: null } }, _count: true });
  return feeds.map(({ _count, ...f }) => ({
    ...f,
    itemCount: _count.items,
    importedCount: linked.find((l) => l.feedId === f.id)?._count ?? 0,
  }));
}

export const createFeed = (input: FeedInput) => prisma.supplierFeed.create({ data: input });

export async function updateFeed(id: string, input: Partial<FeedInput>) {
  const before = await getFeed(id);
  const feed = await prisma.supplierFeed.update({ where: { id }, data: input });
  const repriced =
    !before.markupPercent.equals(feed.markupPercent) || !before.markupUsd.equals(feed.markupUsd);
  // Forces every imported price to be worked out again.
  if (repriced) {
    await prisma.supplierItem.updateMany({ where: { feedId: id }, data: { appliedPrice: null } });
    await applyToProducts(feed);
  }
  return feed;
}

/** Imported products stay in the shop; they just stop following the supplier. */
export async function deleteFeed(id: string) {
  await getFeed(id);
  await prisma.supplierFeed.delete({ where: { id } });
}

async function getFeed(id: string) {
  const feed = await prisma.supplierFeed.findUnique({ where: { id } });
  if (!feed) throw ApiError.notFound("Supplier not found");
  return feed;
}

export async function listItems(feedId: string, q: string, page: number) {
  const feed = await getFeed(feedId);
  const where: Prisma.SupplierItemWhereInput = {
    feedId,
    AND: q.split(/\s+/).filter(Boolean).map((word) => ({
      OR: (["name", "brand", "ref"] as const).map((field) => ({ [field]: { contains: word, mode: "insensitive" as const } })),
    })),
  };
  const [items, total] = await Promise.all([
    prisma.supplierItem.findMany({ where, orderBy: [{ name: "asc" }, { id: "asc" }], skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE }),
    prisma.supplierItem.count({ where }),
  ]);
  const rates = items.length > 0 ? await usdRates() : {};
  return {
    items: items.map(({ appliedPrice: _a, ...i }) => ({ ...i, shopPriceUsd: shopPrice(feed, i, rates) })),
    total,
    pageSize: PAGE_SIZE,
  };
}

// --- Price ---------------------------------------------------------------------

/** Supplier price in USD at today's rate, plus the markup. Null without a rate. */
export function shopPrice(
  feed: Pick<SupplierFeed, "markupPercent" | "markupUsd">,
  item: Pick<SupplierItem, "price" | "currency">,
  rates: Record<string, number>
): number | null {
  const rate = item.currency === "USD" ? 1 : rates[item.currency];
  if (!rate) return null;
  const usd = (Number(item.price) / rate) * (1 + Number(feed.markupPercent) / 100) + Number(feed.markupUsd);
  return Math.round(usd * 100) / 100;
}

// --- Reading the list ------------------------------------------------------------

function toText(file: Buffer): string {
  const gzipped = file[0] === 0x1f && file[1] === 0x8b;
  return (gzipped ? gunzipSync(file, { maxOutputLength: MAX_UNZIPPED_BYTES }) : file).toString("utf8");
}

function matchesKeywords(row: FeedRow, keywords: string | null) {
  const words = (keywords ?? "").toLowerCase().split(",").map((w) => w.trim()).filter(Boolean);
  if (words.length === 0) return true;
  const text = `${row.brand ?? ""} ${row.name}`.toLowerCase();
  return words.some((w) => text.includes(w));
}

const running = new Set<string>();

/**
 * Reads the supplier's list again (or `file`, when one is uploaded), then
 * updates the price and stock of every product imported from it. `force`
 * accepts a list that is much shorter than the last one.
 */
export async function refreshFeed(id: string, options: { file?: Buffer; force?: boolean } = {}) {
  const feed = await getFeed(id);
  if (running.has(id)) throw ApiError.conflict("This supplier is already being updated");
  running.add(id);
  try {
    if (!options.file && !feed.url) throw new Error("Add the supplier's feed link, or upload their file.");
    const file = options.file ?? (await safeDownload(feed.url!, MAX_FEED_BYTES, 90_000)).body;
    const { rows, skipped } = parseFeed(toText(file), feed.currency);
    if (rows.length === 0) throw new Error("No products with an ID, name and price were found in the list.");
    // A cut-off download would otherwise mark most products as sold out.
    if (!options.force && rows.length < feed.lastRowCount / 2) {
      throw new Error(`The list has ${rows.length} products, but had ${feed.lastRowCount} last time. Nothing was changed.`);
    }
    const matching = rows.filter((r) => matchesKeywords(r, feed.keywords));
    const linkedCount = await storeItems(id, rows, matching);
    const applied = await applyToProducts(feed);

    const parts = [`${Math.min(matching.length, MAX_ITEMS)} products read`];
    if (matching.length > MAX_ITEMS) parts.push(`only the first ${MAX_ITEMS} of ${matching.length} kept, so add keywords`);
    if (skipped > 0) parts.push(`${skipped} rows without a usable ID, name or price skipped`);
    if (linkedCount > 0) parts.push(`${applied.prices} prices and ${applied.stock} stock levels updated`);
    if (applied.skipped > 0) parts.push(`${applied.skipped} left alone because they now have options or no exchange rate`);
    return await prisma.supplierFeed.update({
      where: { id },
      data: { lastRowCount: rows.length, lastUpdatedAt: new Date(), lastResult: `${parts.join("; ")}.`, lastError: null },
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError) throw err;
    const message = err instanceof Error ? (err.name === "TimeoutError" ? "The supplier's site took too long to answer." : err.message) : "Update failed";
    await prisma.supplierFeed.update({ where: { id }, data: { lastError: message } });
    throw ApiError.badRequest(message);
  } finally {
    running.delete(id);
  }
}

// Imported items keep their row (and link to the product) even when they
// disappear from the list; everything else is replaced.
async function storeItems(feedId: string, all: FeedRow[], matching: FeedRow[]) {
  const linked = await prisma.supplierItem.findMany({ where: { feedId, productId: { not: null } }, select: { id: true, ref: true } });
  const linkedRefs = new Set(linked.map((l) => l.ref));
  const byRef = new Map(all.map((r) => [r.ref, r]));
  const fresh = matching.slice(0, MAX_ITEMS).filter((r) => !linkedRefs.has(r.ref));

  await prisma.$transaction([
    prisma.supplierItem.deleteMany({ where: { feedId, productId: null } }),
    ...chunks(fresh, 500).map((rows) => prisma.supplierItem.createMany({ data: rows.map((r) => ({ ...r, feedId })), skipDuplicates: true })),
  ]);
  for (const batch of chunks(linked, 50)) {
    await prisma.$transaction(
      batch.map((l) => {
        const row = byRef.get(l.ref);
        return prisma.supplierItem.update({ where: { id: l.id }, data: row ?? { available: false } });
      })
    );
  }
  return linked.length;
}

function chunks<T>(items: T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));
}

/**
 * Prices: changed only when the supplier's price (or the markup) changed, so
 * a price edited by hand stays until then. Stock: 0 once the supplier runs
 * out, refilled when they have it again; otherwise left alone.
 */
async function applyToProducts(feed: SupplierFeed) {
  const items = await prisma.supplierItem.findMany({
    where: { feedId: feed.id, productId: { not: null } },
    include: { product: { include: { stockLevel: true, _count: { select: { variants: true } } } } },
  });
  const result = { prices: 0, stock: 0, skipped: 0 };
  if (items.length === 0) return result;
  const rates = await usdRates();

  for (const item of items) {
    const product = item.product!;
    // With options, price and stock are set per option.
    if (product._count.variants > 0) {
      result.skipped++;
      continue;
    }
    if (item.available && !item.appliedPrice?.equals(item.price)) {
      const priceUsd = shopPrice(feed, item, rates);
      if (priceUsd === null) {
        result.skipped++;
      } else {
        await prisma.$transaction([
          prisma.product.update({ where: { id: product.id }, data: { priceUsd } }),
          prisma.supplierItem.update({ where: { id: item.id }, data: { appliedPrice: item.price } }),
        ]);
        if (!product.priceUsd.equals(priceUsd)) result.prices++;
      }
    }
    const onHand = product.stockLevel?.quantityOnHand ?? 0;
    const quantityOnHand = !item.available ? 0 : onHand > 0 ? onHand : (item.quantity ?? feed.stockWhenAvailable);
    if (quantityOnHand !== onHand) {
      await prisma.stockLevel.updateMany({ where: { productId: product.id }, data: { quantityOnHand } });
      result.stock++;
    }
  }
  return result;
}

// --- Import ----------------------------------------------------------------------

/** Adds the chosen items to the shop, hidden until an admin shows them. */
export async function importItems(feedId: string, itemIds: string[], categoryId: string) {
  const feed = await getFeed(feedId);
  if (!(await prisma.category.findUnique({ where: { id: categoryId } }))) throw ApiError.badRequest("Choose a category");
  const items = await prisma.supplierItem.findMany({ where: { id: { in: itemIds }, feedId, productId: null } });
  const rates = await usdRates();
  const failed: { name: string; reason: string }[] = [];
  const warnings: string[] = [];
  let imported = 0;

  for (const item of items) {
    try {
      const priceUsd = shopPrice(feed, item, rates);
      if (priceUsd === null) throw ApiError.badRequest(`There is no exchange rate for ${item.currency}`);
      const { images, copied } = await copyImages(item.images);
      if (!copied) warnings.push(`${item.name}: photos are linked from the supplier because they couldn't be copied.`);
      const product = await createProduct({
        categoryId,
        name: item.name,
        brand: item.brand,
        description: item.description ?? item.name,
        priceUsd,
        images,
        sku: `${feed.name.replace(/[^A-Za-z0-9]/g, "").slice(0, 10).toUpperCase() || "SUP"}-${item.ref}`.slice(0, 100),
        initialStock: item.available ? (item.quantity ?? feed.stockWhenAvailable) : 0,
        active: false,
      });
      await prisma.supplierItem.update({ where: { id: item.id }, data: { productId: product.id, appliedPrice: item.price } });
      imported++;
    } catch (err) {
      if (!(err instanceof ApiError)) console.error(`Supplier import failed for item ${item.id}:`, err);
      failed.push({ name: item.name, reason: err instanceof ApiError ? err.message : "Couldn't be added" });
    }
  }
  return { imported, failed, warnings };
}

/** Our own copies, so photos keep working if the supplier removes theirs. */
async function copyImages(links: string[]) {
  let copied = true;
  const images = await Promise.all(
    links.map(async (link) => {
      try {
        const { body, contentType } = await safeDownload(link, 5 * 1024 * 1024, 10_000);
        return await uploadImage({ buffer: body, mimetype: contentType } as Express.Multer.File, "products");
      } catch {
        copied = false;
        return link;
      }
    })
  );
  return { images, copied };
}

// --- Scheduled update --------------------------------------------------------------

export async function runSupplierFeedJob() {
  const feeds = await prisma.supplierFeed.findMany({ where: { autoUpdate: true, url: { not: null } }, select: { id: true, name: true } });
  for (const feed of feeds) {
    // The reason is saved on the supplier and shown in the admin.
    await refreshFeed(feed.id).catch((err) => console.error(`Supplier update failed (${feed.name}): ${(err as Error).message}`));
  }
}
