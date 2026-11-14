-- Kısmi ödeme + ödenmemiş ayın tutarını düzenleme.
--
-- Bu migration'dan sonra:
--   payments.amount      = ayın TOPLAM tutarı (ödeme alınırken artık ezilmez)
--   payments.paid_amount = o ay için bugüne kadar tahsil edilen toplam
--   kalan                = amount - paid_amount
-- Durum (status) enum'ı değişmez: "kısmi ödendi" = status 'odenmedi' AND paid_amount > 0.
--
-- Geri alma: prisma/rollback/20261114100000_add_partial_payments.down.sql

-- 1) Ödenen tutar kolonu. Mevcut kayıtlar: 'odendi' → tamamı ödenmiş, 'odenmedi' → hiç ödenmemiş.
ALTER TABLE "payments" ADD COLUMN "paid_amount" DECIMAL(10,2) NOT NULL DEFAULT 0;

UPDATE "payments" SET "paid_amount" = "amount" WHERE "status" = 'odendi';

ALTER TABLE "payments" ADD CONSTRAINT "payments_paid_amount_range_chk"
  CHECK ("paid_amount" >= 0 AND "paid_amount" <= "amount");

-- 2) Aynı ay için birden fazla (kısmi) tahsilat gelir kaydı açılabilmeli: "ödeme başına tek aktif
--    gelir" kısıtı kalkar. Arama için normal index (finance_transactions_payment_id_idx) zaten var.
DROP INDEX "finance_transactions_payment_id_active_key";

-- 3) Denetim kaydı: kısmi ödeme ve tutar değişikliği hareketleri + eski tutar.
ALTER TYPE "PaymentLogAction" ADD VALUE 'PARTIAL_PAID';
ALTER TYPE "PaymentLogAction" ADD VALUE 'AMOUNT_CHANGED';

ALTER TABLE "student_payment_logs" ADD COLUMN "previous_amount" DECIMAL(12,2);
