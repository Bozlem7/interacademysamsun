const cron = require("node-cron");
const { PrismaClient } = require("@prisma/client");
const { sendTextMessage, sanitizePhoneNumber } = require("../services/whatsappService");
const { getNotifyRecipients } = require("../services/notifyRecipients");

const prisma = new PrismaClient();

function stripSeedTag(fullName) {
  return fullName.replace(/\s*\[seed\]\s*$/i, "").trim();
}

// Alıcı etiketi (getNotifyRecipients) -> o kişinin ad soyadının tutulduğu öğrenci alanı.
const RECIPIENT_NAME_FIELD = {
  Anne: "motherName",
  Baba: "fatherName",
  "Vasi/Yakın": "emergencyName",
};

const VOWELS = "aıoueiöü";

// Türkçe tamlayan eki ('nın/'nin/'nun/'nün, ünsüzle bitince 'ın/'in/'un/'ün), son ünlüye göre
// büyük/küçük ünlü uyumuyla seçilir: "Kaya'nın", "Ali'nin", "Ergül'ün", "Akdeniz'in".
function genitiveSuffix(name) {
  const lower = name.toLocaleLowerCase("tr-TR");
  const lastVowel = [...lower].reverse().find((ch) => VOWELS.includes(ch));
  if (!lastVowel) return "'in";
  const endsWithVowel = VOWELS.includes(lower[lower.length - 1]);
  const harmony = { a: "ı", ı: "ı", e: "i", i: "i", o: "u", u: "u", ö: "ü", ü: "ü" }[lastVowel];
  return `'${endsWithVowel ? "n" : ""}${harmony}n`;
}

// Veli adı boşsa selamlama genel kalır ("Merhaba Sayın Velimiz,").
function buildBirthdayMessage(guardianName, studentName) {
  const greetingName = (guardianName || "").trim() || "Sayın Velimiz";
  return `Merhaba ${greetingName}, bugün sporcumuz ${studentName}${genitiveSuffix(studentName)} doğum günü! 🎂⚽ Inter Academy Türkiye Samsun ailesi olarak evladınızın yeni yaşını en içten dileklerimizle kutluyor; sağlıklı, mutlu ve başarılarla dolu bir yıl diliyoruz. 🎉`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// WhatsApp ban/spam riskine karşı ardışık gönderimler arasına 3-7 sn rastgele bekleme (aidat cron'uyla aynı).
function randomJitterMs() {
  return Math.floor(3000 + Math.random() * 4000);
}

function isLeapYear(year) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

// "Bugün"ün takvim gününü (yıl/ay/gün) sunucu saat diliminden bağımsız olarak İstanbul'a göre verir.
function getIstanbulToday(referenceDate = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Istanbul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(referenceDate);
  const pick = (type) => Number(parts.find((p) => p.type === type).value);
  return { year: pick("year"), month: pick("month"), day: pick("day") };
}

// Bugün doğum günü olan ay/gün çiftleri. 29 Şubat doğumlular artık olmayan yıllarda 28 Şubat'ta
// kutlanır (28 Şubat'ın hemen ertesi 1 Mart'ta ikinci kez gitmesin diye tek kural seçildi).
function getBirthdayMonthDays(today) {
  const pairs = [{ month: today.month, day: today.day }];
  if (today.month === 2 && today.day === 28 && !isLeapYear(today.year)) {
    pairs.push({ month: 2, day: 29 });
  }
  return pairs;
}

// Bugün ay+gün eşleşen AKTİF ve bu yıl henüz mesaj gitmemiş öğrencileri bulur (yıl göz ardı edilir).
// dob bir DATE kolonudur, EXTRACT zaman dilimi kaymasından etkilenmez.
async function findBirthdayStudents(today) {
  const pairs = getBirthdayMonthDays(today);
  const rows = [];
  for (const { month, day } of pairs) {
    const found = await prisma.$queryRaw`
      SELECT id FROM students
      WHERE status = 'ACTIVE'
        AND EXTRACT(MONTH FROM dob) = ${month}
        AND EXTRACT(DAY FROM dob) = ${day}
        AND (last_birthday_message_year IS NULL OR last_birthday_message_year < ${today.year})
    `;
    rows.push(...found);
  }
  if (rows.length === 0) return [];
  return prisma.student.findMany({ where: { id: { in: rows.map((r) => r.id) } } });
}

// Doğum günü mesajı taraması. Çift gönderim koruması: göndermeden ÖNCE "bu yıl gönderildi" işareti
// tek bir koşullu UPDATE ile atomik olarak alınır (sunucu yeniden başlasa, cron iki kez tetiklense
// veya iki süreç çalışsa bile yalnızca biri count=1 alır). Hiçbir alıcıya ulaşılamazsa işaret geri
// alınır; böylece gün içinde (ör. WhatsApp bağlantısı koptuysa) tekrar denenebilir.
async function checkBirthdaysAndNotify(referenceDate = new Date()) {
  const today = getIstanbulToday(referenceDate);
  const students = await findBirthdayStudents(today);

  console.log(
    `[Doğum Günü Cron] Tetiklendi. Tarih: ${today.day}.${today.month}.${today.year}. Doğum günü olan öğrenci sayısı: ${students.length}`
  );

  let notifiedCount = 0;
  let skippedCount = 0;

  for (const student of students) {
    const name = stripSeedTag(student.fullName);

    const validRecipients = getNotifyRecipients(student).filter(({ phone }) => {
      if (sanitizePhoneNumber(phone)) return true;
      console.warn(`[birthday] ${name} icin gecersiz telefon atlandi: "${phone}"`);
      return false;
    });
    if (validRecipients.length === 0) {
      console.warn(`[birthday] ${name} icin bildirim isaretli/gecerli telefonlu veli bulunamadi, atlandi.`);
      skippedCount++;
      continue;
    }

    const claim = await prisma.student.updateMany({
      where: {
        id: student.id,
        status: "ACTIVE",
        OR: [{ lastBirthdayMessageYear: null }, { lastBirthdayMessageYear: { lt: today.year } }],
      },
      data: { lastBirthdayMessageYear: today.year },
    });
    if (claim.count === 0) continue; // başka bir tetikleme bu yıl için zaten aldı

    await sleep(randomJitterMs());

    let anySent = false;
    for (const { label, phone } of validRecipients) {
      // Mesaj alıcıya göre kişiselleştirilir: "Merhaba {veli ad soyad}, ..."
      const message = buildBirthdayMessage(student[RECIPIENT_NAME_FIELD[label]], name);
      try {
        const result = await sendTextMessage(phone, message);
        if (result.success) anySent = true;
        else console.error(`[birthday] ${name} icin mesaj gonderilemedi:`, result.error);
      } catch (error) {
        console.error(`[birthday] ${name} icin beklenmeyen gonderim hatasi:`, error);
      }
    }

    if (anySent) {
      notifiedCount++;
    } else {
      // Hiç ulaşılamadı: işareti geri al ki aynı gün/yıl içinde yeniden denenebilsin.
      await prisma.student.updateMany({
        where: { id: student.id, lastBirthdayMessageYear: today.year },
        data: { lastBirthdayMessageYear: student.lastBirthdayMessageYear },
      });
      skippedCount++;
    }
  }

  console.log(
    `[birthday] Doğum günü olan: ${students.length}, mesaj gonderilen: ${notifiedCount}, atlanan/basarisiz: ${skippedCount}`
  );
  return { scanned: students.length, notifiedCount, skippedCount };
}

function startBirthdayMessageCron() {
  // Aidat cron'uyla aynı yaklaşım: sunucu saati UTC olsa bile "Europe/Istanbul" verildiği için
  // her gün 10:00 TR'de çalışır.
  cron.schedule(
    "0 10 * * *",
    async () => {
      try {
        await checkBirthdaysAndNotify();
      } catch (error) {
        console.error("[birthday] Cron calisirken hata olustu:", error);
      }
    },
    {
      scheduled: true,
      timezone: "Europe/Istanbul",
    }
  );

  console.log("[birthday] Cron job kaydedildi: her gun 10:00 (Europe/Istanbul)");
}

module.exports = {
  startBirthdayMessageCron,
  checkBirthdaysAndNotify,
  buildBirthdayMessage,
  genitiveSuffix,
  getIstanbulToday,
  getBirthdayMonthDays,
};
