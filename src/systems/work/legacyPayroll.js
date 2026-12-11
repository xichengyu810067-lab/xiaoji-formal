// Pay and penalties for the per-guild work of the old rules (the "legacy" scope; the global work
// cycle is in jobCycle.js and payroll.js), split out of workService.js in 1.3.7: creating a work
// penalty, working out a job's payroll from its saved rule snapshot (with the translator's external
// servers, the venue maker bonus and the active penalties), and what refunding an appealed legacy
// penalty gives back. The code is unchanged; workService.js still exports createWorkPenaltyWithApi.

const { CoinServiceError, TransactionType } = require('../economy/coinService');
const { calculatePrimaryPenaltyRefundAmount } = require('./payroll');
const { listUnpaidLegacyMakerBonusItemsWithApi } = require('../casino/venueOrders');
const {
  TASK_STATUS,
  PenaltyStatus,
  APPEAL_WINDOW_DAYS,
  BASIC_SALARY_RATIO,
  VALID_PAYROLL_TASK_STATUSES,
  nowIso,
  addDaysIso,
  getTaiwanDateLabel,
  getJobType,
  mapJob,
  mapTask,
  mapPenalty,
  normalizeDescription,
  normalizeExternalServerCount,
  insertWorkAuditLog,
} = require('./workModel');

function createWorkPenaltyWithApi(
  api,
  {
    guildId,
    userId,
    jobId,
    jobName,
    taskId = null,
    sourceType = 'work_task',
    sourceId = null,
    sourceChannelId = null,
    penaltyDate = null,
    amount = null,
    reason = '工作任務逾期未完成',
    createdAt = nowIso(),
  }
) {
  const jobRow = api.get('SELECT * FROM coin_jobs WHERE guild_id = ? AND id = ?', [guildId, jobId]);
  if (!jobRow) {
    return null;
  }

  const jobType = getJobType(jobName || jobRow.job_name);
  const dailySalary = Number(jobType?.salary ?? jobRow.daily_salary ?? 0);
  const penaltyAmount = Math.max(0, Math.min(amount === null ? dailySalary : Number(amount || 0), dailySalary));
  if (penaltyAmount <= 0) {
    return null;
  }

  const dateLabel = penaltyDate || getTaiwanDateLabel(new Date(createdAt));
  const existing = api.get(
    `SELECT *
     FROM coin_work_penalties
     WHERE guild_id = ?
       AND user_id = ?
       AND job_id = ?
       AND penalty_date = ?
       AND status IN (?, ?)
     ORDER BY id ASC
     LIMIT 1`,
    [guildId, userId, jobId, dateLabel, PenaltyStatus.ACTIVE, PenaltyStatus.APPEALED]
  );

  if (existing) {
    return mapPenalty(existing);
  }

  const appealDeadlineAt = addDaysIso(createdAt, APPEAL_WINDOW_DAYS);
  api.run(
    `INSERT INTO coin_work_penalties
      (
        guild_id, user_id, job_id, job_name, task_id, source_type, source_id, source_channel_id,
        penalty_date, daily_salary, penalty_amount, status, reason, appeal_deadline_at, created_at, updated_at
      )
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      guildId,
      userId,
      jobId,
      jobName || jobRow.job_name,
      taskId,
      sourceType,
      sourceId,
      sourceChannelId,
      dateLabel,
      dailySalary,
      penaltyAmount,
      PenaltyStatus.ACTIVE,
      normalizeDescription(reason, '工作任務逾期未完成'),
      appealDeadlineAt,
      createdAt,
      createdAt,
    ]
  );

  const penaltyId = Number(api.get('SELECT last_insert_rowid() AS id').id);
  insertWorkAuditLog(api, {
    guildId,
    operatorId: 'system',
    targetUserId: userId,
    action: 'work:penalty-created',
    reason,
    details: { penaltyId, jobId, jobName: jobName || jobRow.job_name, penaltyAmount, taskId, sourceType, sourceId },
    createdAt,
  });

  return mapPenalty(api.get('SELECT * FROM coin_work_penalties WHERE id = ?', [penaltyId]));
}

function calculatePayrollForJob(api, jobRow, snapshot) {
  const job = mapJob(jobRow);
  if (!snapshot || snapshot.job_id !== job.id || snapshot.user_id !== job.userId ||
      snapshot.source_guild_id !== job.guildId || snapshot.rule_version !== 'legacy-v21') {
    throw new CoinServiceError('WORK_SNAPSHOT_REQUIRED', '舊工作薪資規則未固定，暫停結算。');
  }
  const rules = JSON.parse(snapshot.rules_json);
  const currentDailySalary = Number(snapshot.daily_salary);
  const baseSalary = currentDailySalary * Number(snapshot.work_days);
  const validRows = api
    .all(
      `SELECT *
       FROM coin_work_tasks
       WHERE guild_id = ?
         AND job_id = ?
         AND completed_at IS NOT NULL
         AND status IN (${VALID_PAYROLL_TASK_STATUSES.map(() => '?').join(', ')})
         AND is_paid = 0
       ORDER BY created_at ASC, id ASC`,
      [job.guildId, job.id, ...VALID_PAYROLL_TASK_STATUSES]
    )
    .map(mapTask);
  const noWorkRows = validRows.filter((task) => task.status === TASK_STATUS.NO_WORK_AVAILABLE);
  const workRows = validRows.filter((task) => task.status !== TASK_STATUS.NO_WORK_AVAILABLE);
  const totalTasks = workRows.length;
  const completedTasks = totalTasks;
  const externalServerCount =
    job.jobName === '翻譯官'
      ? calculateTranslatorExternalServerCount(workRows)
      : 0;
  const externalServerBonus = Number(rules.translatorBonus || 0);
  const translatorExtraAmount = externalServerCount * externalServerBonus;
  const venueBonus = calculateVenueBonusForJob(api, job);
  const penalties = calculateActivePenaltiesForJob(api, job);
  const extraAmount = translatorExtraAmount + venueBonus.amount;

  if (totalTasks === 0) {
    if (noWorkRows.length > 0) {
      const basicSalaryAmount = Math.round(baseSalary * BASIC_SALARY_RATIO);
      const paidAmount = Math.max(0, basicSalaryAmount - penalties.amount);
      const penaltyReason =
        penalties.amount > 0 ? ` 逾期扣薪 ${penalties.penaltyIds.length} 筆，扣除 ${penalties.amount} 吉幣。` : '';

      return {
        job,
        baseSalary,
        totalTasks: noWorkRows.length,
        completedTasks: 0,
        externalServerCount: 0,
        extraAmount: 0,
        venueBonusAmount: 0,
        venueBonusItemIds: [],
        penaltyAmount: penalties.amount,
        penaltyIds: penalties.penaltyIds,
        payRatio: BASIC_SALARY_RATIO,
        paidAmount,
        payableTaskIds: noWorkRows.map((task) => task.id),
        reason: `已回報今天沒有可執行工作，發放 ${Math.round(BASIC_SALARY_RATIO * 100)}% 基本薪資：${baseSalary} x ${BASIC_SALARY_RATIO}。${penaltyReason}`.trim(),
        transactionType: TransactionType.BASIC_SALARY,
      };
    }

    return {
      job,
      baseSalary,
      totalTasks,
      completedTasks: 0,
      externalServerCount: 0,
      extraAmount: 0,
      venueBonusAmount: 0,
      venueBonusItemIds: [],
      penaltyAmount: penalties.amount,
      penaltyIds: penalties.penaltyIds,
      payRatio: 0,
      paidAmount: 0,
      payableTaskIds: [],
      reason: '尚未找到有效工作內容，因此本次不發薪。請先提交工作內容。',
      transactionType: TransactionType.BASIC_SALARY,
    };
  }

  const grossAmount = baseSalary + extraAmount;
  const paidAmount = Math.max(0, grossAmount - penalties.amount);
  const extraReason =
    job.jobName === '翻譯官'
      ? `翻譯官外部伺服器任務 ${externalServerCount} 個，加給 ${translatorExtraAmount} 吉幣。`
      : '';
  const venueReason = venueBonus.amount > 0 ? `場館訂單獎金 ${venueBonus.itemIds.length} 筆，加給 ${venueBonus.amount} 吉幣。` : '';
  const penaltyReason = penalties.amount > 0 ? `逾期扣薪 ${penalties.penaltyIds.length} 筆，扣除 ${penalties.amount} 吉幣。` : '';

  return {
    job,
    baseSalary,
    totalTasks,
    completedTasks,
    externalServerCount,
    extraAmount,
    venueBonusAmount: venueBonus.amount,
    venueBonusItemIds: venueBonus.itemIds,
    penaltyAmount: penalties.amount,
    penaltyIds: penalties.penaltyIds,
    payRatio: 1,
    paidAmount,
    payableTaskIds: validRows.map((task) => task.id),
    reason: [`有效提交 ${completedTasks} 筆，依新版職業日薪計算：${currentDailySalary} x ${job.workDays} 天。`, extraReason, venueReason, penaltyReason]
      .filter(Boolean)
      .join(' '),
    transactionType: TransactionType.WORK_SALARY,
  };
}

function calculateTranslatorExternalServerCount(tasks) {
  const uniqueByDate = new Set();
  let countWithoutIds = 0;

  for (const task of tasks) {
    const ids = task.externalServerIds || [];

    if (ids.length) {
      const dateLabel = getTaiwanDateLabel(new Date(task.createdAt));
      for (const id of ids) {
        uniqueByDate.add(`${dateLabel}:${id}`);
      }
      continue;
    }

    countWithoutIds += normalizeExternalServerCount(task.externalServerCount);
  }

  return uniqueByDate.size + countWithoutIds;
}

function calculateVenueBonusForJob(api, job) {
  if (!['廚師', '調酒師'].includes(job.jobName)) {
    return { amount: 0, itemIds: [] };
  }

  const rows = listUnpaidLegacyMakerBonusItemsWithApi(api, { guildId: job.guildId, userId: job.userId, jobId: job.id });

  return {
    amount: rows.reduce((sum, row) => sum + Number(row.bonus_amount || 0), 0),
    itemIds: rows.map((row) => Number(row.id)),
  };
}

function calculateActivePenaltiesForJob(api, job) {
  const rows = api.all(
    `SELECT id, penalty_amount
     FROM coin_work_penalties
     WHERE guild_id = ?
       AND user_id = ?
       AND job_id = ?
       AND status = ?
       AND applied_at IS NULL
     ORDER BY created_at ASC, id ASC`,
    [job.guildId, job.userId, job.id, PenaltyStatus.ACTIVE]
  );

  return {
    amount: rows.reduce((sum, row) => sum + Number(row.penalty_amount || 0), 0),
    penaltyIds: rows.map((row) => Number(row.id)),
  };
}

// Payroll marks a penalty applied even when the pay it was taken from was already used up, so what a
// legacy penalty really took is worked out from the payroll receipt, the way a primary job's refund is:
// penalties are taken from the gross in id order. The legacy receipt keeps the pay paid, the base salary
// and the pay ratio but not the gross, so the gross is rebuilt from them. When the pay was used up in a
// worked job its extras are not on the receipt; the base salary is then used, which never refunds more
// than was taken.
function calculateLegacyPenaltyRefundAmount(api, penalty) {
  const payroll = api.get(
    'SELECT base_salary, pay_ratio, paid_amount FROM coin_payroll_history WHERE job_id = ? ORDER BY id DESC LIMIT 1',
    [penalty.jobId]
  );
  if (!payroll) {
    throw new CoinServiceError('WORK_PAYROLL_REQUIRED', '扣薪已有套用紀錄但缺少發薪收據，暫停退款。');
  }

  const applied = api.get(
    `SELECT COALESCE(SUM(penalty_amount), 0) AS total,
            COALESCE(SUM(CASE WHEN id < ? THEN penalty_amount ELSE 0 END), 0) AS prior
     FROM coin_work_penalties
     WHERE job_id = ? AND user_id = ? AND applied_at IS NOT NULL`,
    [penalty.id, penalty.jobId, penalty.userId]
  );
  const baseSalary = Number(payroll.base_salary);
  const payRatio = Number(payroll.pay_ratio);
  const paidAmount = Number(payroll.paid_amount);
  let grossAmount;

  if (payRatio <= 0) {
    grossAmount = 0;
  } else if (payRatio < 1) {
    grossAmount = Math.round(baseSalary * payRatio);
  } else {
    grossAmount = paidAmount > 0 ? paidAmount + Number(applied.total) : baseSalary;
  }

  return calculatePrimaryPenaltyRefundAmount(
    { gross_amount: grossAmount, paid_amount: paidAmount },
    { amount: penalty.penaltyAmount },
    Number(applied.prior)
  );
}

module.exports = {
  createWorkPenaltyWithApi,
  calculatePayrollForJob,
  calculateLegacyPenaltyRefundAmount,
};
