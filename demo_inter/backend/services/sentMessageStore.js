const fs = require("fs");
const path = require("path");
const { BufferJSON } = require("@whiskeysockets/baileys");

// Gonderdigimiz mesajlarin KALICI defteri. Bir alici cihaz (veliler ya da isletmenin kendi
// telefonu) mesaji cozemeyip "tekrar gonder" istediginde Baileys icerigi getMessage ile bizden
// ister. Baileys'in kendi onbellegi yalnizca bellekte ve 5 dakikalik; telefon saatler sonra
// cevrimici olursa ya da backend yeniden baslarsa istek karsilanamaz ve telefonda
// "Mesaj bekleniyor" kalir. Bu defter diskte durdugu icin ikisinden de etkilenmez.
//
// Her mesaj kendi dosyasinda tutulur (mesaj id -> dosya), boylece es zamanli yazmalar
// birbirini ezmez. Dosyalar once gecici ada yazilip sonra yeniden adlandirilir: surec yazma
// sirasinda oldurulse bile yarim/bozuk dosya kalmaz.
const STORE_DIR = path.resolve(__dirname, "..", "storage", "whatsapp-sent");
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
// Dosya adina guvenle donusebilen mesaj id'leri (WhatsApp id'leri harf/rakamdan olusur).
const SAFE_ID_REGEX = /^[A-Za-z0-9_-]{1,128}$/;

const memory = new Map(); // mesaj id -> { message, at }
let lastPruneAt = 0;

function fileFor(id) {
  return path.join(STORE_DIR, `${id}.json`);
}

function pruneExpired() {
  const now = Date.now();
  lastPruneAt = now;

  for (const [id, entry] of memory) {
    if (now - entry.at > RETENTION_MS) memory.delete(id);
  }

  let names;
  try {
    names = fs.readdirSync(STORE_DIR);
  } catch {
    return; // klasor henuz yok
  }
  for (const name of names) {
    const filePath = path.join(STORE_DIR, name);
    try {
      if (now - fs.statSync(filePath).mtimeMs > RETENTION_MS) fs.unlinkSync(filePath);
    } catch {
      // dosya bu arada silinmis olabilir — onemsiz
    }
  }
}

function pruneIfDue() {
  if (Date.now() - lastPruneAt > PRUNE_INTERVAL_MS) pruneExpired();
}

// sendMessage() sonucunu deftere yazar. Hata firlatmaz: defter yazilamasa bile mesaj
// gonderimi basarili sayilmaya devam etmeli.
function rememberSentMessage(result) {
  const id = result?.key?.id;
  if (!id || !result.message || !SAFE_ID_REGEX.test(id)) return false;
  if (memory.has(id)) return true;

  const at = Date.now();
  memory.set(id, { message: result.message, at });

  try {
    fs.mkdirSync(STORE_DIR, { recursive: true });
    const tmpPath = `${fileFor(id)}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify({ at, message: result.message }, BufferJSON.replacer));
    fs.renameSync(tmpPath, fileFor(id));
  } catch (err) {
    console.error(`[whatsapp][defter] Mesaj diske yazilamadi (id: ${id}), yalnizca bellekte tutuluyor:`, err.message);
  }

  pruneIfDue();
  return true;
}

// Deftere yazilmis mesaji dondurur; yoksa ya da suresi dolmussa undefined.
function findSentMessage(id) {
  if (!id || !SAFE_ID_REGEX.test(id)) return undefined;
  pruneIfDue();

  const cached = memory.get(id);
  if (cached) return cached.message;

  try {
    const entry = JSON.parse(fs.readFileSync(fileFor(id), "utf-8"), BufferJSON.reviver);
    if (!entry?.message || Date.now() - entry.at > RETENTION_MS) return undefined;
    memory.set(id, { message: entry.message, at: entry.at });
    return entry.message;
  } catch {
    return undefined; // dosya yok ya da okunamadi
  }
}

module.exports = {
  rememberSentMessage,
  findSentMessage,
  pruneExpired,
  STORE_DIR,
  RETENTION_MS,
};
