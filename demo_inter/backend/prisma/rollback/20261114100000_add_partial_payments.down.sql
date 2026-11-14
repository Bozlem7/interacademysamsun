-- 20261114100000_add_partial_payments migration'ının GERİ ALINMASI.
--
-- Prisma'da "down" migration yoktur; bu dosya elle çalıştırılır:
--   1) Backend'i durdurun.
--   2) psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f prisma/rollback/20261114100000_add_partial_payments.down.sql
--   3) Eski backend sürümünü (ve eski schema.prisma'yı) yayınlayıp başlatın.
--
-- Tek transaction'dır: herhangi bir adım hata verirse hiçbir şey değişmez.
--
-- ÖN KOŞUL: Yarım kalmış (kısmi ödenmiş) ay kalmamalı. Eski kod "ödeme başına tek aktif gelir
-- kaydı" varsayar; kısmi ödemesi olan ayları önce panelden kapatın ya da tahsilatlarını geri alın.
-- Aşağıdaki kontrol bu durumda işlemi durdurur.

BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "payments" WHERE "status" = 'odenmedi' AND "paid_amount" > 0) THEN
    RAISE EXCEPTION 'Geri alma durduruldu: kismi odenmis (odenmedi + paid_amount > 0) aylar var.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "finance_transactions"
    WHERE "payment_id" IS NOT NULL AND "is_deleted" = false
    GROUP BY "payment_id" HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'Geri alma durduruldu: birden fazla aktif tahsilati olan aylar var (eski tekil index kurulamaz).';
  END IF;
END $$;

-- 3) Yeni log hareketleri eski enum'a sığmaz: yedek tabloya alınır, ana tablodan çıkarılır.
CREATE TABLE "student_payment_logs_partial_backup" AS
  SELECT "id", "student_id", "payment_id", "admin_id", "admin_name",
         "action_type"::text AS "action_type", "amount", "previous_amount", "created_at"
  FROM "student_payment_logs"
  WHERE "action_type" IN ('PARTIAL_PAID', 'AMOUNT_CHANGED');

DELETE FROM "student_payment_logs" WHERE "action_type" IN ('PARTIAL_PAID', 'AMOUNT_CHANGED');

ALTER TABLE "student_payment_logs" DROP COLUMN "previous_amount";

-- PostgreSQL enum değeri silemez: tip yeniden oluşturulur.
DROP INDEX "student_payment_logs_action_type_idx";
ALTER TYPE "PaymentLogAction" RENAME TO "PaymentLogAction_old";
CREATE TYPE "PaymentLogAction" AS ENUM ('PAID', 'REVERTED');
ALTER TABLE "student_payment_logs"
  ALTER COLUMN "action_type" TYPE "PaymentLogAction" USING "action_type"::text::"PaymentLogAction";
DROP TYPE "PaymentLogAction_old";
CREATE INDEX "student_payment_logs_action_type_idx" ON "student_payment_logs"("action_type");

-- 2) "Ödeme başına tek aktif gelir" kısıtı geri kurulur.
CREATE UNIQUE INDEX "finance_transactions_payment_id_active_key"
  ON "finance_transactions"("payment_id") WHERE "is_deleted" = false;

-- 1) Ödenen tutar kolonu kaldırılır. payments.amount'a dokunulmaz: tam ödenmiş aylarda
--    amount = ödenen toplam olduğu için eski kodun beklediği anlamla aynıdır.
ALTER TABLE "payments" DROP CONSTRAINT "payments_paid_amount_range_chk";
ALTER TABLE "payments" DROP COLUMN "paid_amount";

-- Prisma bu migration'ı uygulanmamış saysın.
DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261114100000_add_partial_payments';

COMMIT;
