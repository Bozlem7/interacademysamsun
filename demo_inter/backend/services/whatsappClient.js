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

// Baileys'in oturum verisi (Signal protokolu anahtarlari) WPPConnect'in Chromium tarayici
// profiliyle uyumsuz oldugu icin bilerek ayri, yeni bir klasor kullaniliyor. Mutlak yol:
// PM2/Docker restart'larinda calisma dizini degisse bile oturum ayni yerde kalir.
const SESSION_DIR = path.resolve(__dirname, "..", "storage", "baileys-auth");

const MAX_QR_ATTEMPTS = 5;
const MAX_RECONNECT_ATTEMPTS = 8;
const BACKOFF_BASE_MS = 2000;
const BACKOFF_MAX_MS = 60000;
// Art arda bu kadar baglanti denemesi basarisiz olursa (ör. bozuk/uyumsuz auth dosyalari
// yuzunden surekli hata), oturum klasoru tamamen sifirlanip temiz QR uretilir.
const MAX_CONSECUTIVE_FAILURES_BEFORE_WIPE = 3;
// Yavas/yuksek gecikmeli aglarda Baileys'in varsayilan 20sn baglanti timeout'u yetersiz
// kalabiliyor — WebSocket el sikismasi ve ilk sorgular icin daha genis bir pencere.
const CONNECT_TIMEOUT_MS = 120000;
const DEFAULT_QUERY_TIMEOUT_MS = 90000;
// Teshis gecmisinde en fazla bu kadar adim tutulur (bellek sisirmesin diye).
const MAX_DIAGNOSTIC_HISTORY = 30;

// Alici/telefon bir mesaji cozemeyip "tekrar gonder" (retry) istediginde Baileys icerigi
// getMessage ile bizden ister. Gonderdigimiz son mesajlari BELLEKTE kisa sure tutariz:
// en fazla SENT_CACHE_MAX adet ve SENT_CACHE_TTL_MS kadar sure — disk/veritabani kullanmaz,
// bellekte de birkac yuz KB'i gecmez, sure dolunca kendiliginden silinir.
const SENT_CACHE_MAX = 200;
const SENT_CACHE_TTL_MS = 30 * 60 * 1000;
const sentMessageCache = new Map(); // mesaj id -> { message, at }

function pruneSentCache() {
  const now = Date.now();
  for (const [id, entry] of sentMessageCache) {
    if (now - entry.at > SENT_CACHE_TTL_MS) sentMessageCache.delete(id);
    else break; // Map ekleme sirasini korur: ilk taze kayitta durulabilir
  }
  while (sentMessageCache.size > SENT_CACHE_MAX) {
    sentMessageCache.delete(sentMessageCache.keys().next().value);
  }
}

function rememberSentMessage(result) {
  const id = result?.key?.id;
  if (!id || !result.message) return;
  sentMessageCache.set(id, { message: result.message, at: Date.now() });
  pruneSentCache();
}

async function getMessage(key) {
  pruneSentCache();
  return sentMessageCache.get(key?.id)?.message;
}

const stateEmitter = new EventEmitter();
const logger = pino({ level: "silent" });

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
let consecutiveFailures = 0;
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
  return { ...currentState, diagnosticHistory };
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

// Oturum dosyalari gercekten bozulmussa (surekli baglanti hatasi) sifirlayip temiz bir
// QR akisiyla sifirdan baslamak gerekir.
function wipeCorruptedSession(reason) {
  console.error(`[whatsapp] Oturum bozuk görünüyor (${reason}), temiz QR için sıfırlanıyor: ${SESSION_DIR}`);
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

    sock.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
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
        consecutiveFailures = 0;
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
          consecutiveFailures = 0;
          scheduleReconnect("oturum gecersiz, temiz QR icin yeniden baslatiliyor");
        } else if (statusCode === DisconnectReason.badSession) {
          // 500 bazen gecici de olabiliyor: sadece art arda 3 kez gelirse oturum sifirlanir.
          consecutiveFailures += 1;
          setState({ status: "DISCONNECTED_UNEXPECTED", lastError: reasonText });
          if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES_BEFORE_WIPE) {
            wipeCorruptedSession(reasonText);
            consecutiveFailures = 0;
          }
          scheduleReconnect(reasonText);
        } else if (statusCode === DisconnectReason.connectionReplaced) {
          setState({ status: "CONFLICT", lastError: "Başka bir yerden oturum açıldı" });
          scheduleReconnect(reasonText);
        } else {
          // 408/428/503 gibi gecici kopmalar (ag dalgalanmasi, QR suresi dolmasi vb.): oturum
          // dosyalarina DOKUNULMAZ, sadece ayni oturumla yeniden denenir.
          setState({ status: "DISCONNECTED_UNEXPECTED", lastError: reasonText });
          scheduleReconnect(reasonText);
        }
      }
    });

    return sock;
  } catch (error) {
    console.error("[whatsapp] Baglanti kurulurken hata olustu:", error);
    recordDiagnostic("baslatma_hatasi", error.message);
    consecutiveFailures += 1;
    setState({ status: "DISCONNECTED_UNEXPECTED", lastError: error.message });

    if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES_BEFORE_WIPE) {
      wipeCorruptedSession(error.message);
      consecutiveFailures = 0;
    }

    scheduleReconnect("startSession hatası");
    return null;
  } finally {
    finishInitializing();
  }
}

async function requestReconnect() {
  reconnectAttempts = 0;
  consecutiveFailures = 0;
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
  consecutiveFailures = 0;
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
  rememberSentMessage,
  getState,
  onStateChange,
  offStateChange,
  onDiagnostic,
  offDiagnostic,
  requestReconnect,
  logoutSession,
};
