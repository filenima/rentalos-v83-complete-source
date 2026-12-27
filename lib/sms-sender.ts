// ارسال پیامک از طریق Kavenegar یا Faraz SMS — هوش
//
// پشتیبانی از سه پروایدر اصلی ایرانی:
// - Kavenegar: https://api.kavenegar.com/v1/{KEY}/sms/send.json
// - Faraz (ippanel): https://ippanel.com/api/select
// - MeliPayamak: https://rest.melipayamak.com/api/SendSMS
//
// FEAT-B — پیکربندی DB-first:
// اولویت هر فیلد (provider/apiKey/sender):
//   ۱) تنظیمات DB (SystemSettings کلید sms_settings — قابل ویرایش از پنل سوپرادمین
//      از طریق PATCH /api/platform/settings با body.sms)
//   ۲) متغیرهای محیطی SMS_PROVIDER / SMS_API_KEY / SMS_SENDER (fallback)
//   ۳) هیچ‌کدام → حالت mock (فقط console.log)
//
// در حالت mock (پیکربندی ناقص)، پیامک واقعی ارسال نمی‌شود و در console چاپ می‌شود.

import { getSmsSettings, type SmsSettings } from "@/lib/system-settings";

export interface SendSMSParams {
 to: string; // شماره موبایل (۹۸۹123456789 یا 09123456789)
 message: string;
 templateId?: string; // قالب Kavenegar (verify/lookup)
}

export interface SendSMSResult {
 success: boolean;
 messageId?: string;
 error?: string;
 mock?: boolean;
 provider?: string;
}

type Provider = "kavenegar" | "faraz" | "melipayamak" | "mock";

/** نرمال‌سازی نام پروایدر — فقط سه پروایدر پشتیبانی‌شده؛ ورودی نامعتبر → null */
function normalizeProvider(p?: string | null): Provider | null {
 const v = (p || "").trim().toLowerCase();
 if (v === "kavenegar" || v === "faraz" || v === "melipayamak") return v;
 return null;
}

// ─────────────────────────────────────────────────────────────
// FEAT-B: پیکربندی حل‌شده (DB → env → mock)
// ─────────────────────────────────────────────────────────────
export interface ResolvedSmsConfig {
 provider: Provider; // "mock" یعنی پیکربندی کامل نیست
 apiKey: string;
 sender: string;
 source: "db" | "env" | "none"; // apiKey از کجا آمده
}

/**
 * حل‌کنندهٔ پیکربندی ارسال — DB-first.
 * برای هر فیلد: مقدار DB (sms_settings) اگر معتبر/پر باشد، وگرنه env.
 * اگر provider نهایی معتبر نباشد یا apiKey خالی باشد → mock.
 */
async function resolveSmsConfig(): Promise<ResolvedSmsConfig> {
 let db: SmsSettings | null = null;
 try {
 db = await getSmsSettings();
 } catch {
 // خطای خواندن تنظیمات DB نباید ارسال را بشکند → مثل حالت خالی
 }
 const provider: Provider =
 normalizeProvider(db?.provider) ??
 normalizeProvider(process.env.SMS_PROVIDER) ??
 "mock";
 const dbKey = (db?.apiKey || "").trim();
 const envKey = (process.env.SMS_API_KEY || "").trim();
 const apiKey = dbKey || envKey;
 const sender = ((db?.sender || "").trim() || (process.env.SMS_SENDER || "").trim());
 const source: ResolvedSmsConfig["source"] = dbKey ? "db" : envKey ? "env" : "none";

 if (provider === "mock" || !apiKey) {
 return { provider: "mock", apiKey: "", sender, source };
 }
 return { provider, apiKey, sender, source };
}

// ─────────────────────────────────────────────────────────────
// FEAT-B: اسنپ‌شات DB برای پاسخ‌های sync
// isSmsConfigured() sync است (مصرف‌کنندهٔ موجود: /api/crm/bulk-sms) و نمی‌تواند
// DB را await کند؛ یک snapshot کوتاه‌عمر (TTL ۶۰s) از sms_settings نگه می‌داریم که
// به‌صورت fire-and-forget تازه می‌شود. اولین فراخوانی ممکن است فقط env را ببیند؛
// از فراخوانی دوم به بعد مقدار DB هم دیده می‌شود.
// ─────────────────────────────────────────────────────────────
const DB_SNAPSHOT_TTL_MS = 60_000;
let dbSnapshot: SmsSettings | null = null;
let dbSnapshotAt = 0;

function snapshotDbSmsSettings(): SmsSettings | null {
 const now = Date.now();
 if (now - dbSnapshotAt > DB_SNAPSHOT_TTL_MS) {
 dbSnapshotAt = now;
 void getSmsSettings()
 .then((s) => {
 dbSnapshot = s;
 })
 .catch(() => {
 /* ignore */
 });
 }
 return dbSnapshot;
}

function isConfigured(): boolean {
 // env
 if (
 process.env.SMS_API_KEY &&
 process.env.SMS_SENDER &&
 normalizeProvider(process.env.SMS_PROVIDER) !== null
 ) {
 return true;
 }
 // DB (اسنپ‌شات)
 const db = snapshotDbSmsSettings();
 if (
 db &&
 normalizeProvider(db.provider) !== null &&
 (db.apiKey || "").trim() !== ""
 ) {
 return true;
 }
 return false;
}

/**
 * نسخه‌ی exportشده برای استفاده در API routes — آیا سرویس پیامک پیکربندی شده؟
 * (DB sms_settings یا env — الگوی DB-first مثل sendSMS)
 * اگر false باشد، sendSMS در حالت mock فقط console.log می‌زند و پیامک واقعی ارسال نمی‌شود.
 */
export function isSmsConfigured(): boolean {
 return isConfigured();
}

/**
 * نرمال‌سازی شماره موبایل به فرمت 989123456789 (Kavenegar/Faraz)
 */
function normalizePhone(phone: string): string | null {
 const digits = phone.replace(/\D/g, "");
 // 09123456789 → 989123456789
 if (digits.startsWith("09") && digits.length === 11) {
 return `98${digits.slice(1)}`;
 }
 // 989123456789
 if (digits.startsWith("98") && digits.length >= 12) {
 return digits;
 }
 // +989123456789
 if (digits.startsWith("98")) {
 return digits;
 }
 return null;
}

export function isValidPhone(phone: string): boolean {
 return normalizePhone(phone) !== null;
}

/**
 * ارسال پیامک با پروایدر پیکربندی‌شده (DB-first)
 */
export async function sendSMS(
 params: SendSMSParams
): Promise<SendSMSResult> {
 const to = normalizePhone(params.to);
 if (!to) {
 return {
 success: false,
 error: "شماره موبایل نامعتبر است (فرمت موردنظر: 09123456789)",
 };
 }

 const cfg = await resolveSmsConfig();

 if (cfg.provider === "mock") {
 const mockId = `mock-sms-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
 console.log(
 `[SMS MOCK] To: ${to} | Message: ${params.message.slice(0, 100)}`
 );
 return {
 success: true,
 messageId: mockId,
 mock: true,
 provider: "mock",
 };
 }

 try {
 if (cfg.provider === "kavenegar") {
 return await sendKavenegar(to, params, cfg.apiKey, cfg.sender);
 }
 if (cfg.provider === "faraz") {
 return await sendFaraz(to, params, cfg.apiKey, cfg.sender);
 }
 if (cfg.provider === "melipayamak") {
 return await sendMeliPayamak(to, params, cfg.apiKey, cfg.sender);
 }
 return {
 success: false,
 error: "پروایدر پشتیبانی نمی‌شود",
 };
 } catch (error) {
 const message = error instanceof Error ? error.message : "خطای ناشناخته";
 console.error("Send SMS error:", message);
 return {
 success: false,
 error: message,
 provider: cfg.provider,
 };
 }
}

/**
 * Kavenegar SMS Gateway
 * https://api.kavenegar.com/v1/{KEY}/sms/send.json
 * params: receptor, message, sender, template (optional for verify/lookup)
 * FEAT-B: apiKey/sender به‌صورت پارامتر پاس می‌شوند (پیکربندی حل‌شدهٔ DB/env)
 */
async function sendKavenegar(
 to: string,
 params: SendSMSParams,
 apiKey: string,
 sender: string
): Promise<SendSMSResult> {
 if (params.templateId) {
 // استفاده از verify/lookup برای قالب‌های تأیید شده
 const url = `https://api.kavenegar.com/v1/${apiKey}/verify/lookup.json`;
 const urlObj = new URL(url);
 urlObj.searchParams.set("receptor", to);
 urlObj.searchParams.set("template", params.templateId);
 // پارامترهای قالب (token1, token2,...) — ما message را به‌عنوان token1 می‌فرستیم
 urlObj.searchParams.set("token1", params.message.slice(0, 100));
 const res = await fetch(urlObj.toString(), { method: "GET" });
 const json = await res.json();
 if (json?.return?.status !== 200) {
 return {
 success: false,
 error: json?.return?.message || "خطای Kavenegar",
 provider: "kavenegar",
 };
 }
 const msgId = json?.entries?.[0]?.messageid ?? String(Date.now());
 return {
 success: true,
 messageId: String(msgId),
 provider: "kavenegar",
 };
 }

 // ارسال ساده
 const url = `https://api.kavenegar.com/v1/${apiKey}/sms/send.json`;
 const res = await fetch(url, {
 method: "POST",
 headers: { "Content-Type": "application/x-www-form-urlencoded" },
 body: new URLSearchParams({
 receptor: to,
 message: params.message,
 sender: sender || "",
 }),
 });
 const json = await res.json();
 if (json?.return?.status !== 200) {
 return {
 success: false,
 error: json?.return?.message || "خطای Kavenegar",
 provider: "kavenegar",
 };
 }
 const msgId = json?.entries?.[0]?.messageid ?? String(Date.now());
 return {
 success: true,
 messageId: String(msgId),
 provider: "kavenegar",
 };
}

/**
 * Faraz SMS Gateway (ippanel)
 * https://ippanel.com/api/select
 * body: { op: "send", uname, pass, from, to, message }
 * FEAT-B: apiKey/sender به‌صورت پارامتر پاس می‌شوند (پیکربندی حل‌شدهٔ DB/env)
 */
async function sendFaraz(
 to: string,
 params: SendSMSParams,
 apiKey: string,
 sender: string
): Promise<SendSMSResult> {
 // Faraz معمولاً username:password در یک رشته با ":" می‌آید؛ کلید را به‌صورت username:password در نظر می‌گیریم
 const [uname, pass] = apiKey.includes(":")
 ? apiKey.split(":")
 : [apiKey, apiKey];

 const body = {
 op: "send",
 uname,
 pass,
 from: sender || "",
 to: [to],
 message: params.message,
 };

 const res = await fetch("https://ippanel.com/api/select", {
 method: "POST",
 headers: { "Content-Type": "application/json" },
 body: JSON.stringify(body),
 });
 const text = await res.text();
 // پاسخ Faraz معمولاً یک عدد بزرگ است (شناسه پیام) یا JSON با خطا
 const idMatch = text.match(/"?(-?\d+)"?/);
 if (idMatch && !text.includes("error")) {
 return {
 success: true,
 messageId: idMatch[1],
 provider: "faraz",
 };
 }
 // تلاش برای parse JSON
 try {
 const json = JSON.parse(text);
 if (json?.status === 0 || json?.error) {
 return {
 success: false,
 error: json?.error || json?.message || "خطای Faraz",
 provider: "faraz",
 };
 }
 if (json?.messageid) {
 return {
 success: true,
 messageId: String(json.messageid),
 provider: "faraz",
 };
 }
 } catch {
 // ignored
 }
 return {
 success: false,
 error: `پاسخ نامعتبر از Faraz: ${text.slice(0, 200)}`,
 provider: "faraz",
 };
}

/**
 * MeliPayamak SMS Gateway
 * https://rest.melipayamak.com/api/Send/Simple/{username}/{password}/{to}/{from}/{text}
 * یا با POST: https://rest.melipayamak.com/api/SendSMS
 * body: { to, from, text, username, password }
 * FEAT-B: apiKey/sender به‌صورت پارامتر پاس می‌شوند (پیکربندی حل‌شدهٔ DB/env)
 */
async function sendMeliPayamak(
 to: string,
 params: SendSMSParams,
 apiKey: string,
 sender: string
): Promise<SendSMSResult> {
 // ملی‌پیامک: username و password با ":" جدا می‌شوند
 const [uname, pass] = apiKey.includes(":") ? apiKey.split(":") : [apiKey, ""];

 // روش REST (POST به api/SendSMS)
 const res = await fetch("https://rest.melipayamak.com/api/SendSMS", {
 method: "POST",
 headers: { "Content-Type": "application/json" },
 body: JSON.stringify({
 to,
 from: sender,
 text: params.message,
 username: uname,
 password: pass,
 }),
 });
 const json = await res.json();
 // پاسخ ملی‌پیامک: { Value: "messageId", Status: "ok" } یا { Value: null, Status: "error" }
 if (json?.Value && json?.Status === "ok" || (json?.Value && typeof json.Value === "string")) {
 return {
 success: true,
 messageId: String(json.Value),
 provider: "melipayamak",
 };
 }
 return {
 success: false,
 error: json?.StrRecStatus || json?.Status || "خطای ملی‌پیامک",
 provider: "melipayamak",
 };
}

/**
 * تست اتصال به پروایدر (بدون ارسال پیامک واقعی)
 * FEAT-B: از پیکربندی حل‌شدهٔ DB-first استفاده می‌کند
 */
export async function testSmsConnection(): Promise<{
 ok: boolean;
 mock: boolean;
 provider: string;
 source?: "db" | "env" | "none";
 error?: string;
}> {
 const cfg = await resolveSmsConfig();
 if (cfg.provider === "mock") {
 return { ok: true, mock: true, provider: "mock", source: cfg.source };
 }
 // فقط برقراری اتصال اینترنت را تست می‌کنیم (بدون ارسال واقعی)
 try {
 if (cfg.provider === "kavenegar") {
 const res = await fetch(
 `https://api.kavenegar.com/v1/${cfg.apiKey}/account/info.json`,
 { method: "GET" }
 );
 const json = await res.json();
 if (json?.return?.status === 200) {
 return { ok: true, mock: false, provider: "kavenegar", source: cfg.source };
 }
 return {
 ok: false,
 mock: false,
 provider: "kavenegar",
 source: cfg.source,
 error: json?.return?.message || "خطای احراز هویت",
 };
 }
 // برای Faraz/MeliPayamak — فقط بررسی وجود کلید
 return { ok: true, mock: false, provider: cfg.provider, source: cfg.source };
 } catch (error) {
 const message = error instanceof Error ? error.message : "خطا";
 return { ok: false, mock: false, provider: cfg.provider, source: cfg.source, error: message };
 }
}
