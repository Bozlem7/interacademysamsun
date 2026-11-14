import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../config/prisma";
import { requireAuth, requireRole, requirePaymentConfirmationAccess } from "../../common/middleware/auth";
import { validateBody } from "../../common/middleware/validate";
import { ForbiddenError, NotFoundError } from "../../common/errors/AppError";
import * as service from "./payments.service";

export const paymentsRouter = Router();

paymentsRouter.use(requireAuth);

paymentsRouter.get("/", async (req, res) => {
  const { periodYear, periodMonth, status } = req.query as Record<string, string>;
  const { role, studentId, branchId } = req.auth!;

  if (role === "egitmen") throw new ForbiddenError();

  const filters: any = {
    periodYear: periodYear ? Number(periodYear) : undefined,
    periodMonth: periodMonth ? Number(periodMonth) : undefined,
    status,
    branchId,
    activeStudentsOnly: role === "yonetici",
  };
  if (role === "veli") filters.studentId = studentId;

  res.json(await service.listPayments(filters));
});

const markPaidSchema = z.object({ confirm: z.literal(true), paidAmount: z.number().positive().optional() });

paymentsRouter.patch(
  "/:id/status",
  requireRole("yonetici"),
  requirePaymentConfirmationAccess(),
  validateBody(markPaidSchema),
  async (req, res) => {
    const existing = await prisma.payment.findUnique({ where: { id: req.params.id }, include: { student: true } });
    if (!existing) throw new NotFoundError("Ödeme kaydı bulunamadı");
    if (existing.student.branchId !== req.auth!.branchId) throw new ForbiddenError("Bu ödeme farklı bir şubeye ait");

    const payment = await service.markPaymentPaid(
      req.params.id,
      req.auth!.sub,
      req.body.confirm,
      req.body.paidAmount,
      req.auth!.username
    );
    res.json(payment);
  }
);

const settleSchema = z.object({
  items: z.array(z.object({ paymentId: z.string().uuid(), amount: z.number().positive(), note: z.string().max(300).optional() })).min(1),
  confirm: z.literal(true),
});

// Birikmiş borç tahsilatı: seçilen birden fazla dönemi tek transaction'da "Ödendi" yapar.
paymentsRouter.post(
  "/settle",
  requireRole("yonetici"),
  requirePaymentConfirmationAccess(),
  validateBody(settleSchema),
  async (req, res) => {
    res.json(
      await service.settlePayments({
        items: req.body.items,
        branchId: req.auth!.branchId,
        confirm: req.body.confirm,
        adminId: req.auth!.sub,
        adminUsername: req.auth!.username,
      })
    );
  }
);

const updateAmountSchema = z.object({ amount: z.number().positive() });

// "Tutarı Değiştir": ödenmemiş dönemin toplam tutarını, dönemi "Ödendi" yapmadan günceller.
paymentsRouter.patch(
  "/:id/amount",
  requireRole("yonetici"),
  requirePaymentConfirmationAccess(),
  validateBody(updateAmountSchema),
  async (req, res) => {
    res.json(
      await service.updatePaymentAmount({
        paymentId: req.params.id,
        amount: req.body.amount,
        branchId: req.auth!.branchId,
        adminId: req.auth!.sub,
        adminUsername: req.auth!.username,
      })
    );
  }
);

// Bir dönemin tahsilat dökümü (kısmi ödemeler).
paymentsRouter.get("/:id/collections", requireRole("yonetici"), async (req, res) => {
  res.json(await service.listPaymentCollections({ paymentId: req.params.id, branchId: req.auth!.branchId }));
});

const revertCollectionSchema = z.object({ confirm: z.literal(true) });

// Tek bir tahsilatı (kısmi ödemeyi) geri alır.
paymentsRouter.post(
  "/:id/collections/:transactionId/revert",
  requireRole("yonetici"),
  requirePaymentConfirmationAccess(),
  validateBody(revertCollectionSchema),
  async (req, res) => {
    res.json(
      await service.revertPaymentCollection({
        paymentId: req.params.id,
        transactionId: req.params.transactionId,
        branchId: req.auth!.branchId,
        adminId: req.auth!.sub,
        adminUsername: req.auth!.username,
      })
    );
  }
);

// 15/30 döngü devrinin manuel tetikleyicisi (günlük cron'un aynısı; idempotent).
paymentsRouter.post("/run-rollover", requireRole("yonetici"), async (_req, res) => {
  res.json(await service.rolloverBillingCycle());
});

paymentsRouter.post("/run-overdue-check", requireRole("yonetici"), async (_req, res) => {
  res.json(await service.runOverdueNotificationCheck());
});

export const feeSettingsRouter = Router();
feeSettingsRouter.use(requireAuth);

feeSettingsRouter.get("/", async (_req, res) => {
  const settings = await prisma.feeSettings.upsert({
    where: { id: 1 },
    create: { id: 1, monthlyFee: 3500 },
    update: {},
  });
  res.json(settings);
});

const feeSchema = z.object({ monthlyFee: z.number().positive() });

feeSettingsRouter.put("/", requireRole("yonetici"), validateBody(feeSchema), async (req, res) => {
  const settings = await prisma.feeSettings.upsert({
    where: { id: 1 },
    create: { id: 1, monthlyFee: req.body.monthlyFee, updatedBy: req.auth!.sub },
    update: { monthlyFee: req.body.monthlyFee, updatedBy: req.auth!.sub },
  });
  res.json(settings);
});
