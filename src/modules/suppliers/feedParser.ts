// Reads a supplier's CSV product feed. Column names cover the common formats:
// Awin, CJ, Google Shopping, and a plain sheet with name/price/image columns.

export interface FeedRow {
  ref: string;
  name: string;
  brand: string | null;
  description: string | null;
  price: number;
  currency: string;
  images: string[];
  url: string | null;
  available: boolean;
  quantity: number | null;
}

// First match with a value wins.
const COLUMNS = {
  ref: ["merchant_product_id", "id", "sku", "ref", "product_id", "aw_product_id", "ean", "gtin"],
  name: ["product_name", "title", "name"],
  brand: ["brand_name", "brand", "manufacturer"],
  description: ["description", "product_short_description", "short_description"],
  price: ["sale_price", "search_price", "store_price", "price", "current_price"],
  currency: ["currency", "currency_code"],
  image: ["large_image", "merchant_image_url", "image_link", "image_url", "image", "images", "aw_image_url"],
  moreImages: ["additional_image_link", "alternate_image", "alternate_image_two", "alternate_image_three", "alternate_image_four"],
  url: ["merchant_deep_link", "link", "url", "product_url"],
  available: ["in_stock", "availability", "stock_status"],
  quantity: ["stock_quantity", "quantity", "stock"],
};

const MAX_IMAGES = 5;

const columnName = (s: string) => s.replace(/^\uFEFF/, "").trim().toLowerCase().replace(/^g:/, "").replace(/[\s-]+/g, "_");

/** "1.234,50 EUR", "12.90", "€12,90" → a number; NaN when there isn't one. */
export function parsePrice(text: string): number {
  let digits = text.replace(/[^\d.,]/g, "").replace(/^[.,]+|[.,]+$/g, "");
  if (!digits) return NaN;
  const comma = digits.lastIndexOf(",");
  const dot = digits.lastIndexOf(".");
  if (comma >= 0 && dot >= 0) {
    // Both: the last one is the decimal mark.
    digits = comma > dot ? digits.replace(/\./g, "").replace(",", ".") : digits.replace(/,/g, "");
  } else if (comma >= 0) {
    digits = /^\d+,\d{1,2}$/.test(digits) ? digits.replace(",", ".") : digits.replace(/,/g, "");
  } else if (digits.split(".").length > 2) {
    digits = digits.replace(/\./g, "");
  }
  return Number(digits);
}

function pickDelimiter(headerLine: string): string {
  const counts = [",", ";", "\t", "|"].map((d) => ({ d, n: headerLine.split(d).length }));
  return counts.sort((a, b) => b.n - a.n)[0].d;
}

/** RFC 4180 rows: quoted cells may hold the delimiter, line breaks and "" for a quote. */
function* csvRows(text: string, delimiter: string): Generator<string[]> {
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (text[i + 1] === '"') { cell += '"'; i++; }
      else quoted = false;
    } else if (ch === '"' && cell === "") quoted = true;
    else if (ch === delimiter) { row.push(cell); cell = ""; }
    else if (ch === "\n") { row.push(cell.replace(/\r$/, "")); yield row; row = []; cell = ""; }
    else cell += ch;
  }
  if (cell || row.length) { row.push(cell.replace(/\r$/, "")); yield row; }
}

function isAvailable(text: string, quantity: number | null): boolean {
  const value = text.trim().toLowerCase().replace(/[\s_-]+/g, " ");
  if (value) return !["0", "no", "false", "n", "out of stock", "sold out", "unavailable", "discontinued"].includes(value);
  return quantity === null || quantity > 0;
}

export function parseFeed(text: string, defaultCurrency: string): { rows: FeedRow[]; skipped: number } {
  const start = text.replace(/^\uFEFF/, "").trimStart();
  if (start.startsWith("<")) {
    throw new Error("This is a web page or XML file, not a CSV product feed. Ask the supplier or affiliate network for the CSV version.");
  }
  const lines = csvRows(start, pickDelimiter(start.slice(0, start.search(/\r?\n|$/))));
  const header = (lines.next().value ?? []).map(columnName) as string[];
  const at = (names: string[]) => names.map((n) => header.indexOf(n)).filter((i) => i >= 0);
  const columns = Object.fromEntries(Object.entries(COLUMNS).map(([k, names]) => [k, at(names)])) as Record<keyof typeof COLUMNS, number[]>;
  const missing = (["ref", "name", "price"] as const).filter((k) => columns[k].length === 0);
  if (missing.length > 0) {
    const label = { ref: "a product ID or SKU", name: "a product name", price: "a price" };
    throw new Error(`The file has no column for ${missing.map((m) => label[m]).join(" or ")}. The first row must hold the column names.`);
  }

  const rows = new Map<string, FeedRow>();
  let skipped = 0;
  for (const cells of lines) {
    if (cells.every((c) => !c.trim())) continue;
    const first = (key: keyof typeof COLUMNS) => columns[key].map((i) => (cells[i] ?? "").trim()).find(Boolean) ?? "";
    const ref = first("ref").slice(0, 200);
    const name = first("name").slice(0, 200);
    const priceText = first("price");
    const price = Math.round(parsePrice(priceText) * 100) / 100;
    if (!ref || !name || !(price > 0) || price > 1_000_000 || rows.has(ref)) {
      skipped++;
      continue;
    }
    const quantityText = first("quantity");
    const quantity = /^\d{1,6}$/.test(quantityText) ? Number(quantityText) : null;
    const images = [first("image"), ...columns.moreImages.map((i) => cells[i] ?? "")]
      .flatMap((v) => v.split(/[,|\s]+(?=https?:)/))
      .map((v) => v.trim().replace(/^http:/, "https:"))
      .filter((v) => /^https:\/\/\S+$/.test(v));
    const url = first("url");
    const currency = (first("currency") || (priceText.match(/\b[A-Z]{3}\b/)?.[0] ?? "") || defaultCurrency).toUpperCase();
    rows.set(ref, {
      ref, name, price,
      currency: /^[A-Z]{3}$/.test(currency) ? currency : defaultCurrency,
      brand: first("brand").slice(0, 80) || null,
      description: first("description").slice(0, 9000) || null,
      images: [...new Set(images)].slice(0, MAX_IMAGES),
      url: /^https?:\/\//.test(url) ? url : null,
      available: isAvailable(first("available"), quantity),
      quantity,
    });
  }
  return { rows: [...rows.values()], skipped };
}
