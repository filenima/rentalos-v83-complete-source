// ============================================================
// lib/domains.ts — پیکربندی مرکزی دامنه‌های برند (رنتال)
// ============================================================
// رنتال — استراتژی دامنه:
//   • دامنهٔ canonical (اصلی/سئو): ren.ofoghplus.ir — دامنهٔ فعلیِ لایو
//     سایت؛ همهٔ URLهای canonical (sitemap، robots، JSON-LD، RSS، llms.txt)
//     با این دامنه ساخته می‌شوند.
//     FIX(GSC-3730): قبلاً canonical روی rentalos.ir بود؛ در نتیجه
//     sitemap سروشده از ren.ofoghplus.ir حاوی URLهای کراس‌دامین بود و
//     Search Console هر ۳٬۷۳۰ URL را «خطا» گزارش می‌کرد. دامنهٔ canonical
//     باید همان دامنهٔ لایو + پراپرتی GSC باشد.
//   • دامنه‌های ثانویه: rentalos.ir (دامنهٔ قبلی)، ofoghplus.ir و
//     hoosh.nobatime.ir — همچنان سرو می‌شوند و لینک‌های قدیمی می‌مانند.
//
// این ماژول client-safe است (بدون وابستگی سرور) تا در کامپوننت‌های
// کلاینت هم قابل import باشد.

/** دامنهٔ اصلی برند «رنتال» — منبع canonical برای URLهای سئو (دامنهٔ لایو) */
export const PRIMARY_DOMAIN = "ren.ofoghplus.ir";

/** دامنه‌های ثانویه — دامنهٔ قبلی rentalos.ir + میراث برند قدیم */
export const SECONDARY_DOMAINS: readonly string[] = [
  "rentalos.ir",
  "www.rentalos.ir",
  "ofoghplus.ir",
  "hoosh.nobatime.ir",
];

/** همهٔ دامنه‌های متعلق به این برند (canonical اول) */
export const ALL_BRAND_DOMAINS: readonly string[] = [
  PRIMARY_DOMAIN,
  ...SECONDARY_DOMAINS,
];

/** نرمال‌سازی هاست — حذف پورت/پروتکل برای مقایسه */
function normalizeHost(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^[a-zA-Z]+:\/\//, "")
    .replace(/:\d+$/, "")
    .replace(/\/+$/, "");
}

/**
 * آیا این هاست یکی از دامنه‌های برند است؟
 * (پشتیبانی دودامنه: ofoghplus.ir و hoosh.nobatime.ir)
 */
export function isBrandDomain(host: string): boolean {
  if (!host) return false;
  const normalized = normalizeHost(host);
  return ALL_BRAND_DOMAINS.some((d) => d === normalized);
}

/** دامنهٔ canonical برند — همیشه دامنهٔ اصلی (rentalos.ir) */
export function getCanonicalDomain(): string {
  return PRIMARY_DOMAIN;
}
