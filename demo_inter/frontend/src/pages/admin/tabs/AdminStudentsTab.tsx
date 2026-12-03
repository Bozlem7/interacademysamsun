import { useEffect, useMemo, useState } from "react";
import { apiClient } from "../../../lib/apiClient";
import { StudentFormModal } from "../../../components/forms/StudentFormModal";
import { ConfirmDialog } from "../../../components/common/Modal";
import { BirthdayBadge } from "../../../components/common/BirthdayBadge";
import { GroupWizardModal } from "./GroupWizardModal";
import { StudentDetailModal } from "./StudentDetailModal";
import { calcAge, formatPhone } from "../../../lib/format";
import { sortByFullNameTr } from "../../../lib/turkishSort";
import { SUSPEND_CONFIRM_BODY, suspendButtonCls } from "./studentSuspension";

interface StudentRow {
  id: string;
  fullName: string;
  tcNoMasked: string;
  dob: string;
  gender?: "erkek" | "kiz" | null;
  group?: { id: string; name: string } | null;
  motherPhone?: string | null;
  fatherPhone?: string | null;
}
interface PreRegRow {
  id: string;
  fullName: string;
  parentName: string;
  phone: string;
  ageGroup?: string;
}
interface GroupRow {
  id: string;
  name: string;
}

const AGE_BUCKETS = [
  { label: "Tüm Yaşlar", min: -Infinity, max: Infinity },
  ...Array.from({ length: 12 }, (_, i) => {
    const age = i + 5;
    return { label: `${age} Yaş`, min: age, max: age };
  }),
];

export function AdminStudentsTab() {
  const [students, setStudents] = useState<StudentRow[]>([]);
  const [search, setSearch] = useState("");
  const [groups, setGroups] = useState<GroupRow[]>([]);
  const [groupFilter, setGroupFilter] = useState("");
  const [ageFilter, setAgeFilter] = useState(0);
  const [formOpen, setFormOpen] = useState(false);
  const [prefill, setPrefill] = useState<any>(null);
  const [inboxOpen, setInboxOpen] = useState(false);
  const [preRegs, setPreRegs] = useState<PreRegRow[]>([]);
  const [deleteTarget, setDeleteTarget] = useState<StudentRow | null>(null);
  // Grup silme: önce ön kontrol (öğrenci sayısı), sonra ona uygun onay penceresi.
  const [groupDelete, setGroupDelete] = useState<{ id: string; name: string; studentCount: number; sessionCount: number } | null>(null);
  const [groupDeleting, setGroupDeleting] = useState(false);
  const [suspendTarget, setSuspendTarget] = useState<StudentRow | null>(null);
  const [errorMessage, setErrorMessage] = useState("");
  const [groupWizardOpen, setGroupWizardOpen] = useState(false);
  const [successMessage, setSuccessMessage] = useState("");
  const [selectedStudentId, setSelectedStudentId] = useState<string | null>(null);

  function loadStudents() {
    // Backend yalnızca ACTIVE öğrencileri döner — askıdakiler "Askıya Alınanlar" sekmesindedir.
    apiClient.get("/students", { params: { search, groupId: groupFilter || undefined } }).then((r) => setStudents(r.data));
  }
  function loadGroups() {
    apiClient.get("/groups").then((r) => setGroups(r.data));
  }
  function loadPreRegs() {
    apiClient.get("/pre-registrations", { params: { status: "beklemede" } }).then((r) => setPreRegs(r.data));
  }

  useEffect(loadStudents, [search, groupFilter]);
  useEffect(() => {
    loadGroups();
    loadPreRegs();
  }, []);

  const visibleStudents = useMemo(() => {
    const bucket = AGE_BUCKETS[ageFilter];
    return sortByFullNameTr(
      students.filter((s) => {
        const age = calcAge(s.dob);
        return age >= bucket.min && age <= bucket.max;
      })
    );
  }, [students, ageFilter]);

  async function acceptPreReg(id: string) {
    const { data } = await apiClient.get(`/pre-registrations/${id}/prefill`);
    setPrefill({ ...data, preRegistrationId: id });
    setInboxOpen(false);
    setFormOpen(true);
  }

  async function rejectPreReg(id: string) {
    await apiClient.patch(`/pre-registrations/${id}/reject`);
    loadPreRegs();
  }

  async function doDelete() {
    if (!deleteTarget) return;
    await apiClient.delete(`/students/${deleteTarget.id}`);
    setDeleteTarget(null);
    loadStudents();
  }

  async function doSuspend() {
    if (!suspendTarget) return;
    const target = suspendTarget;
    setSuspendTarget(null);
    try {
      await apiClient.patch(`/students/${target.id}/suspend`);
      loadStudents();
      setSuccessMessage(`${target.fullName} askıya alındı ve "Askıya Alınanlar" sekmesine taşındı.`);
      setTimeout(() => setSuccessMessage(""), 4000);
    } catch (e: any) {
      setErrorMessage(e.response?.data?.error?.message ?? "Öğrenci durumu güncellenemedi.");
      setTimeout(() => setErrorMessage(""), 4000);
    }
  }

  async function startGroupDelete() {
    if (!groupFilter) return;
    try {
      const { data } = await apiClient.get(`/groups/${groupFilter}/delete-preview`);
      setGroupDelete(data);
    } catch (e: any) {
      setErrorMessage(e.response?.data?.error?.message ?? "Grup bilgisi alınamadı.");
      setTimeout(() => setErrorMessage(""), 4000);
    }
  }

  async function confirmGroupDelete() {
    if (!groupDelete || groupDeleting) return;
    const target = groupDelete;
    setGroupDeleting(true);
    try {
      // Öğrenci varsa kullanıcı uyarıyı zaten onayladı → force=true; yoksa parametresiz (sunucu doğrular).
      await apiClient.delete(`/groups/${target.id}`, { params: target.studentCount > 0 ? { force: true } : undefined });
      setGroupDelete(null);
      setGroupFilter("");
      loadGroups();
      loadStudents();
      setSuccessMessage(
        target.studentCount > 0
          ? `"${target.name}" grubu silindi; ${target.studentCount} öğrenci grupsuz duruma alındı.`
          : `"${target.name}" grubu silindi.`
      );
      setTimeout(() => setSuccessMessage(""), 4000);
    } catch (e: any) {
      setGroupDelete(null);
      const status = e.response?.status;
      // 409: ön kontrolden sonra gruba öğrenci eklenmiş → listeyi yenile, kullanıcı tekrar denesin.
      if (status === 409 || status === 404) {
        loadGroups();
        loadStudents();
      }
      setErrorMessage(e.response?.data?.error?.message ?? "Grup silinemedi. Lütfen tekrar deneyin.");
      setTimeout(() => setErrorMessage(""), 5000);
    } finally {
      setGroupDeleting(false);
    }
  }

  function onGroupCreated() {
    loadGroups();
    loadStudents();
    setSuccessMessage("Grup oluşturuldu ve seçilen öğrenciler atandı.");
    setTimeout(() => setSuccessMessage(""), 4000);
  }

  function onStudentSaved(updated: Record<string, unknown>) {
    setStudents((prev) => prev.map((s) => (s.id === updated.id ? { ...s, ...updated } as StudentRow : s)));
    setSuccessMessage("Öğrenci bilgileri başarıyla güncellendi.");
    setTimeout(() => setSuccessMessage(""), 4000);
  }

  const selectCls =
    "rounded-xl border border-slate-200 bg-paper2 p-3 text-sm text-slate-900 outline-none focus:border-brand dark:border-slate-700 dark:bg-surface dark:text-white";

  return (
    <div className="p-7">
      {successMessage && (
        <div className="mb-4 rounded-xl bg-green-50 px-4 py-3 text-sm font-bold text-green-700 dark:bg-green-900/20 dark:text-green-400">
          ✓ {successMessage}
        </div>
      )}
      {errorMessage && (
        <div className="mb-4 rounded-xl bg-red-50 px-4 py-3 text-sm font-bold text-red-700 dark:bg-red-900/20 dark:text-red-400">
          {errorMessage}
        </div>
      )}

      {/* Üst Kontrol ve Filtre Çubuğu */}
      <div className="mb-4 flex flex-wrap items-center gap-2.5">
        <span className="whitespace-nowrap rounded-full bg-slate-100 px-3.5 py-2 text-xs font-extrabold text-slate-600 dark:bg-surface2 dark:text-slate-300">
          Toplam Öğrenci: {visibleStudents.length}
        </span>
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Ad veya soyad ara…"
          className="min-w-[180px] flex-1 rounded-xl border border-slate-200 bg-paper2 p-3 text-sm text-slate-900 outline-none focus:border-brand dark:border-slate-700 dark:bg-surface dark:text-white"
        />
        <select value={groupFilter} onChange={(e) => setGroupFilter(e.target.value)} className={selectCls}>
          <option value="">Tüm gruplar</option>
          {groups.map((g) => (
            <option key={g.id} value={g.id}>
              {g.name}
            </option>
          ))}
        </select>
        {groupFilter && (
          <button
            onClick={startGroupDelete}
            className="whitespace-nowrap rounded-xl bg-red-600 px-4 py-3 text-sm font-extrabold text-white hover:bg-red-700"
          >
            Grubu Sil
          </button>
        )}
        <select value={ageFilter} onChange={(e) => setAgeFilter(Number(e.target.value))} className={selectCls}>
          {AGE_BUCKETS.map((b, i) => (
            <option key={b.label} value={i}>
              {b.label}
            </option>
          ))}
        </select>
        <button
          onClick={() => {
            setPrefill(null);
            setFormOpen(true);
          }}
          className="whitespace-nowrap rounded-xl bg-[#010E80] px-4 py-3 text-sm font-bold text-white hover:bg-brand-hover"
        >
          + Yeni Öğrenci Kaydet
        </button>
        <button
          onClick={() => setGroupWizardOpen(true)}
          className="whitespace-nowrap rounded-xl bg-[#FACC15] px-4 py-3 text-sm font-extrabold text-slate-900"
        >
          + Yeni Grup Oluştur
        </button>
        <button
          onClick={() => setInboxOpen(true)}
          className="whitespace-nowrap rounded-xl bg-[#FACC15] px-4 py-3 text-sm font-extrabold text-slate-900"
        >
          Ön Kayıt Talepleri ({preRegs.length})
        </button>
      </div>

      {/* Tablo */}
      <div className="overflow-x-auto rounded-2xl border border-slate-200 bg-paper2 dark:border-slate-800 dark:bg-surface">
        <div className="min-w-[840px]">
          {/* Tablo Başlık Şeridi */}
          <div className="grid grid-cols-[0.3fr_1.1fr_1.6fr_0.6fr_0.9fr_1.3fr_1.2fr] gap-3 bg-slate-200 px-5 py-3 text-[11px] font-extrabold uppercase tracking-wide text-slate-600 dark:bg-surface2 dark:text-slate-300">
            <div>#</div>
            <div>T.C. No</div>
            <div>Ad Soyad</div>
            <div>Yaş</div>
            <div>Grup</div>
            <div>Veli Telefon</div>
            <div className="text-right">İşlemler</div>
          </div>

          {visibleStudents.map((s, index) => (
            <div
              key={s.id}
              onClick={() => setSelectedStudentId(s.id)}
              className="grid cursor-pointer grid-cols-[0.3fr_1.1fr_1.6fr_0.6fr_0.9fr_1.3fr_1.2fr] items-center gap-3 border-b border-slate-100 px-5 py-3.5 transition hover:bg-slate-50 last:border-0 dark:border-slate-800 dark:hover:bg-slate-800/40"
            >
              <div className="text-xs font-bold text-slate-400">{index + 1}</div>
              <div className="font-mono text-xs text-slate-400">{s.tcNoMasked}</div>
              <div className="flex items-center gap-2">
                <BirthdayBadge dob={s.dob} gender={s.gender} />
                <span className="min-w-0 text-sm font-bold text-slate-900 dark:text-white">{s.fullName}</span>
              </div>
              <div className="text-sm text-slate-600 dark:text-slate-300">{calcAge(s.dob)}</div>
              <div>
                {s.group ? (
                  <span className="inline-block rounded-full bg-indigo-50 px-3 py-1 text-xs font-bold text-brand dark:bg-[#010E80]/30 dark:text-[#93c5fd]">
                    {s.group.name}
                  </span>
                ) : (
                  <span className="text-xs text-slate-400">—</span>
                )}
              </div>
              <div className="text-sm tabular-nums text-slate-600 dark:text-slate-300">{formatPhone(s.motherPhone || s.fatherPhone)}</div>
              <div className="flex justify-end gap-1.5">
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    setSuspendTarget(s);
                  }}
                  className={suspendButtonCls}
                >
                  ⚠ Askıya Al
                </button>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    setDeleteTarget(s);
                  }}
                  className="rounded-md bg-white px-3 py-1 text-xs font-semibold text-red-600 shadow-sm hover:bg-red-50 dark:bg-surface2 dark:hover:bg-red-950/30"
                >
                  Sil
                </button>
              </div>
            </div>
          ))}
          {visibleStudents.length === 0 && <div className="p-6 text-sm text-slate-400">Kayıtlı öğrenci bulunamadı.</div>}
        </div>
      </div>

      <StudentFormModal
        open={formOpen}
        onClose={() => setFormOpen(false)}
        onSaved={() => {
          loadStudents();
          loadPreRegs();
          setSuccessMessage("Öğrenci kaydı başarıyla oluşturuldu.");
          setTimeout(() => setSuccessMessage(""), 4000);
        }}
        prefill={prefill}
      />

      <GroupWizardModal
        open={groupWizardOpen}
        onClose={() => setGroupWizardOpen(false)}
        existingGroups={groups}
        onCreated={onGroupCreated}
      />

      <StudentDetailModal studentId={selectedStudentId} onClose={() => setSelectedStudentId(null)} onSaved={onStudentSaved} />

      {inboxOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-5" onClick={() => setInboxOpen(false)}>
          <div className="max-h-[80vh] w-full max-w-lg overflow-auto rounded-3xl bg-paper2 p-6 dark:bg-surface" onClick={(e) => e.stopPropagation()}>
            <div className="mb-4 text-xl font-extrabold text-slate-900 dark:text-white">Ön Kayıt Talepleri ({preRegs.length})</div>
            {preRegs.map((p) => (
              <div key={p.id} className="mb-2.5 rounded-2xl bg-slate-100 p-3.5 dark:bg-surface2">
                <div className="text-sm font-extrabold text-slate-900 dark:text-white">{p.fullName}</div>
                <div className="mb-2.5 text-xs text-slate-500">
                  {p.parentName} · {p.phone} · {p.ageGroup}
                </div>
                <div className="flex gap-2">
                  <button onClick={() => acceptPreReg(p.id)} className="flex-1 rounded-lg bg-green-600 py-2 text-xs font-extrabold text-white">
                    Onayla &amp; Kayıt Yap
                  </button>
                  <button onClick={() => rejectPreReg(p.id)} className="rounded-lg bg-red-50 px-3 py-2 text-xs font-extrabold text-red-600">
                    Reddet
                  </button>
                </div>
              </div>
            ))}
            {preRegs.length === 0 && <div className="text-sm text-slate-400">Bekleyen ön kayıt talebi yok.</div>}
          </div>
        </div>
      )}

      <ConfirmDialog
        open={!!deleteTarget}
        title="Kaydı kaldır"
        body={`${deleteTarget?.fullName} kaydı silinecek. Bu işlem geri alınamaz.`}
        confirmLabel="Evet, Sil"
        onConfirm={doDelete}
        onCancel={() => setDeleteTarget(null)}
      />

      <ConfirmDialog
        open={!!groupDelete}
        title={groupDelete && groupDelete.studentCount > 0 ? "Dikkat: Grupta öğrenci var" : "Grubu sil"}
        body={
          !groupDelete
            ? ""
            : groupDelete.studentCount > 0
              ? `Bu grupta kayıtlı ${groupDelete.studentCount} adet öğrenci bulunmaktadır. Grubu silerseniz öğrenciler boşa çıkarılacaktır (herhangi bir gruba atanmamış duruma geçeceklerdir).${
                  groupDelete.sessionCount > 0 ? ` Grubun ${groupDelete.sessionCount} antrenman programı kaydı da silinecektir.` : ""
                } Yine de silmek istiyor musunuz?`
              : `"${groupDelete.name}" grubunu silmek istediğinize emin misiniz?${
                  groupDelete.sessionCount > 0 ? ` Grubun ${groupDelete.sessionCount} antrenman programı kaydı da silinecektir.` : ""
                }`
        }
        confirmLabel={groupDelete && groupDelete.studentCount > 0 ? "Evet, Sil" : "Sil"}
        onConfirm={confirmGroupDelete}
        onCancel={() => setGroupDelete(null)}
      />

      <ConfirmDialog
        open={!!suspendTarget}
        title="Öğrenciyi askıya al"
        body={SUSPEND_CONFIRM_BODY}
        confirmLabel="Evet, Askıya Al"
        tone="warning"
        onConfirm={doSuspend}
        onCancel={() => setSuspendTarget(null)}
      />
    </div>
  );
}
