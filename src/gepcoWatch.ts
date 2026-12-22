import { createHash } from "node:crypto";
import * as cheerio from "cheerio";
import type { AnyNode } from "domhandler";
import nodemailer from "nodemailer";
import { extractText } from "unpdf";

export const GEPCO_URL = "https://www.gepco.com.pk/shutdowns.aspx";
const DEFAULT_AREAS = ["Model Town"];
const REQUEST_TIMEOUT_MS = 60_000;
const NOTIFY_TIMEOUT_MS = 30_000;
const MAX_SEEN_ENTRIES = 100;

export interface NotificationResult {
  channel: "gmail";
  ok: boolean;
  error?: string;
}

export interface RowCheckResult {
  title: string;
  status: "matched" | "no_match" | "already_seen" | "download_failed";
  hits: string[];
  pageCount: number;
  needsOcrPages: number[];
  key?: string;
  notifications: NotificationResult[];
  error?: string;
}

export interface WatchRunResult {
  checkedAt: string;
  sourceUrl: string;
  areas: string[];
  rowsFound: number;
  results: RowCheckResult[];
  failed: boolean;
  warnings: string[];
  seenCount: number;
  error?: string;
}

export interface WatchConfig {
  sourceUrl: string;
  defaultAreas: string[];
  gmailConfigured: boolean;
  seenCount: number;
  lastRun: WatchRunResult | null;
}

// In-memory replacement for Python's seen.json state file (container disk is ephemeral).
let seenKeys: string[] = [];
let lastRun: WatchRunResult | null = null;

export function getEnvAreas(): string[] {
  const raw = process.env.AREAS ?? "Model Town";
  const parsed = raw
    .split(",")
    .map((a) => a.trim())
    .filter(Boolean);
  return parsed.length > 0 ? parsed : DEFAULT_AREAS;
}

export function getConfig(): WatchConfig {
  return {
    sourceUrl: GEPCO_URL,
    defaultAreas: getEnvAreas(),
    gmailConfigured: Boolean(
      process.env.GMAIL_USER?.trim() && process.env.GMAIL_APP_PASSWORD?.trim()
    ),
    seenCount: seenKeys.length,
    lastRun,
  };
}

export function getSeenKeys(): string[] {
  return [...seenKeys];
}

export function clearSeenKeys(): void {
  seenKeys = [];
}

export function squash(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function isPdf(buffer: Buffer): boolean {
  return buffer.length >= 4 && buffer.subarray(0, 4).toString("ascii") === "%PDF";
}

class HttpSession {
  private cookies = new Map<string, string>();
  private readonly userAgent = "Mozilla/5.0";

  private storeCookies(headers: Headers): void {
    const setCookies =
      typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [];
    for (const cookieHeader of setCookies) {
      const pair = cookieHeader.split(";", 1)[0];
      const eq = pair.indexOf("=");
      if (eq > 0) {
        const name = pair.slice(0, eq).trim();
        const value = pair.slice(eq + 1).trim();
        this.cookies.set(name, value);
      }
    }
  }

  private cookieHeader(): string | undefined {
    if (this.cookies.size === 0) return undefined;
    return Array.from(this.cookies.entries())
      .map(([name, value]) => `${name}=${value}`)
      .join("; ");
  }

  async get(url: string, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Response> {
    const headers: Record<string, string> = { "User-Agent": this.userAgent };
    const cookie = this.cookieHeader();
    if (cookie) headers.Cookie = cookie;

    const response = await fetch(url, {
      method: "GET",
      headers,
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
    this.storeCookies(response.headers);
    return response;
  }

  async postForm(
    url: string,
    form: Record<string, string>,
    timeoutMs = REQUEST_TIMEOUT_MS
  ): Promise<Response> {
    const headers: Record<string, string> = {
      "User-Agent": this.userAgent,
      "Content-Type": "application/x-www-form-urlencoded",
    };
    const cookie = this.cookieHeader();
    if (cookie) headers.Cookie = cookie;

    const response = await fetch(url, {
      method: "POST",
      headers,
      body: new URLSearchParams(form).toString(),
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
    this.storeCookies(response.headers);
    return response;
  }
}

async function downloadPdfForRow(
  session: HttpSession,
  $: cheerio.CheerioAPI,
  row: AnyNode
): Promise<Buffer | null> {
  const hiddenForm: Record<string, string> = {};
  $("input[type=hidden][name]").each((_, el) => {
    const name = $(el).attr("name");
    if (name) {
      hiddenForm[name] = $(el).attr("value") ?? "";
    }
  });

  const links = $(row).find("a[href]").toArray();
  for (const link of links) {
    const href = $(link).attr("href") ?? "";
    const postback = href.match(/__doPostBack\('([^']*)','([^']*)'/);
    let response: Response;

    if (postback) {
      const form = {
        ...hiddenForm,
        __EVENTTARGET: postback[1],
        __EVENTARGUMENT: postback[2],
      };
      response = await session.postForm(GEPCO_URL, form);
    } else if (!href.startsWith("#") && !href.toLowerCase().startsWith("javascript")) {
      response = await session.get(new URL(href, GEPCO_URL).toString());
    } else {
      continue;
    }

    const buffer = Buffer.from(await response.arrayBuffer());
    if (isPdf(buffer)) {
      return buffer;
    }
  }

  const buttons = $(row)
    .find("input[type=image][name], input[type=submit][name]")
    .toArray();
  for (const btn of buttons) {
    const name = $(btn).attr("name");
    if (!name) continue;
    const type = ($(btn).attr("type") ?? "").toLowerCase();
    const form: Record<string, string> = { ...hiddenForm };

    if (type === "image") {
      form[`${name}.x`] = "1";
      form[`${name}.y`] = "1";
    } else {
      form[name] = $(btn).attr("value") ?? "";
    }

    const response = await session.postForm(GEPCO_URL, form);
    const buffer = Buffer.from(await response.arrayBuffer());
    if (isPdf(buffer)) {
      return buffer;
    }
  }

  return null;
}

async function readPdfPages(
  content: Buffer
): Promise<{ pages: string[]; needsOcrPages: number[] }> {
  const { text } = await extractText(new Uint8Array(content), {
    mergePages: false,
  });
  const needsOcrPages: number[] = [];

  text.forEach((pageText, index) => {
    if (pageText.trim().length < 50) {
      needsOcrPages.push(index + 1);
    }
  });

  return { pages: text, needsOcrPages };
}

export async function sendNotifications(
  title: string,
  message: string
): Promise<NotificationResult[]> {
  const gmailUser = process.env.GMAIL_USER?.trim() ?? "";
  const gmailAppPassword = process.env.GMAIL_APP_PASSWORD?.trim() ?? "";

  if (!gmailUser) {
    return [];
  }

  const results: NotificationResult[] = [];

  if (!gmailAppPassword) {
    results.push({
      channel: "gmail",
      ok: false,
      error: "GMAIL_APP_PASSWORD is not configured.",
    });
  } else {
    try {
      const transporter = nodemailer.createTransport({
        host: "smtp.gmail.com",
        port: 465,
        secure: true,
        connectionTimeout: NOTIFY_TIMEOUT_MS,
        greetingTimeout: NOTIFY_TIMEOUT_MS,
        socketTimeout: NOTIFY_TIMEOUT_MS,
        auth: {
          user: gmailUser,
          pass: gmailAppPassword,
        },
      });
      await transporter.sendMail({
        from: gmailUser,
        to: gmailUser,
        subject: title,
        text: `${message}\n\n${GEPCO_URL}`,
      });
      results.push({ channel: "gmail", ok: true });
    } catch (err) {
      results.push({
        channel: "gmail",
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return results;
}

export interface RunCheckOptions {
  areas?: string[];
  sendNotifications?: boolean;
  ignoreSeen?: boolean;
}

export async function runWatchCheck(
  options: RunCheckOptions = {}
): Promise<WatchRunResult> {
  const checkedAt = new Date().toISOString();
  const areas =
    options.areas && options.areas.length > 0
      ? options.areas.map((a) => a.trim()).filter(Boolean)
      : getEnvAreas();
  const shouldNotify = options.sendNotifications ?? true;
  const ignoreSeen = options.ignoreSeen ?? false;
  const warnings: string[] = [];

  if (
    shouldNotify &&
    (!process.env.GMAIL_USER?.trim() || !process.env.GMAIL_APP_PASSWORD?.trim())
  ) {
    warnings.push(
      "GMAIL_USER or GMAIL_APP_PASSWORD is not configured; email alerts were skipped."
    );
  }

  const session = new HttpSession();
  const results: RowCheckResult[] = [];
  let failed = false;

  try {
    const response = await session.get(GEPCO_URL);
    if (!response.ok) {
      throw new Error(
        `Failed to fetch ${GEPCO_URL}: HTTP ${response.status} ${response.statusText}`
      );
    }

    const html = await response.text();
    const $ = cheerio.load(html);

    const rows = $("tr")
      .toArray()
      .filter((row) => {
        const text = $(row).text();
        return (
          text.toLowerCase().includes("shutdown") &&
          /\d{2}\/\d{2}\/\d{4}/.test(text)
        );
      });

    if (rows.length === 0) {
      warnings.push("No shutdown rows on the page right now.");
    }

    for (const row of rows) {
      const firstCell = $(row).find("td").first();
      const title = firstCell.text().replace(/\s+/g, " ").trim() || "Untitled shutdown row";

      let content: Buffer | null = null;
      try {
        content = await downloadPdfForRow(session, $, row);
      } catch (err) {
        failed = true;
        results.push({
          title,
          status: "download_failed",
          hits: [],
          pageCount: 0,
          needsOcrPages: [],
          notifications: [],
          error: err instanceof Error ? err.message : String(err),
        });
        continue;
      }

      if (!content) {
        failed = true;
        results.push({
          title,
          status: "download_failed",
          hits: [],
          pageCount: 0,
          needsOcrPages: [],
          notifications: [],
          error: "Could not download PDF for this row.",
        });
        continue;
      }

      const hash = createHash("sha256").update(content).digest("hex");
      const key = `${hash}|${areas.join(",")}`;

      if (!ignoreSeen && seenKeys.includes(key)) {
        results.push({
          title,
          status: "already_seen",
          hits: [],
          pageCount: 0,
          needsOcrPages: [],
          key,
          notifications: [],
        });
        continue;
      }

      let pages: string[] = [];
      let needsOcrPages: number[] = [];
      try {
        const parsed = await readPdfPages(content);
        pages = parsed.pages;
        needsOcrPages = parsed.needsOcrPages;
      } catch (err) {
        failed = true;
        results.push({
          title,
          status: "download_failed",
          hits: [],
          pageCount: 0,
          needsOcrPages: [],
          key,
          notifications: [],
          error: `PDF parse failed: ${err instanceof Error ? err.message : String(err)}`,
        });
        continue;
      }

      if (needsOcrPages.length > 0) {
        warnings.push(
          `OCR skipped for "${title}" on page(s) ${needsOcrPages.join(", ")} (text < 50 chars; native Tesseract/PyMuPDF OCR is unavailable in Node.js 22-slim).`
        );
      }

      const hits: string[] = [];
      pages.forEach((text, index) => {
        const pageNumber = index + 1;
        const squashedText = squash(text);
        const lines = text.split(/\r?\n/);

        for (const area of areas) {
          const squashedArea = squash(area);
          if (squashedArea && squashedText.includes(squashedArea)) {
            const matchedLine =
              lines.find((line) => squash(line).includes(squashedArea))?.trim() ?? "";
            hits.push(`${area} (page ${pageNumber}): ${matchedLine}`);
          }
        }
      });

      let notifications: NotificationResult[] = [];
      if (hits.length > 0 && shouldNotify) {
        notifications = await sendNotifications(
          "GEPCO shutdown in your area",
          `${title}\n${hits.join("\n")}`
        );
      }

      if (!seenKeys.includes(key)) {
        seenKeys.push(key);
        if (seenKeys.length > MAX_SEEN_ENTRIES) {
          seenKeys = seenKeys.slice(-MAX_SEEN_ENTRIES);
        }
      }

      results.push({
        title,
        status: hits.length > 0 ? "matched" : "no_match",
        hits,
        pageCount: pages.length,
        needsOcrPages,
        key,
        notifications,
      });
    }

    const summary: WatchRunResult = {
      checkedAt,
      sourceUrl: GEPCO_URL,
      areas,
      rowsFound: rows.length,
      results,
      failed,
      warnings,
      seenCount: seenKeys.length,
    };
    lastRun = summary;
    return summary;
  } catch (err) {
    const summary: WatchRunResult = {
      checkedAt,
      sourceUrl: GEPCO_URL,
      areas,
      rowsFound: 0,
      results,
      failed: true,
      warnings,
      seenCount: seenKeys.length,
      error: err instanceof Error ? err.message : String(err),
    };
    lastRun = summary;
    return summary;
  }
}
