const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Doğum gününe (yıl yok sayılır, yalnızca ay + gün) kalan gün sayısı; hesaplayamazsa null.
 * - `dob` DATE kolonudur ("2014-05-15" / "2014-05-15T00:00:00.000Z"): ay/gün string'den okunur,
 *   böylece saat dilimi kayması (UTC gece yarısı → bir önceki yerel gün) oluşmaz.
 * - "Bugün" yerel takvim gününe göre alınır; fark UTC gün sayımıyla bulunduğundan DST etkilemez.
 * - Yıl dönümü (Aralık→Ocak) bir sonraki yılın doğum günü denenerek çözülür; 29 Şubat doğumlular
 *   artık olmayan yıllarda 1 Mart'a düşer.
 */
export function daysUntilBirthday(dob?: string | null, now: Date = new Date()): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(dob ?? "");
  if (!match) return null;
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);

  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  let next = Date.UTC(now.getFullYear(), month, day);
  if (next < today) next = Date.UTC(now.getFullYear() + 1, month, day);
  return Math.round((next - today) / MS_PER_DAY);
}

/**
 * Doğum gününe kalan gün sayısını 2, 1 veya 0 (bugün) olduğunda döner; 3+ gün kalmışsa
 * ya da tarih geçersizse null. Doğum günü geçtiyse bir sonraki yılın doğum gününe kalan gün
 * 3'ten büyük olacağından null döner.
 */
export function upcomingBirthdayDays(dob?: string | null, now: Date = new Date()): 0 | 1 | 2 | null {
  const days = daysUntilBirthday(dob, now);
  return days === 0 || days === 1 || days === 2 ? days : null;
}
