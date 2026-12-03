import { upcomingBirthdayDays } from "../../lib/birthday";

const GENDER_CLS = {
  kiz: "border-pink-200 bg-pink-50 text-pink-600 dark:border-pink-500/30 dark:bg-pink-500/10 dark:text-pink-300",
  erkek: "border-sky-200 bg-sky-50 text-sky-600 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-300",
  neutral: "border-slate-200 bg-slate-50 text-slate-600 dark:border-slate-600 dark:bg-slate-700/30 dark:text-slate-300",
} as const;

const LABEL = {
  2: "🎂 2 gün kaldı",
  1: "🎂 1 gün kaldı",
  0: "🎂 Bugün doğum günü",
} as const;

/** Doğum gününe 2 gün kalandan doğum gününe kadar (2, 1, bugün) küçük etiket; diğer durumlarda hiçbir şey çizmez. */
export function BirthdayBadge({ dob, gender }: { dob?: string | null; gender?: "erkek" | "kiz" | null }) {
  const days = upcomingBirthdayDays(dob);
  if (days === null) return null;
  return (
    <span
      className={`inline-flex shrink-0 items-center whitespace-nowrap rounded-full border px-2 py-0.5 text-[10px] font-bold leading-4 ${GENDER_CLS[gender ?? "neutral"]}`}
    >
      {LABEL[days]}
    </span>
  );
}
