const {
  default: makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
} = require("@whiskeysockets/baileys");
const qrcode = require("qrcode");
const pino = require("pino");
const fs = require("fs");
const path = require("path");
const EventEmitter = require("events");
const sentMessageStore = require("./sentMessageStore");

// Baileys'in oturum verisi (Signal protokolu anahtarlari) WPPConnect'in Chromium tarayici
// profiliyle uyumsuz oldugu icin bilerek ayri, yeni bir klasor kullaniliyor. Mutlak yol:
// PM2/Docker restart'larinda calisma dizini degisse bile oturum ayni yerde kalir.
const SESSION_DIR = path.resolve(__dirname, "..", "storage", "baileys-auth");

// Eslesmemis (QR bekleyen) durumda en fazla bu kadar QR uretilir; sonra uretim DURUR ve
// yonetici panelden "Yeniden Bağlan"a basana kadar beklenir. Eskiden bu sayi yalnizca ekranda
// gosteriliyordu, uretim panelde kimse yokken de suresiz devam ediyordu.
const MAX_QR_ATTEMPTS = 5;
const MAX_RECONNECT_ATTEMPTS = 8;
const BACKOFF_BASE_MS = 2000;
const BACKOFF_MAX_MS = 60000;
// Yavas/yuksek gecikmeli aglarda Baileys'in varsayilan 20sn baglanti timeout'u yetersiz
// kalabiliyor — WebSocket el sikismasi ve ilk sorgular icin daha genis bir pencere.
const CONNECT_TIMEOUT_MS = 120000;
const DEFAULT_QUERY_TIMEOUT_MS = 90000;
// Teshis gecmisinde en fazla bu kadar adim tutulur (bellek sisirmesin diye).
const MAX_DIAGNOSTIC_HISTORY = 30;

// "Mesaj bekleniyor" sorununu erken fark etmek icin sayaclar (surec basladigindan beri).
// Saglikli bir kurulumda ownDeviceRetryRequests sifirda kalir ya da cok seyrek artar; duzenli
// artiyorsa isletmenin kendi telefonu gonderdigimiz mesajlari yine cozemiyor demektir.
const health = {
  // Isletmenin KENDI cihazlarindan (telefon/WhatsApp Web) gelen "tekrar gonder" istekleri.
  ownDeviceRetryRequests: 0,
  // Alicilarin (velilerin) cihazlarindan gelen "tekrar gonder" istekleri.
  recipientRetryRequests: 0,
  // Istek geldi ama mesaj ne Baileys onbelleginde ne de kalici defterde bulunabildi.
  unansweredRetryRequests: 0,
  lastRetryRequestAt: null,
};

// Alici/telefon bir mesaji cozemeyip "tekrar gonder" (retry) istediginde Baileys once kendi
// 5 dakikalik bellek onbellegine bakar, orada bulamazsa icerigi getMessage ile bizden ister.
// Icerik diskteki kalici defterden (services/sentMessageStore.js) okunur.
async function getMessage(key) {
  const message = sentMessageStore.findSentMessage(key?.id);
  if (!message) health.unansweredRetryRequests += 1;
  console.log(
    `[whatsapp][retry] Mesaj kalici defterden istendi (id: ${key?.id ?? "?"}) -> ${
      message ? "bulundu, yeniden iletiliyor" : "defterde YOK (7 gunden eski ya da hic kaydedilmemis), iletilemez"
    }`
  );
  return message;
}

function userPartOfJid(jid) {
  return String(jid || "").split("@")[0].split(":")[0];
}

// WhatsApp'tan gelen ham "tekrar gonder" (retry) makbuzlarini sayar ve loglar. Baileys'in kendi
// isleyisine DOKUNMAZ — yalnizca teshis. Kimin istedigi (kendi telefonumuz mu, bir veli mi)
// buradan anlasilir; numaralar loga yazilmaz.
function trackRetryReceipt(sock, node) {
  if (node?.attrs?.type !== "retry") return;
  const requester = userPartOfJid(node.attrs.participant || node.attrs.from);
  const ownUsers = [userPartOfJid(sock.user?.id), userPartOfJid(sock.user?.lid)].filter(Boolean);
  const fromOwnDevice = ownUsers.includes(requester);

  if (fromOwnDevice) health.ownDeviceRetryRequests += 1;
  else health.recipientRetryRequests += 1;
  health.lastRetryRequestAt = Date.now();

  console.warn(
    `[whatsapp][retry] Tekrar gonderme istegi (id: ${node.attrs.id ?? "?"}) — isteyen: ${
      fromOwnDevice ? "KENDI CIHAZIMIZ (telefon mesaji cozememis)" : "alici cihazi"
    }. Toplam: kendi=${health.ownDeviceRetryRequests}, alici=${health.recipientRetryRequests}, karsilanamayan=${health.unansweredRetryRequests}`
  );
}

const stateEmitter = new EventEmitter();
// Baileys'in kendi uyarilari (sifre cozme hatalari, oturum yenileme, akis hatalari) eskiden
// tamamen kapaliydi ("silent"); sorun aninda hicbir iz kalmiyordu. Artik "warn" ve ustu,
// zaman damgasiyla stdout'a (PM2 loguna) yazilir. Gerekirse WA_LOG_LEVEL=debug ile acilabilir.
const logger = pino({
  level: process.env.WA_LOG_LEVEL || "warn",
  timestamp: pino.stdTimeFunctions.isoTime,
  base: { src: "baileys" },
});

let whatsappClient = null;
// Sadece "open" olunca degil, sock olusturulur olusmaz set edilir — reconnect oncesi eskisini
// kapatabilmek icin. Baileys'in bilinen bir sorunu: onceki socket tam sonlanmadan yenisi
// acilirsa WhatsApp sunuculari "Stream Errored (conflict)" (440) ile sonsuz dongu baslatiyor.
let activeSocket = null;
let isInitializing = false;
// isInitializing true iken gelen bir "Yeniden Dene" istegi burada bekletilir; eskiden
// bu durumda istek sessizce yok sayilir, kullaniciya hicbir geri bildirim gitmezdi
// (buton "calismiyormus" gibi görünüyordu). Artik mevcut deneme bitince otomatik tetiklenir.
let pendingRetry = false;
let reconnectAttempts = 0;
let reconnectTimer = null;
let qrAttemptCounter = 0;
let sessionStartedAt = null;
let diagnosticHistory = [];

let currentState = {
  status: "DISCONNECTED",
  qrBase64: null,
  attempt: 0,
  maxAttempts: MAX_QR_ATTEMPTS,
  lastError: null,
  lastConnectedAt: null,
};

function setState(patch) {
  currentState = { ...currentState, ...patch };
  stateEmitter.emit("change", currentState);
}

function getState() {
  return { ...currentState, diagnosticHistory, health: { ...health } };
}

function onStateChange(listener) {
  stateEmitter.on("change", listener);
}

function offStateChange(listener) {
  stateEmitter.off("change", listener);
}

function onDiagnostic(listener) {
  stateEmitter.on("diagnostic", listener);
}

function offDiagnostic(listener) {
  stateEmitter.off("diagnostic", listener);
}

// Baglanti surecinin her asamasini (ag/gecikme teshisi icin) zaman damgasiyla kaydeder ve
// canli olarak yayinlar. "detail" ag hatalarini (ör. baglanti koptu, kod X) tasir.
function recordDiagnostic(step, detail) {
  const entry = {
    step,
    timestamp: Date.now(),
    durationMs: sessionStartedAt ? Date.now() - sessionStartedAt : null,
    detail: detail ?? null,
  };
  diagnosticHistory.push(entry);
  if (diagnosticHistory.length > MAX_DIAGNOSTIC_HISTORY) diagnosticHistory.shift();
  console.log(
    `[whatsapp][diagnostic] ${step}${entry.durationMs !== null ? ` (+${entry.durationMs}ms)` : ""}${
      detail ? ` — ${detail}` : ""
    }`
  );
  stateEmitter.emit("diagnostic", entry);
}

function ensureSessionDirAccess() {
  fs.mkdirSync(SESSION_DIR, { recursive: true });
  try {
    fs.accessSync(SESSION_DIR, fs.constants.R_OK | fs.constants.W_OK);
  } catch (err) {
    throw new Error(
      `WhatsApp oturum dizinine okuma/yazma izni yok (${SESSION_DIR}). Sunucu kullanıcısının izinlerini kontrol edin.`
    );
  }
}

// Oturum klasorunu siler. YALNIZCA WhatsApp oturumu kesin olarak gecersiz kildiginda (401)
// cagrilir. Eskiden art arda 3 kez 500 ("Stream Errored") ya da baslatma hatasi gelince de
// cagriliyordu; bunlar oturum bozuklugu degil, gecici akis/ag hatalari — o durumda silmek
// saglam bir oturumu yok edip gereksiz yere yeniden QR istiyordu.
function wipeCorruptedSession(reason) {
  console.error(`[whatsapp] Oturum geçersiz (${reason}), temiz QR için sıfırlanıyor: ${SESSION_DIR}`);
  try {
    fs.rmSync(SESSION_DIR, { recursive: true, force: true });
  } catch (err) {
    console.error("[whatsapp] Oturum dizini sıfırlanamadı:", err.message);
  }
}

// Onceki socket'i tam olarak sonlandirmadan yenisini acmak, WhatsApp sunucularinda
// "Stream Errored (conflict)" (440) dongusune yol aciyor (Baileys'in bilinen sorunu).
// Yeni bir baglanti kurmadan once burasi cagrilir.
function terminateActiveSocket(reason) {
  if (!activeSocket) return;
  const sockToClose = activeSocket;
  activeSocket = null;
  try {
    sockToClose.ev.removeAllListeners();
    sockToClose.end(new Error(reason || "Yeniden baslatiliyor"));
  } catch (err) {
    console.error("[whatsapp] Onceki socket sonlandirilirken hata (yok sayildi):", err.message);
  }
}

function clearReconnectTimer() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

// startSession() her cikis noktasinda bunun uzerinden kapanmali — bekleyen bir manuel
// "Yeniden Dene" istegi varsa (bkz. requestReconnect), hemen ardindan yeni bir deneme baslatir.
function finishInitializing() {
  isInitializing = false;
  if (pendingRetry) {
    pendingRetry = false;
    console.warn("[whatsapp] Bekleyen yeniden baglanma istegi simdi tetikleniyor.");
    startSession().catch((err) => console.error("[whatsapp] Kuyruklanmis yeniden baglanma basarisiz:", err));
  }
}

// QR hakki doldugunda uretimi durdurur. Yeni QR yalnizca yonetici panelden "Yeniden Bağlan"a
// bastiginda (requestReconnect) uretilir.
function stopQrCycle() {
  clearReconnectTimer();
  terminateActiveSocket("QR hakki doldu");
  whatsappClient = null;
  recordDiagnostic("qr_durduruldu", `${MAX_QR_ATTEMPTS} QR okutulmadi`);
  console.warn(`[whatsapp] ${MAX_QR_ATTEMPTS} QR okutulmadi, QR uretimi durduruldu. Panelden "Yeniden Bağlan" bekleniyor.`);
  setState({
    status: "DISCONNECTED",
    qrBase64: null,
    lastError: 'QR kodunun süresi doldu. Yeni QR için "Yeniden Bağlan"a basın.',
  });
}

function scheduleReconnect(reason) {
  if (isInitializing || reconnectTimer) return;

  reconnectAttempts += 1;
  if (reconnectAttempts > MAX_RECONNECT_ATTEMPTS) {
    console.error(
      `[whatsapp] ${MAX_RECONNECT_ATTEMPTS} deneme sonrası otomatik yeniden bağlanma durduruldu. Yönetici panelden "Yeniden Başlat" gerekli.`
    );
    setState({ lastError: "Otomatik yeniden bağlanma denemeleri tükendi, manuel yeniden başlatma gerekiyor." });
    return;
  }

  const delay = Math.min(BACKOFF_BASE_MS * 2 ** (reconnectAttempts - 1), BACKOFF_MAX_MS);
  console.warn(`[whatsapp] Yeniden bağlanma planlandı (${delay}ms sonra, deneme ${reconnectAttempts}). Neden: ${reason}`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startSession().catch((err) => console.error("[whatsapp] Yeniden bağlanma denemesi başarısız:", err));
  }, delay);
}

async function startSession() {
  if (isInitializing) {
    console.warn("[whatsapp] Başlatma zaten sürüyor, tekrar çağrı yok sayıldı.");
    return whatsappClient;
  }

  isInitializing = true;
  clearReconnectTimer();
  terminateActiveSocket("Yeni baglanti denemesi baslatiliyor");
  sessionStartedAt = Date.now();
  diagnosticHistory = [];
  recordDiagnostic("baslatiliyor");
  setState({ status: "INITIALIZING", lastError: null });

  try {
    ensureSessionDirAccess();
  } catch (err) {
    console.error("[whatsapp]", err.message);
    recordDiagnostic("dizin_izni_hatasi", err.message);
    setState({ status: "DISCONNECTED", lastError: err.message });
    finishInitializing();
    return null;
  }

  try {
    const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);
    recordDiagnostic("auth_dosyalari_yuklendi");

    const { version } = await fetchLatestBaileysVersion();
    recordDiagnostic("wa_surumu_alindi", version.join("."));

    const sock = makeWASocket({
      version,
      auth: state,
      logger,
      printQRInTerminal: false,
      syncFullHistory: false,
      getMessage,
      // Yavas/yuksek gecikmeli VPS aglarinda varsayilan sureler yetersiz kalabiliyor.
      connectTimeoutMs: CONNECT_TIMEOUT_MS,
      defaultQueryTimeoutMs: DEFAULT_QUERY_TIMEOUT_MS,
    });
    recordDiagnostic("socket_olusturuldu");
    activeSocket = sock;

    sock.ev.on("creds.update", saveCreds);

    // Teshis: gelen "tekrar gonder" isteklerini say/logla (Baileys'in isleyisini degistirmez).
    sock.ws.on("CB:receipt", (node) => {
      try {
        trackRetryReceipt(sock, node);
      } catch (err) {
        console.error("[whatsapp][retry] Istek sayilirken hata (yok sayildi):", err.message);
      }
    });

    sock.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        if (qrAttemptCounter >= MAX_QR_ATTEMPTS) {
          stopQrCycle();
          return;
        }
        try {
          qrAttemptCounter += 1;
          const qrBase64 = await qrcode.toDataURL(qr);
          console.log("[whatsapp] QR kodu okutmak icin taratin (panelden goruntulenebilir).");
          recordDiagnostic("qr_uretildi", `deneme ${qrAttemptCounter}/${MAX_QR_ATTEMPTS}`);
          setState({
            status: "QR_READY",
            qrBase64,
            attempt: qrAttemptCounter,
            maxAttempts: MAX_QR_ATTEMPTS,
          });
        } catch (qrErr) {
          console.error("[whatsapp] QR base64'e cevrilemedi:", qrErr.message);
          recordDiagnostic("qr_donusturme_hatasi", qrErr.message);
        }
      }

      if (connection === "connecting") {
        recordDiagnostic("websocket_baglaniyor");
        setState({ status: "INITIALIZING" });
      }

      if (connection === "open") {
        whatsappClient = sock;
        reconnectAttempts = 0;
        qrAttemptCounter = 0;
        recordDiagnostic("baglandi");
        setState({ status: "CONNECTED", qrBase64: null, lastConnectedAt: Date.now(), lastError: null });
        console.log("[whatsapp] Baglanti basariyla kuruldu.");
      }

      if (connection === "close") {
        whatsappClient = null;
        if (activeSocket === sock) activeSocket = null;
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const errorMessage = lastDisconnect?.error?.message;
        const reasonText = `Bağlantı koptu (kod: ${statusCode ?? "bilinmiyor"})`;
        // Bu oturum bir telefona eslesmis mi? Eslesmemisse kopma, QR bekleme dongusune aittir.
        const isPaired = !!state.creds?.me?.id;
        recordDiagnostic("baglanti_koptu", `kod=${statusCode ?? "?"} mesaj=${errorMessage ?? "?"}`);

        if (statusCode === DisconnectReason.restartRequired) {
          // Baileys, ilk QR eslestirmesinden hemen sonra baglantiyi bilerek bu kodla kapatip
          // yeniden baglanmayi bekler — bu bir HATA DEGIL, normal eslestirme akisinin parcasi.
          // Hata sayaci artirilmadan, backoff beklemeden aninda yeniden baslatilir; aksi halde
          // (eski davranis) bu 3 kez tekrarlaninca YENI ESLESTIRILEN oturum sifirlaniyordu.
          recordDiagnostic("yeniden_baslatma_gerekli", "Baileys pairing sonrasi beklenen davranis");
          clearReconnectTimer();
          startSession().catch((err) => console.error("[whatsapp] Pairing sonrasi yeniden baslatma basarisiz:", err));
        } else if (statusCode === DisconnectReason.loggedOut) {
          // Telefon/WhatsApp oturumu gercekten kapatti (401) — tek kesin "oturum gecersiz" durumu.
          setState({ status: "DISCONNECTED", lastError: "Oturum geçersiz kılındı, yeni QR gerekiyor." });
          wipeCorruptedSession(reasonText);
          qrAttemptCounter = 0;
          scheduleReconnect("oturum gecersiz, temiz QR icin yeniden baslatiliyor");
        } else if (statusCode === DisconnectReason.connectionReplaced) {
          setState({ status: "CONFLICT", lastError: "Başka bir yerden oturum açıldı" });
          scheduleReconnect(reasonText);
        } else if (!isPaired && qrAttemptCounter >= MAX_QR_ATTEMPTS) {
          // Eslesmemis durumda QR hakki doldu (ör. 408 "QR refs attempts ended"): yeni QR
          // dongusu baslatilmaz, yoneticinin panelden istemesi beklenir.
          stopQrCycle();
        } else {
          // 408/428/500/503 gibi kopmalar (ag dalgalanmasi, WhatsApp akis hatasi vb.): oturum
          // dosyalarina DOKUNULMAZ, sadece ayni oturumla yeniden denenir. 500 ("Stream
          // Errored") da buraya duser — akis hatasidir, oturumun bozuldugunu gostermez.
          setState({ status: "DISCONNECTED_UNEXPECTED", lastError: reasonText });
          scheduleReconnect(reasonText);
        }
      }
    });

    return sock;
  } catch (error) {
    console.error("[whatsapp] Baglanti kurulurken hata olustu:", error);
    recordDiagnostic("baslatma_hatasi", error.message);
    setState({ status: "DISCONNECTED_UNEXPECTED", lastError: error.message });
    // Oturum dosyalarina dokunulmaz: baslatma hatasi (ag, disk, surum sorgusu) oturumun
    // gecersiz oldugunu gostermez. Gerekirse yonetici panelden "Bağlantıyı Kes" ile sifirlar.
    scheduleReconnect("startSession hatası");
    return null;
  } finally {
    finishInitializing();
  }
}

async function requestReconnect() {
  reconnectAttempts = 0;
  // Yonetici acikca istedi: QR hakki yenilenir.
  qrAttemptCounter = 0;
  clearReconnectTimer();

  if (isInitializing) {
    // Mevcut deneme henuz surerken gelen manuel istek artik sessizce kaybolmuyor —
    // finishInitializing() bu deneme bitince otomatik yeni bir baslatma tetikleyecek.
    pendingRetry = true;
    console.warn("[whatsapp] Yeniden bağlanma isteği kuyruğa alındı (mevcut deneme sürüyor).");
    return whatsappClient;
  }

  return startSession();
}

async function logoutSession() {
  clearReconnectTimer();
  reconnectAttempts = 0;
  pendingRetry = false;

  if (whatsappClient) {
    try {
      await whatsappClient.logout();
    } catch (err) {
      console.error("[whatsapp] Logout sırasında hata (yok sayıldı):", err.message);
    }
  }
  whatsappClient = null;

  try {
    fs.rmSync(SESSION_DIR, { recursive: true, force: true });
  } catch (err) {
    console.error("[whatsapp] Oturum dizini temizlenemedi:", err.message);
  }

  // Manuel "Bağlantıyı Kes" işleminden sonra oturum kasıtlı olarak kapalı bırakılır — otomatik
  // yeniden QR üretimi başlatılmaz. Yönetici tekrar bağlanmak isterse "Yeniden Bağlan" ile
  // (requestReconnect) açıkça yeni bir oturum başlatabilir.
  setState({ status: "DISCONNECTED", qrBase64: null, attempt: 0, lastConnectedAt: null, lastError: null });

  return null;
}

async function initWhatsApp() {
  return startSession();
}

function getWhatsAppClient() {
  return whatsappClient;
}

module.exports = {
  initWhatsApp,
  getWhatsAppClient,
  rememberSentMessage: sentMessageStore.rememberSentMessage,
  getState,
  onStateChange,
  offStateChange,
  onDiagnostic,
  offDiagnostic,
  requestReconnect,
  logoutSession,
};
