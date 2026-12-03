-- Otomatik doğum günü WhatsApp mesajı için çift gönderim koruması: öğrenciye mesajın en son
-- hangi yıl gönderildiği tutulur. NULL = hiç gönderilmedi; mevcut kayıtlar NULL kalır.
ALTER TABLE "students"
  ADD COLUMN "last_birthday_message_year" INTEGER;
