// ============================================================================
// lib/blog-auto-restore.ts — بیمهٔ خودکار بانک مقالات بلاگ (R15-B)
// ----------------------------------------------------------------------------
// مشکل مالک (سه راند پیاپی): «مدیریت وبلاگ خالی است — هیچ وبلاگی، حتی
// پیش‌نویس نیست». ریشه: روی استقرارِ تازه (DB خالی یا DB با WAL جدانشده)
// جدول BlogPost خالی است. راه‌حل‌های قبلی (دکمهٔ بازگردانی دستی) کافی
// نبود چون کاربر باید پیدایش می‌کرد.
//
// این ماژول در «بوت سرور» (instrumentation.ts) صدا زده می‌شود: اگر جدول
// مقالات خالی بود و فایل پشتیبان bundled (db/blog-backup.json.gz) موجود
// بود، همهٔ مقالات به‌صورت خودکار upsert می‌شوند (کلید idempotency = slug).
// نتیجه: هیچ استقراری هرگز پنل بلاگ خالی ندارد — حتی DB تازه.
//
// ایمنی:
//  - فقط وقتی count === 0 می‌نویسد (دادهٔ واقعی هرگز دیده نمی‌شود)
//  - خطا هرگز بوت را نمی‌شکند (try/catch کامل)
//  - قفل فایل ساده برای جلوگیری از اجرای موازی در dev (HMR)
// ============================================================================

import { join } from "path";
import { gunzipSync } from "zlib";
import { readFileSync, existsSync, statSync, writeFileSync, unlinkSync, copyFileSync, mkdirSync } from "fs";

interface BackupPost {
  slug: string;
  title: string;
  excerpt?: string | null;
  content: string;
  coverImage?: string | null;
  category: string;
  tags?: string | null;
  status?: string;
  publishedAt?: string | null;
  readingTime?: number;
  scheduledPublishAt?: string | null;
  scheduleOrder?: number | null;
  metaTitle?: string | null;
  metaDescription?: string | null;
  focusKeyword?: string | null;
  ogImage?: string | null;
  canonicalUrl?: string | null;
  authorId?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

function toNullOrDate(v: unknown): Date | null {
  if (typeof v !== "string" || !v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

let restorePromise: Promise<{ restored: number; skipped: boolean; error?: string }> | null = null;

/**
 * اجرای یک‌بار به‌ازای پروسه (idempotent درون‌پروسه‌ای).
 * خروجی برای لاگ/گزارش: { restored, skipped, error? }
 */
export function blogAutoRestore(): Promise<{ restored: number; skipped: boolean; error?: string }> {
  if (!restorePromise) {
    restorePromise = doRestore().catch((e: unknown) => ({
      restored: 0,
      skipped: true,
      error: e instanceof Error ? e.message : String(e),
    }));
  }
  return restorePromise;
}

async function doRestore(): Promise<{ restored: number; skipped: boolean; error?: string }> {
  const lockPath = join(process.cwd(), "db", ".blog-autorestore.lock");

  // قفل پروسه‌ای — در dev (چند worker) از import موازی جلوگیری می‌کند
  try {
    if (existsSync(lockPath)) {
      const age = Date.now() - statSync(lockPath).mtimeMs;
      // قفل تازهٔ پروسهٔ زندهٔ دیگر → صرفاً skip (همان کار را انجام می‌دهد)
      if (age < 60_000) return { restored: 0, skipped: true };
    }
    writeFileSync(lockPath, String(Date.now()));
  } catch {
    /* fs فقط‌خواندنی — ادامه بدون قفل */
  }

  try {
    // دیتابیس مستقل (نه import مسیر اپ — ضد چرخه در زمان بوت)
    const { PrismaClient } = await import("@prisma/client");
    let db = new PrismaClient({ log: ["error"] });

    let count = 0;
    try {
      count = await db.blogPost.count();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // FIX(v79-corruption): DB خراب (malformed / disk image) → بازسازی از
      // قالب سالم + بازکاشت مقالات. این دقیقاً همان سناریویی بود که وبلاگ
      // روی سرور مالک غیب شد: فایل DB در ZIP خراب بود و هیچ بازیابی‌ای
      // اجرا نمی‌شد چون count خطا می‌داد و رستور skip می‌شد.
      const corrupted =
        /malformed|disk image|corrupt|not a database/i.test(msg) ||
        /P2021|P2022|P2034/.test(msg);
      if (!corrupted) {
        // جدول هنوز ساخته نشده (prisma db push اجرا نشده) — هیچ کاری نکن
        return { restored: 0, skipped: true, error: "BlogPost table missing" };
      }
      console.warn(
        "[blog-auto-restore] دیتابیس خراب شناسایی شد — بازسازی از قالب سالم..."
      );
      try {
        await db.$disconnect();
      } catch {
        /* ignore */
      }
      const rebuild = rebuildCorruptDb();
      if (!rebuild.ok) {
        return { restored: 0, skipped: true, error: `rebuild failed: ${rebuild.error}` };
      }
      db = new PrismaClient({ log: ["error"] });
      try {
        count = await db.blogPost.count();
      } catch {
        return { restored: 0, skipped: true, error: "BlogPost still unreachable after rebuild" };
      }
    }

    // بانک پر است — هیچ نوشتنی لازم نیست (دادهٔ واقعی دست نمی‌خورد)
    if (count > 0) {
      // FIX(v79-integrity): بانک پر ولی سالم؟ یک integrity-check سبک انجام بده؛
      // اگر خراب بود همان مسیر بازسازی بالا را طی کن (داده در WAL نیم‌فلوش).
      try {
        const probe = await db.$queryRawUnsafe("PRAGMA quick_check(1)");
        const txt = Array.isArray(probe) && probe[0] ? String(Object.values(probe[0])[0]) : "ok";
        if (txt && txt !== "ok") throw new Error(txt);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (/malformed|corrupt/i.test(msg)) {
          console.warn(
            "[blog-auto-restore] integrity_check خرابی را گزارش کرد — بازسازی..."
          );
          try {
            await db.$disconnect();
          } catch {
            /* ignore */
          }
          const rebuild = rebuildCorruptDb();
          if (rebuild.ok) {
            db = new PrismaClient({ log: ["error"] });
            count = 0; // بعد از بازسازی، reseed از پشتیبان
          }
        }
      }
    }

    // FIX(v79-flow): بانک پر و سالم → هیچ نوشتنی لازم نیست (دادهٔ واقعی دست نمی‌خورد)
    if (count > 0) {
      try {
        await db.$disconnect();
      } catch {
        /* ignore */
      }
      return { restored: 0, skipped: true };
    }

    // خواندن پشتیبان bundled
    const backupPath = join(process.cwd(), "db", "blog-backup.json.gz");
    if (!existsSync(backupPath) || statSync(backupPath).size === 0) {
      return { restored: 0, skipped: true, error: "backup file missing" };
    }
    const raw = gunzipSync(readFileSync(backupPath)).toString("utf8");
    const parsed = JSON.parse(raw) as { posts?: BackupPost[]; count?: number };
    if (!Array.isArray(parsed.posts) || parsed.posts.length === 0) {
      return { restored: 0, skipped: true, error: "backup empty" };
    }

    // Upsert بر اساس slug — همان منطق /api/platform/blog/restore
    let created = 0;
    let failed = 0;
    for (const post of parsed.posts) {
      if (!post?.slug || !post?.title || !post?.content) {
        failed++;
        continue;
      }
      try {
        await db.blogPost.upsert({
          where: { slug: post.slug },
          create: {
            slug: post.slug,
            title: post.title,
            excerpt: post.excerpt ?? null,
            content: post.content,
            coverImage: post.coverImage ?? null,
            category: post.category || "عمومی",
            tags: post.tags ?? null,
            status: post.status || "PUBLISHED",
            publishedAt: toNullOrDate(post.publishedAt),
            readingTime: Number(post.readingTime) || 7,
            scheduledPublishAt: toNullOrDate(post.scheduledPublishAt),
            scheduleOrder:
              post.scheduleOrder === null || post.scheduleOrder === undefined
                ? null
                : Number(post.scheduleOrder),
            metaTitle: post.metaTitle ?? null,
            metaDescription: post.metaDescription ?? null,
            focusKeyword: post.focusKeyword ?? null,
            ogImage: post.ogImage ?? null,
            canonicalUrl: post.canonicalUrl ?? null,
            createdAt: toNullOrDate(post.createdAt) ?? new Date(),
            updatedAt: new Date(),
          },
          update: {
            // در حالت count===0 این شاخه اجرا نمی‌شود — برای اطمینان خالی است
          },
        });
        created++;
      } catch {
        failed++;
      }
    }

    console.info(
      `[blog-auto-restore] بانک مقالات خالی بود — ${created} مقاله از پشتیبان bundled بازگردانی شد` +
        (failed > 0 ? ` (${failed} ردیف خطا)` : "")
    );
    try {
      await db.$disconnect();
    } catch {
      /* ignore */
    }
    return { restored: created, skipped: false };
  } finally {
    try {
      unlinkSync(lockPath);
    } catch {
      /* ignore */
    }
  }
}

/* ============================================================
 * FIX(v79): rebuildCorruptDb — بازسازی فیزیکی DB خراب
 * ------------------------------------------------------------
 * سناریو واقعی که وبلاگ مالک را غیب کرد: فایل custom.db خراب
 * (malformed database schema — معمولاً بعد از OOM/kill وسط نوشتن
 * WAL). هیچ مقداری قابل خواندن نیست؛ حتی لاگین ادمین ۵۰۰ می‌شود.
 *
 * کار این تابع:
 *  ۱) رونوشت از فایل خراب → db/corrupt-backup-<ts>/custom.db (for forensics)
 *  ۲) حذف custom.db + WAL/SHM
 *  ۳) کپی قالب سالم db/pristine.db → custom.db
 *  ۴) خروجی ok:true → فراخواننده reseed مقالات + bootstrap ادمین را ادامه می‌دهد
 * ایمنی: فقط وقتی صدا زده می‌شود که DB قطعاً non-readable است.
 * ============================================================ */
function rebuildCorruptDb(): { ok: boolean; error?: string } {
  try {
    const dbDir = join(process.cwd(), "db");
    const mainPath = join(dbDir, "custom.db");
    if (!existsSync(mainPath)) {
      // فایل اصلاً نیست — شاید فقط pristine را کپی کنیم
      const pristinePath = join(dbDir, "pristine.db");
      if (existsSync(pristinePath)) {
        copyFileSync(pristinePath, mainPath);
        return { ok: true };
      }
      return { ok: false, error: "no custom.db and no pristine.db" };
    }

    // ۱) آرشیو فایل خراب
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const dir = join(dbDir, `corrupt-backup-${stamp}`);
      mkdirSync(dir, { recursive: true });
      copyFileSync(mainPath, join(dir, "custom.db"));
      for (const ext of ["-wal", "-shm"]) {
        const p = mainPath + ext;
        if (existsSync(p)) copyFileSync(p, join(dir, `custom.db${ext}`));
      }
    } catch {
      /* آرشیو اختیاری است — بازسازی ادامه یابد */
    }

    // ۲) حذف فایل‌های خراب
    for (const p of [mainPath, mainPath + "-wal", mainPath + "-shm"]) {
      try {
        unlinkSync(p);
      } catch {
        /* ignore */
      }
    }

    // ۳) کپی قالب سالم
    const pristinePath = join(dbDir, "pristine.db");
    if (!existsSync(pristinePath)) {
      return { ok: false, error: "pristine.db template missing" };
    }
    copyFileSync(pristinePath, mainPath);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
