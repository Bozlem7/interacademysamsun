import { prisma } from "../src/config/prisma";
import {
  listPaymentCollections,
  listPaymentLogs,
  listPayments,
  markPaymentPaid,
  revertPayment,
  revertPaymentCollection,
  rolloverBillingCycle,
  settlePayments,
  updatePaymentAmount,
} from "../src/modules/payments/payments.service";
import { getFinanceSummary } from "../src/modules/finance/finance.service";
import { generatePaymentReportPdf } from "../src/modules/payments/paymentReport.service";
import { createAdmin, createBranch, createStudent } from "./helpers/fixtures";

// Baileys ESM paketi Jest'in CommonJS ortamında yüklenemiyor; bu testler gerçek WhatsApp
// oturumuna ihtiyaç duymuyor.
jest.mock("../services/whatsappClient", () => ({
  getState: () => ({ status: "DISCONNECTED" }),
  getWhatsAppClient: () => null,
  initWhatsApp: jest.fn(),
  onStateChange: jest.fn(),
  offStateChange: jest.fn(),
  onDiagnostic: jest.fn(),
  offDiagnostic: jest.fn(),
  requestReconnect: jest.fn(),
  logoutSession: jest.fn(),
}));

const at = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d, 12, 0, 0));

/** Geçmiş (dönemi bitmiş) 2025 ayı için ödenmemiş satır. */
async function seed(label: string, amount = 3500, month = 9) {
  const branch = await createBranch(label);
  const { user } = await createAdmin();
  const { student } = await createStudent(branch.id);
  const payment = await prisma.payment.create({
    data: { studentId: student.id, periodYear: 2025, periodMonth: month, dueDay: 15, dueDate: new Date(Date.UTC(2025, month - 1, 15)), amount },
  });
  const ctx = { branchId: branch.id, adminId: user.id, adminUsername: "muhammet" };
  const pay = (amt: number, note?: string) =>
    settlePayments({ items: [{ paymentId: payment.id, amount: amt, note }], confirm: true, ...ctx });
  const reload = () => prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
  const logs = () => prisma.studentPaymentLog.findMany({ where: { paymentId: payment.id }, orderBy: { createdAt: "asc" } });
  return { branch, user, student, payment, ctx, pay, reload, logs };
}

describe("ödenmemiş ayın tutarını değiştirme", () => {
  test("tutar güncellenir, ay 'Ödenmedi' kalır, gelir yazılmaz, AMOUNT_CHANGED logu eski/yeni tutarı tutar", async () => {
    const s = await seed("AmountEditBranch");
    const before = await getFinanceSummary({});

    const res = await updatePaymentAmount({ paymentId: s.payment.id, amount: 4250.5, ...s.ctx });
    expect(res.status).toBe("odenmedi");
    expect(Number(res.amount)).toBe(4250.5);
    expect(res.remainingAmount).toBe(4250.5);

    const row = await s.reload();
    expect(row.status).toBe("odenmedi");
    expect(Number(row.amount)).toBe(4250.5);
    expect(Number(row.paidAmount)).toBe(0);
    expect(row.paidAt).toBeNull();
    expect((await getFinanceSummary({})).netBalance).toBe(before.netBalance);
    expect(await prisma.financeTransaction.count({ where: { paymentId: s.payment.id } })).toBe(0);

    const logs = await s.logs();
    expect(logs.map((l) => [l.actionType, Number(l.amount), Number(l.previousAmount), l.adminName])).toEqual([["AMOUNT_CHANGED", 4250.5, 3500, "muhammet"]]);

    // Liste ve borç özeti yeni tutarı gösterir.
    const rows = await listPayments({ branchId: s.branch.id, studentId: s.student.id });
    expect(rows[0].totalDueAmount).toBe(4250.5);
    expect(rows[0].pendingMonths[0]).toMatchObject({ amount: 4250.5, paidAmount: 0, remainingAmount: 4250.5 });
  });

  test("aynı tutar tekrar girilirse log yazılmaz; geçersiz tutarlar ve yabancı şube reddedilir", async () => {
    const s = await seed("AmountEditGuardBranch");
    const other = await createBranch("AmountEditOtherBranch");

    await updatePaymentAmount({ paymentId: s.payment.id, amount: 3500, ...s.ctx });
    expect((await s.logs()).length).toBe(0);

    for (const bad of [0, -100, 10.999, NaN, 1e12, undefined as unknown as number, "3500" as unknown as number]) {
      await expect(updatePaymentAmount({ paymentId: s.payment.id, amount: bad, ...s.ctx })).rejects.toThrow();
    }
    await expect(updatePaymentAmount({ paymentId: s.payment.id, amount: 4000, ...s.ctx, branchId: other.id })).rejects.toThrow("farklı bir şubeye");
    expect(Number((await s.reload()).amount)).toBe(3500);
  });

  test("ödenmiş dönemin tutarı değiştirilemez", async () => {
    const s = await seed("AmountEditPaidBranch");
    await s.pay(3500);
    await expect(updatePaymentAmount({ paymentId: s.payment.id, amount: 4000, ...s.ctx })).rejects.toThrow("Ödenmiş dönemin tutarı değiştirilemez");
  });
});

describe("kısmi ödeme", () => {
  test("tek kısmi ödeme: ay 'Ödenmedi' kalır, toplam sabit, ödenen ve kalan ayrı izlenir, gelir kasaya yansır", async () => {
    const s = await seed("PartialOneBranch");
    const before = await getFinanceSummary({});

    const res = await s.pay(1000, "ilk taksit");
    expect(res).toMatchObject({ settled: 1, fullyPaid: 0, totalAmount: 1000 });

    const row = await s.reload();
    expect([row.status, Number(row.amount), Number(row.paidAmount), row.paidAt]).toEqual(["odenmedi", 3500, 1000, null]);
    expect((await getFinanceSummary({})).netBalance - before.netBalance).toBe(1000);

    const income = await prisma.financeTransaction.findFirstOrThrow({ where: { paymentId: s.payment.id, isDeleted: false } });
    expect(Number(income.amount)).toBe(1000);
    expect(income.description).toBe("9/2025 dönemi aidat tahsilatı (kısmi ödeme) — Not: ilk taksit");
    expect((await s.logs()).map((l) => [l.actionType, Number(l.amount)])).toEqual([["PARTIAL_PAID", 1000]]);

    // Ay hâlâ borç listesinde, kalan tutarla.
    const rows = await listPayments({ branchId: s.branch.id, studentId: s.student.id });
    expect(rows[0].status).toBe("odenmedi");
    expect(Number(rows[0].paidAmount)).toBe(1000);
    expect(rows[0].remainingAmount).toBe(2500);
    expect(rows[0].totalDueAmount).toBe(2500);
    expect(rows[0].unpaidMonths[0]).toMatchObject({ label: "Eylül 2025", amount: 3500, paidAmount: 1000, remainingAmount: 2500 });
  });

  test("birden fazla kısmi ödeme borcu kapatır: son ödemede ay 'Ödendi' olur, her ödeme ayrı gelir satırıdır", async () => {
    const s = await seed("PartialManyBranch");
    const before = await getFinanceSummary({});

    await s.pay(1000);
    await s.pay(1500.25);
    expect((await s.reload()).status).toBe("odenmedi");
    const last = await s.pay(999.75);
    expect(last.fullyPaid).toBe(1);

    const row = await s.reload();
    expect([row.status, Number(row.amount), Number(row.paidAmount)]).toEqual(["odendi", 3500, 3500]);
    expect(row.paidAt).not.toBeNull();
    expect(row.confirmedBy).toBe(s.user.id);

    const collections = await listPaymentCollections({ paymentId: s.payment.id, branchId: s.branch.id });
    expect(collections.items.map((i) => Number(i.amount))).toEqual([1000, 1500.25, 999.75]);
    expect(collections.remainingAmount).toBe(0);
    expect((await getFinanceSummary({})).netBalance - before.netBalance).toBe(3500);
    expect((await s.logs()).map((l) => l.actionType)).toEqual(["PARTIAL_PAID", "PARTIAL_PAID", "PAID"]);

    const rows = await listPayments({ branchId: s.branch.id, studentId: s.student.id });
    expect(rows[0].pendingMonths).toEqual([]);
    expect(rows[0].totalDueAmount).toBe(0);
  });

  test("fazla ödeme reddedilir ve hiçbir şey yazılmaz (ilk ödemede de, kısmi ödemeden sonra da)", async () => {
    const s = await seed("OverpayBranch");

    await expect(s.pay(3500.01)).rejects.toThrow("kalan borçtan");
    await s.pay(3000);
    await expect(s.pay(500.01)).rejects.toThrow("kalan borçtan");
    // Eski tek dönemlik uç da aynı kurala uyar.
    await expect(markPaymentPaid(s.payment.id, s.user.id, true, 600, "muhammet")).rejects.toThrow("kalan borçtan");

    const row = await s.reload();
    expect([row.status, Number(row.paidAmount)]).toEqual(["odenmedi", 3000]);
    expect(await prisma.financeTransaction.count({ where: { paymentId: s.payment.id } })).toBe(1);
  });

  test("toplu tahsilatta bir ay fazla ödeme içeriyorsa hiçbiri uygulanmaz (atomik)", async () => {
    const s = await seed("OverpayAtomicBranch");
    const oct = await prisma.payment.create({
      data: { studentId: s.student.id, periodYear: 2025, periodMonth: 10, dueDay: 15, dueDate: new Date(Date.UTC(2025, 9, 15)), amount: 3500 },
    });

    await expect(
      settlePayments({ items: [{ paymentId: s.payment.id, amount: 1000 }, { paymentId: oct.id, amount: 4000 }], confirm: true, ...s.ctx })
    ).rejects.toThrow("Ekim 2025");

    expect(Number((await s.reload()).paidAmount)).toBe(0);
    expect(await prisma.financeTransaction.count({ where: { studentId: s.student.id } })).toBe(0);
    expect(await prisma.studentPaymentLog.count({ where: { studentId: s.student.id } })).toBe(0);
  });

  test("negatif, sıfır, boş ve 2'den fazla ondalıklı tutar reddedilir", async () => {
    const s = await seed("PartialInvalidBranch");
    for (const bad of [0, -1, 100.123, NaN, undefined as unknown as number]) {
      await expect(s.pay(bad)).rejects.toThrow();
    }
    expect(Number((await s.reload()).paidAmount)).toBe(0);
  });

  test("tutar verilmeden işaretleme (eski çağrı şekli) kalan borcun tamamını tahsil eder", async () => {
    const s = await seed("LegacyMarkPaidBranch");
    await s.pay(1200);

    const paid = await markPaymentPaid(s.payment.id, s.user.id, true, undefined, "muhammet");
    expect([paid.status, Number(paid.amount), Number(paid.paidAmount)]).toEqual(["odendi", 3500, 3500]);
    const incomes = await prisma.financeTransaction.findMany({ where: { paymentId: s.payment.id, isDeleted: false }, orderBy: { createdAt: "asc" } });
    expect(incomes.map((i) => Number(i.amount))).toEqual([1200, 2300]);
  });

  test("eşzamanlı iki tahsilat toplamı aşamaz: biri geçer, diğeri reddedilir", async () => {
    const s = await seed("PartialRaceBranch");
    const results = await Promise.allSettled([s.pay(2000), s.pay(2000)]);
    expect(results.filter((r) => r.status === "fulfilled").length).toBe(1);
    expect(Number((await s.reload()).paidAmount)).toBe(2000);
    expect(await prisma.financeTransaction.count({ where: { paymentId: s.payment.id, isDeleted: false } })).toBe(1);
  });
});

describe("kısmi ödemesi olan ayın tutarını değiştirme", () => {
  test("ödenenden düşük tutar 'Yanlış tutar' hatası verir; yüksek tutar kalanı artırır", async () => {
    const s = await seed("AmountBelowPaidBranch");
    await s.pay(2000);

    await expect(updatePaymentAmount({ paymentId: s.payment.id, amount: 1999.99, ...s.ctx })).rejects.toThrow("Yanlış tutar");
    expect(Number((await s.reload()).amount)).toBe(3500);

    const res = await updatePaymentAmount({ paymentId: s.payment.id, amount: 5000, ...s.ctx });
    expect([res.status, res.remainingAmount]).toEqual(["odenmedi", 3000]);
  });

  test("tutar ödenene eşitlenirse kalan 0 olur ve ay 'Ödendi'ye geçer; yeni gelir yazılmaz", async () => {
    const s = await seed("AmountEqualsPaidBranch");
    await s.pay(2000);

    const res = await updatePaymentAmount({ paymentId: s.payment.id, amount: 2000, ...s.ctx });
    expect([res.status, Number(res.amount), res.remainingAmount]).toEqual(["odendi", 2000, 0]);
    expect((await s.reload()).paidAt).not.toBeNull();
    expect(await prisma.financeTransaction.count({ where: { paymentId: s.payment.id, isDeleted: false } })).toBe(1);
  });
});

describe("kısmi ödemeyi geri alma", () => {
  test("tek tahsilat geri alınır: gelir soft-delete edilir, ödenen azalır, kasadan düşer, REVERTED logu yazılır", async () => {
    const s = await seed("RevertOneBranch");
    await s.pay(1000);
    await s.pay(700);
    const before = await getFinanceSummary({});
    const { items } = await listPaymentCollections({ paymentId: s.payment.id, branchId: s.branch.id });

    const res = await revertPaymentCollection({ paymentId: s.payment.id, transactionId: items[0].id, ...s.ctx });
    expect([res.status, Number(res.paidAmount), res.remainingAmount, Number(res.revertedAmount)]).toEqual(["odenmedi", 700, 2800, 1000]);
    expect(before.netBalance - (await getFinanceSummary({})).netBalance).toBe(1000);

    const deleted = await prisma.financeTransaction.findUniqueOrThrow({ where: { id: items[0].id } });
    expect([deleted.isDeleted, deleted.deletedBy]).toEqual([true, s.user.id]);
    expect((await s.logs()).map((l) => [l.actionType, Number(l.amount)])).toEqual([["PARTIAL_PAID", 1000], ["PARTIAL_PAID", 700], ["REVERTED", 1000]]);

    // Aynı tahsilat ikinci kez geri alınamaz; başka dönemin tahsilatı bu dönem üzerinden geri alınamaz.
    await expect(revertPaymentCollection({ paymentId: s.payment.id, transactionId: items[0].id, ...s.ctx })).rejects.toThrow();
    const other = await seed("RevertOtherBranch");
    await expect(revertPaymentCollection({ paymentId: other.payment.id, transactionId: items[1].id, ...other.ctx })).rejects.toThrow();
    expect(Number((await s.reload()).paidAmount)).toBe(700);
  });

  test("kısmi ödemelerle kapanmış ayın tek tahsilatı geri alınırsa ay tekrar 'Ödenmedi' olur", async () => {
    const s = await seed("RevertClosedBranch");
    await s.pay(2000);
    await s.pay(1500);
    expect((await s.reload()).status).toBe("odendi");
    const { items } = await listPaymentCollections({ paymentId: s.payment.id, branchId: s.branch.id });

    await revertPaymentCollection({ paymentId: s.payment.id, transactionId: items[1].id, ...s.ctx });
    const row = await s.reload();
    expect([row.status, Number(row.amount), Number(row.paidAmount), row.paidAt, row.confirmedBy]).toEqual(["odenmedi", 3500, 2000, null, null]);

    // Kalan tekrar ödenebilir.
    await s.pay(1500);
    expect((await s.reload()).status).toBe("odendi");
  });

  test("'Geri Al': kısmi ödemelerle kapanmış ayda yalnızca SON ödeme geri alınır, önceki ödemeler kalır", async () => {
    const s = await seed("RevertLastBranch");
    await s.pay(2000);
    await s.pay(1000);
    await s.pay(500);
    expect((await s.reload()).status).toBe("odendi");
    const before = await getFinanceSummary({});

    const res = await revertPayment({ studentId: s.student.id, paymentId: s.payment.id, ...s.ctx });
    expect([Number(res.revertedAmount), Number(res.paidAmount), res.remainingAmount]).toEqual([500, 3000, 500]);
    const row = await s.reload();
    expect([row.status, Number(row.amount), Number(row.paidAmount), row.paidAt]).toEqual(["odenmedi", 3500, 3000, null]);
    const active = await prisma.financeTransaction.findMany({ where: { paymentId: s.payment.id, isDeleted: false }, orderBy: { createdAt: "asc" } });
    expect(active.map((i) => Number(i.amount))).toEqual([2000, 1000]);
    expect(before.netBalance - (await getFinanceSummary({})).netBalance).toBe(500);
    const logs = await s.logs();
    expect([logs[logs.length - 1].actionType, Number(logs[logs.length - 1].amount)]).toEqual(["REVERTED", 500]);

    // Ay artık "Ödendi" değil: ikinci kez "Geri Al" reddedilir; kalan 500 tekrar ödenebilir.
    await expect(revertPayment({ studentId: s.student.id, paymentId: s.payment.id, ...s.ctx })).rejects.toThrow("zaten ödenmemiş");
    await s.pay(500);
    expect((await s.reload()).status).toBe("odendi");
  });

  test("'Geri Al': tek seferde ödenmiş ayda ödemenin tamamı geri alınır (eski davranış)", async () => {
    const s = await seed("RevertSingleBranch");
    await s.pay(3500);

    const res = await revertPayment({ studentId: s.student.id, paymentId: s.payment.id, ...s.ctx });
    expect(Number(res.revertedAmount)).toBe(3500);
    const row = await s.reload();
    expect([row.status, Number(row.amount), Number(row.paidAmount)]).toEqual(["odenmedi", 3500, 0]);
    expect(await prisma.financeTransaction.count({ where: { paymentId: s.payment.id, isDeleted: false } })).toBe(0);
  });

  test("'Geri Al': gelir kaydı olmayan eski 'Ödendi' dönem tamamen ödenmemişe döner", async () => {
    const s = await seed("RevertLegacyBranch");
    await prisma.payment.update({ where: { id: s.payment.id }, data: { status: "odendi", paidAmount: 3500, paidAt: new Date() } });

    const res = await revertPayment({ studentId: s.student.id, paymentId: s.payment.id, ...s.ctx });
    expect(Number(res.revertedAmount)).toBe(3500);
    expect(Number((await s.reload()).paidAmount)).toBe(0);
  });
});

describe("eski kayıtların görünümü", () => {
  test("migration öncesinden kalan 'Ödendi' tam ödenmiş, 'Ödenmedi' hiç ödenmemiş görünür", async () => {
    const branch = await createBranch("LegacyViewBranch");
    const { student } = await createStudent(branch.id);
    const d = (m: number) => new Date(Date.UTC(2025, m - 1, 15));
    // Migration'ın yaptığı dönüşüm: odendi → paid_amount = amount; odenmedi → 0.
    await prisma.payment.create({ data: { studentId: student.id, periodYear: 2025, periodMonth: 8, dueDay: 15, dueDate: d(8), amount: 3000, paidAmount: 3000, status: "odendi", paidAt: new Date() } });
    // paid_amount doldurulmadan doğrudan "odendi" yazılmış satır da tam ödenmiş sayılır.
    await prisma.payment.create({ data: { studentId: student.id, periodYear: 2025, periodMonth: 7, dueDay: 15, dueDate: d(7), amount: 2800, status: "odendi", paidAt: new Date() } });
    await prisma.payment.create({ data: { studentId: student.id, periodYear: 2025, periodMonth: 9, dueDay: 15, dueDate: d(9), amount: 3500 } });

    const rows = await listPayments({ branchId: branch.id, studentId: student.id });
    const view = Object.fromEntries(rows.map((r) => [r.periodMonth, [r.status, Number(r.amount), Number(r.paidAmount), r.remainingAmount]]));
    expect(view).toEqual({
      7: ["odendi", 2800, 2800, 0],
      8: ["odendi", 3000, 3000, 0],
      9: ["odenmedi", 3500, 0, 3500],
    });
    expect(rows[0].totalDueAmount).toBe(3500);
    expect(rows[0].pendingMonths.map((m) => m.label)).toEqual(["Eylül 2025"]);
  });

  test("migration SQL'i: 'odendi' satırlarını tam ödenmiş yapar, 'odenmedi' satırlarına dokunmaz", async () => {
    const branch = await createBranch("LegacySqlBranch");
    const { student } = await createStudent(branch.id);
    const d = (m: number) => new Date(Date.UTC(2025, m - 1, 15));
    const paid = await prisma.payment.create({ data: { studentId: student.id, periodYear: 2025, periodMonth: 5, dueDay: 15, dueDate: d(5), amount: 4100, status: "odendi", paidAt: new Date() } });
    const unpaid = await prisma.payment.create({ data: { studentId: student.id, periodYear: 2025, periodMonth: 6, dueDay: 15, dueDate: d(6), amount: 3500 } });

    // migration.sql içindeki backfill ifadesinin aynısı (bu öğrenciyle sınırlı).
    await prisma.$executeRaw`UPDATE "payments" SET "paid_amount" = "amount" WHERE "status" = 'odendi' AND "student_id" = ${student.id}`;

    expect(Number((await prisma.payment.findUniqueOrThrow({ where: { id: paid.id } })).paidAmount)).toBe(4100);
    expect(Number((await prisma.payment.findUniqueOrThrow({ where: { id: unpaid.id } })).paidAmount)).toBe(0);
  });

  test("veritabanı kısıtı: ödenen tutar toplamı aşamaz ve negatif olamaz", async () => {
    const s = await seed("CheckConstraintBranch");
    await expect(prisma.payment.update({ where: { id: s.payment.id }, data: { paidAmount: 3500.01 } })).rejects.toThrow();
    await expect(prisma.payment.update({ where: { id: s.payment.id }, data: { paidAmount: -1 } })).rejects.toThrow();
  });
});

describe("ay aktarımı (rollover) ile etkileşim", () => {
  test("elle değiştirilen tutar ve kısmi ödeme, devir tekrar çalışsa da korunur", async () => {
    const branch = await createBranch("RolloverKeepBranch");
    const { user } = await createAdmin();
    const { student } = await createStudent(branch.id); // ödeme günü 15
    const ctx = { branchId: branch.id, adminId: user.id, adminUsername: "muhammet" };
    const get = (m: number) => prisma.payment.findUniqueOrThrow({ where: { studentId_periodYear_periodMonth: { studentId: student.id, periodYear: 2095, periodMonth: m } } });

    // 15 Mart 2095 devri: Şubat (snapshot) ve Mart satırları varsayılan tutarla (3500) açılır.
    await rolloverBillingCycle(at(2095, 3, 15));
    const march = await get(3);
    expect([march.status, Number(march.amount)]).toEqual(["odenmedi", 3500]);

    // Yönetici Mart'ın tutarını değiştirir ve kısmi ödeme alır.
    await updatePaymentAmount({ paymentId: march.id, amount: 4800, ...ctx });
    await settlePayments({ items: [{ paymentId: march.id, amount: 1800 }], confirm: true, ...ctx });

    // Aynı günün devri tekrar çalışır (sunucu yeniden başladı / manuel tetikleme) + sonraki ayın devri.
    await rolloverBillingCycle(at(2095, 3, 15));
    await rolloverBillingCycle(at(2095, 4, 15));

    const after = await get(3);
    expect([after.status, Number(after.amount), Number(after.paidAmount)]).toEqual(["odenmedi", 4800, 1800]);

    // Tutar değişikliği yalnızca o ayı etkiler: Mart ödenmediği için Nisan varsayılan tutarla açılır.
    const april = await get(4);
    expect([april.status, Number(april.amount), Number(april.paidAmount)]).toEqual(["odenmedi", 3500, 0]);
  });

  test("kısmi ödemelerle kapanan ayın sonraki aya taşınan tutarı TOPLAM tutardır (son taksit değil)", async () => {
    const branch = await createBranch("RolloverTotalBranch");
    const { user } = await createAdmin();
    const { student } = await createStudent(branch.id);
    const ctx = { branchId: branch.id, adminId: user.id, adminUsername: "muhammet" };
    const may = await prisma.payment.create({
      data: { studentId: student.id, periodYear: 2094, periodMonth: 5, dueDay: 15, dueDate: new Date(Date.UTC(2094, 4, 15)), amount: 4000 },
    });
    await settlePayments({ items: [{ paymentId: may.id, amount: 3000 }], confirm: true, ...ctx });
    await settlePayments({ items: [{ paymentId: may.id, amount: 1000 }], confirm: true, ...ctx });

    await rolloverBillingCycle(at(2094, 6, 15));

    const june = await prisma.payment.findUniqueOrThrow({ where: { studentId_periodYear_periodMonth: { studentId: student.id, periodYear: 2094, periodMonth: 6 } } });
    expect([june.status, Number(june.amount), Number(june.paidAmount)]).toEqual(["odenmedi", 4000, 0]);
  });
});

describe("raporlar", () => {
  test("ödeme hareketleri geçmişi kısmi ödeme ve tutar değişikliğini (eski tutarla) döndürür", async () => {
    const s = await seed("LogListBranch");
    await updatePaymentAmount({ paymentId: s.payment.id, amount: 4000, ...s.ctx });
    await s.pay(1500);

    const all = await listPaymentLogs({ branchId: s.branch.id, page: 1, pageSize: 20 });
    expect(all.items.map((i) => i.actionType).sort()).toEqual(["AMOUNT_CHANGED", "PARTIAL_PAID"]);
    const changed = await listPaymentLogs({ branchId: s.branch.id, page: 1, pageSize: 20, actionType: "AMOUNT_CHANGED" });
    expect(changed.items.map((i) => [Number(i.amount), Number(i.previousAmount), i.period])).toEqual([[4000, 3500, "9/2025"]]);
  });

  test("PDF ekstre kısmi ödemeli öğrenci için hatasız üretilir", async () => {
    const s = await seed("PdfPartialBranch");
    await s.pay(1250.5);
    const { bytes } = await generatePaymentReportPdf(s.student.id);
    expect(bytes.length).toBeGreaterThan(1000);
  });
});
