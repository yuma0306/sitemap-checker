#!/usr/bin/env tsx
import { writeFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { URL as NodeURL } from "node:url";
import { XMLParser } from "fast-xml-parser";
import * as cheerio from "cheerio";
import pLimit from "p-limit";

/* ===== Types ===== */
type PageAudit = Readonly<{
  url: string;
  status: number;
  is404: boolean;
  title: string;
  metaRobots: string;
  canonical: string;
  canonicalMatches: boolean;
  allMeta: Readonly<Record<string, string>>;
  brokenLinks: ReadonlyArray<string>;
}>;

/* ===== Args ===== */
const parseArgs = (argv: string[]) => {
  const sitemap = argv[argv.indexOf("-s") + 1];
  const out = argv.includes("-o") ? argv[argv.indexOf("-o") + 1] : "audit.csv";
  if (!sitemap) {
    console.error("Usage: tsx src/index.ts -s <SITEMAP_URL> [-o audit.csv]");
    process.exit(1);
  }
  return { sitemap, out };
};
const args = parseArgs(process.argv.slice(2));

/* ===== Fetch with timeout ===== */
const fetchWithTimeout = async (url: string, ms = 15000, init?: RequestInit) => {
  const ctrl = new AbortController();
  const id = setTimeout(() => ctrl.abort(), ms);
  const res = await fetch(url, { signal: ctrl.signal, redirect: "follow", ...init });
  clearTimeout(id);
  return res;
};

/* ===== Sitemap ===== */
const xmlParser = new XMLParser({ ignoreAttributes: false, trimValues: true });
const readSitemap = async (url: string): Promise<string[]> => {
  const res = await fetchWithTimeout(url);
  const buf = Buffer.from(await res.arrayBuffer());
  const xmlText = /\.gz$/i.test(url) ? gunzipSync(buf).toString("utf8") : buf.toString("utf8");
  const doc = xmlParser.parse(xmlText);

  if (doc.urlset?.url) {
    const arr = Array.isArray(doc.urlset.url) ? doc.urlset.url : [doc.urlset.url];
    return arr.map((u: any) => u.loc).filter(Boolean);
  }
  if (doc.sitemapindex?.sitemap) {
    const arr = Array.isArray(doc.sitemapindex.sitemap) ? doc.sitemapindex.sitemap : [doc.sitemapindex.sitemap];
    const nested = await Promise.all(arr.map((s: any) => readSitemap(s.loc)));
    return nested.flat();
  }
  return [];
};

/* ===== Extractors ===== */
const extractTitle = (html: string) => cheerio.load(html)("title").first().text().trim();

const extractRobots = (html: string) =>
  cheerio.load(html)('meta[name="robots"]').attr("content") ?? "";

const extractCanonical = (html: string, base: string) => {
  const raw = cheerio.load(html)('link[rel="canonical"]').attr("href");
  return raw ? new NodeURL(raw, base).toString() : "";
};

const extractAllMeta = (html: string) =>
  cheerio
    .load(html)("meta")
    .toArray()
    .reduce<Record<string, string>>((acc, el) => {
      const name = el.attribs?.name || el.attribs?.property || el.attribs?.["http-equiv"];
      const content = el.attribs?.content;
      return name && content ? { ...acc, [name.toLowerCase()]: content } : acc;
    }, {});

/** そのページ内の「内部リンク」だけを返す
 *  除外: mailto:, tel:, javascript:, data:, フラグメントのみ(#foo)
 */
const extractInternalLinksOnly = (html: string, pageUrl: string) => {
  const $ = cheerio.load(html);
  const pageOrigin = new NodeURL(pageUrl).origin;
  const isSkippable = (h: string) =>
    /^mailto:|^tel:|^javascript:|^data:/i.test(h) || h.trim().startsWith("#");

  return Array.from(
    new Set(
      $("a[href]")
        .toArray()
        .map((el) => el.attribs?.href)
        .filter((h): h is string => !!h && !isSkippable(h))
        .map((h) => new NodeURL(h, pageUrl).toString())
        .filter((abs) => abs.startsWith(pageOrigin))
    )
  );
};

/* ===== One-page audit (no recursion) ===== */
const auditPage = async (url: string): Promise<PageAudit> => {
  const res = await fetchWithTimeout(url);
  const status = res.status;
  const ct = res.headers.get("content-type") ?? "";
  const html = ct.includes("text/html") ? await res.text() : "";

  const title = html ? extractTitle(html) : "";
  const metaRobots = html ? extractRobots(html) : "";
  const canonical = html ? extractCanonical(html, url) : "";
  const canonicalMatches = canonical ? canonical === url : false;
  const allMeta = html ? extractAllMeta(html) : {};

  // そのページ内の内部リンクだけチェック（HEAD → 失敗時 GET）
  const internalLinks = html ? extractInternalLinksOnly(html, url) : [];
  const limit = pLimit(10);
  const statuses = await Promise.all(
    internalLinks.map((h) =>
      limit(async () => {
        try {
          const head = await fetchWithTimeout(h, 6000, { method: "HEAD" });
          return head.status >= 400 ? h : "";
        } catch {
          try {
            const get = await fetchWithTimeout(h, 6000, { method: "GET" });
            return get.status >= 400 ? h : "";
          } catch {
            return h; // タイムアウト等は壊れとみなす
          }
        }
      })
    )
  );
  const brokenLinks = statuses.filter(Boolean);

  return {
    url,
    status,
    is404: status === 404,
    title,
    metaRobots,
    canonical,
    canonicalMatches,
    allMeta,
    brokenLinks,
  };
};

/* ===== CSV ===== */
const toCsv = (rows: ReadonlyArray<PageAudit>) => {
  const head = [
    "url",
    "status",
    "is404",
    "title",
    "meta_robots",
    "canonical",
    "canonical_matches",
    "all_meta_json",
    "broken_links_count",
    "broken_links_sample"
  ].join(",");
  const body = rows
    .map((r) =>
      [
        r.url,
        r.status,
        r.is404,
        r.title,
        r.metaRobots,
        r.canonical,
        r.canonicalMatches,
        JSON.stringify(r.allMeta),
        r.brokenLinks.length,
        r.brokenLinks.slice(0, 10).join(" | "),
      ]
        .map((v) => `"${String(v).replace(/"/g, '""')}"`)
        .join(",")
    )
    .join("\n");
  return `${head}\n${body}`;
};

/* ===== Main ===== */
(async () => {
  console.log(`Reading sitemap: ${args.sitemap}`);
  const urls = await readSitemap(args.sitemap);
  console.log(`Found ${urls.length} urls`);

  const limit = pLimit(5);
  const audits = await Promise.all(urls.map((u) => limit(() => auditPage(u))));
  await writeFile(args.out, toCsv(audits), "utf8");
  console.log(`Saved to ${args.out}`);
})();
