// The work system's shared vocabulary, split out of workService.js in 1.3.7: the job types, the
// job, task, penalty, appeal and payroll statuses, the limits, the Taiwan-time helpers, the input
// checks and the mappers that turn database rows into the objects callers see. The code is
// unchanged. workService.js still exports the constants and helpers it exported before, so callers
// load them from the same path.

const { CoinServiceError, insertAdminLog } = require('../economy/coinService');

const JOB_TYPES = Object.freeze([
  {
    name: '會計師',
    salary: 500,
    rank: '正一品官員',
    roleName: '小吉會計師',
    reportChannelName: '會計師',
    description: '權管吉幣動向，需於每日 22:00 前彙整完畢並發布。',
  },
  {
    name: '老師',
    salary: 400,
    rank: '正二品官員',
    roleName: '小吉老師',
    reportChannelName: '老師',
    description: '權管學術交流。每日需分享 3 個不重複的新知識，學科不拘。',
  },
  {
    name: '翻譯官',
    salary: 300,
    rank: '正三品官員',
    roleName: '小吉翻譯官',
    reportChannelName: '翻譯官',
    externalServerBonus: 200,
    description:
      '權管翻譯外交事務。基本日薪 300 吉幣；每成功處理 1 個外部伺服器任務，額外加發 200 吉幣。',
  },
  {
    name: '小幫手',
    salary: 200,
    rank: '正四品官員',
    roleName: '小吉小幫手',
    reportChannelName: '小幫手',
    description: '權管本朝各種雜事。每日最多承接 3 件一般雜務，不包含其他職業的專職工作。',
  },
  {
    name: '清潔工',
    salary: 100,
    rank: '正五品官員',
    roleName: '小吉清潔工',
    reportChannelName: '清潔工',
    description: '權管本朝整潔。負責檢查指定頻道、回報洗版或錯頻訊息，維持頻道乾淨。',
  },
  {
    name: '迎賓員',
    salary: 50,
    rank: '正六品官員',
    roleName: '小吉迎賓員',
    reportChannelName: '迎賓員',
    description: '權管本朝接待。有新人時發送歡迎訊息；無新人時可透過簡單活絡聊天完成工作。',
  },
  {
    name: '廚師',
    salary: 70,
    rank: '正七品官員',
    roleName: '小吉廚師',
    reportChannelName: '廚師',
    description: '權管賭場餐廳餐點製作。被指派餐點後需親自送出製作過程。',
  },
  {
    name: '調酒師',
    salary: 60,
    rank: '正八品官員',
    roleName: '小吉調酒師',
    reportChannelName: '調酒師',
    description: '權管賭場吧檯飲品製作。被指派飲品後需親自送出製作過程。',
  },
  {
    name: '服務生',
    salary: 0,
    rank: '賭場服務人員',
    roleName: '小吉服務生',
    reportChannelName: '服務生',
    description: '負責賭場餐廳與吧檯送餐送酒。無底薪，收入來自使用者小費，最低小費 50 籌碼。',
  },
  {
    name: '制服服務生',
    salary: 0,
    rank: '賭場制服服務人員',
    roleName: '小吉制服服務生',
    reportChannelName: '服務生',
    description: '負責賭場餐廳與吧檯送餐送酒。無底薪，收入來自使用者小費，最低小費 100 籌碼。',
  },
]);

const JOB_STATUS = Object.freeze({
  ACTIVE: 'active',
  PAID: 'paid',
  CANCELED: 'canceled',
  FAILED: 'failed',
});

const TASK_STATUS = Object.freeze({
  PENDING: 'pending',
  APPROVED: 'approved',
  REJECTED: 'rejected',
  DELETED: 'deleted',
  PAID: 'paid',
  COMPLETED: 'completed',
  SYSTEM_COMPLETED: 'system_completed',
  EXPIRED: 'expired',
  CANCELED: 'cancelled',
  NO_WORK_AVAILABLE: 'no_work_available',
});

// Venue reassignments and cancellations used to store cancelled tasks as 'canceled'. New writes
// use TASK_STATUS.CANCELED; reads treat the old spelling as the same status. No stored row is
// rewritten.
const LEGACY_TASK_CANCELED_SPELLING = 'canceled';

function normalizeTaskStatus(status) {
  return status === LEGACY_TASK_CANCELED_SPELLING ? TASK_STATUS.CANCELED : status;
}

const PenaltyStatus = Object.freeze({
  ACTIVE: 'active',
  CANCELED: 'canceled',
  APPEALED: 'appealed',
});

const AppealStatus = Object.freeze({
  PENDING: 'pending',
  APPROVED: 'approved',
  REJECTED: 'rejected',
});

const PAYROLL_STATUS = Object.freeze({
  PENDING: 'pending',
  PAID: 'paid',
  CANCELED: 'cancelled',
  FAILED: 'failed',
});

const MIN_WORK_DAYS = 1;

const MAX_WORK_DAYS = 30;

const PAY_TIME_LABEL = '22:00 (台灣時間)';

const WORK_REMINDER_HOURS = 10;

const WORK_REMINDER_BATCH_LIMIT = 25;

// A blocked or deferred candidate must not consume one of the 25 send slots. Scan a
// bounded superset so a busy recipient cannot starve unrelated reminders forever.
const WORK_REMINDER_SCAN_LIMIT = WORK_REMINDER_BATCH_LIMIT * 4;

const WORK_AUTO_COMPLETE_HOURS = 24;

const APPEAL_WINDOW_DAYS = 14;

const MAX_DESCRIPTION_LENGTH = 1000;

const MAX_EXTERNAL_SERVER_COUNT = 30;

const BASIC_SALARY_RATIO = 0.75;

const VENUE_JOB_NAMES = Object.freeze(['廚師', '調酒師', '服務生', '制服服務生']);

const WAITER_JOB_NAMES = Object.freeze(['服務生', '制服服務生']);

const VALID_PAYROLL_TASK_STATUSES = Object.freeze([
  TASK_STATUS.PENDING,
  TASK_STATUS.APPROVED,
  TASK_STATUS.COMPLETED,
  TASK_STATUS.NO_WORK_AVAILABLE,
]);

// Statuses of a submission its worker may still edit or delete, and an administrator may still
// review (paid and deleted ones are refused earlier).  An edit always sends the submission back to review, also after approval or rejection.
// Cancelled, expired and system-closed tasks are records of how a task ended, not submissions.
const EDITABLE_SUBMISSION_STATUSES = new Set([
  TASK_STATUS.PENDING,
  TASK_STATUS.APPROVED,
  TASK_STATUS.REJECTED,
  TASK_STATUS.COMPLETED,
  TASK_STATUS.NO_WORK_AVAILABLE,
]);

// Tasks the casino venue makes for its waiters, chefs and bartenders (casino_venue_service,
// casino_venue_meal, casino_venue_drink), recognized by this prefix as in jobCycle and the reminder
// source.  The venue flows open and close them and the waiter payroll checks them against their
// orders, so editing, deleting or reviewing one by hand could stop a settlement or break the tip
// flow.
function refuseVenueTaskChange(row, message = '場館任務由系統管理，不能修改或刪除。') {
  if (String(row.task_type || '').startsWith('casino_venue_')) {
    throw new CoinServiceError('VENUE_TASK_SYSTEM_MANAGED', message);
  }
}

function nowIso() {
  return new Date().toISOString();
}

function addHoursIso(dateInput, hours) {
  const date = new Date(dateInput);
  date.setTime(date.getTime() + hours * 60 * 60 * 1000);
  return date.toISOString();
}

function addDaysIso(dateInput, days) {
  const date = new Date(dateInput);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString();
}

function getTaiwanDateParts(date = new Date()) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const parts = formatter.formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));

  return {
    year: Number(values.year),
    month: Number(values.month),
    day: Number(values.day),
  };
}

function getTaiwanDateLabel(date = new Date()) {
  const parts = getTaiwanDateParts(date);
  return `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
}

function calculatePayTime(startDate, days) {
  const parts = getTaiwanDateParts(new Date(startDate));
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days, 14, 0, 0)).toISOString();
}

function getJobType(jobName) {
  return JOB_TYPES.find((job) => job.name === jobName) || null;
}

function isVenueJobName(jobName) {
  return VENUE_JOB_NAMES.includes(jobName);
}

function isWaiterJobName(jobName) {
  return WAITER_JOB_NAMES.includes(jobName);
}

function normalizeWorkDays(days) {
  const workDays = Math.floor(Number(days));
  if (!Number.isSafeInteger(workDays) || workDays < MIN_WORK_DAYS || workDays > MAX_WORK_DAYS) {
    throw new CoinServiceError('INVALID_DAYS', `工作天數必須介於 ${MIN_WORK_DAYS} 到 ${MAX_WORK_DAYS} 天之間。`);
  }
  return workDays;
}

function insertJobWithCycle(api, { guildId, userId, jobType, workDays, startAt, payAt }) {
  const totalSalary = jobType.salary * workDays;

  api.run(
    `INSERT INTO coin_jobs (
      guild_id, user_id, job_name, job_role_id, daily_salary, work_days, total_salary,
      status, is_paid, start_at, pay_at, last_contribution_at, today_task_count,
      today_completed_task_count, no_work_available_today, payroll_status, created_at, updated_at
    ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, 0, ?, ?, NULL, 0, 0, 0, ?, ?, ?)`,
    [
      guildId,
      userId,
      jobType.name,
      jobType.salary,
      workDays,
      totalSalary,
      JOB_STATUS.ACTIVE,
      startAt,
      payAt,
      PAYROLL_STATUS.PENDING,
      startAt,
      startAt,
    ]
  );

  const id = Number(api.get('SELECT last_insert_rowid() AS id').id);
  return mapJob(api.get('SELECT * FROM coin_jobs WHERE id = ?', [id]));
}

function mapJob(row) {
  return {
    id: Number(row.id),
    scope: 'legacy',
    guildId: row.guild_id,
    sourceGuildId: row.guild_id,
    triggerGuildId: row.guild_id,
    roleSyncEligible: row.status === JOB_STATUS.ACTIVE,
    userId: row.user_id,
    jobName: row.job_name,
    jobRoleId: row.job_role_id || null,
    dailySalary: Number(row.daily_salary),
    workDays: Number(row.work_days),
    totalSalary: Number(row.total_salary),
    status: row.status,
    isPaid: Boolean(row.is_paid),
    startAt: row.start_at,
    payAt: row.pay_at,
    actualPaidAt: row.actual_paid_at || null,
    lastContributionAt: row.last_contribution_at || null,
    lastReminderAt: row.last_reminder_at || null,
    todayTaskCount: Number(row.today_task_count || 0),
    todayCompletedTaskCount: Number(row.today_completed_task_count || 0),
    noWorkAvailableToday: Boolean(row.no_work_available_today),
    payrollStatus: row.payroll_status || PAYROLL_STATUS.PENDING,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapPrimaryWorkView(row, cycle = null, triggerGuildId = null) {
  if (!row) return null;
  if (row.state === 'active' && (!cycle || cycle.status !== 'active' ||
      cycle.cycle_id !== row.next_cycle_id || cycle.user_id !== row.user_id)) {
    throw new CoinServiceError('PRIMARY_CYCLE_CONFLICT', '全域主職與有效週期不一致，暫停查詢。');
  }
  return {
    id: 'primary:' + row.next_cycle_id,
    scope: 'primary',
    globalCycleId: row.next_cycle_id,
    guildId: row.source_guild_id,
    sourceGuildId: row.source_guild_id,
    triggerGuildId,
    roleSyncEligible: false,
    userId: row.user_id,
    jobName: row.job_name,
    workDays: Number(row.work_days),
    status: row.state,
    startAt: row.effective_from || null,
    payAt: cycle?.ends_at || null,
    requestedAt: row.requested_at,
    notBeforeAt: row.not_before_at,
    effectiveUntil: row.effective_until || null,
    legacyJobId: row.legacy_job_id == null ? null : Number(row.legacy_job_id),
    settledAmount: cycle?.paid_amount == null ? null : Number(cycle.paid_amount),
    settledAt: cycle?.settled_at || null,
    createdAt: row.requested_at,
    updatedAt: row.updated_at,
  };
}

function getActivePrimaryCycleForRoleWithApi(api, {
  userId, cycleId, jobName, sourceGuildId, timestamp = new Date().toISOString(),
}) {
  const now = Date.parse(timestamp);
  if (!Number.isFinite(now)) return null;
  const primary = api.get('SELECT * FROM coin_primary_jobs_global WHERE user_id = ?', [userId]);
  if (!primary || primary.state !== 'active' || primary.next_cycle_id !== cycleId ||
      primary.job_name !== jobName || primary.source_guild_id !== sourceGuildId) return null;
  const cycle = api.get('SELECT * FROM coin_primary_job_cycles WHERE cycle_id = ? AND user_id = ?',
    [cycleId, userId]);
  const startsAt = Date.parse(cycle?.starts_at);
  const endsAt = Date.parse(cycle?.ends_at);
  if (!cycle || cycle.status !== 'active' || cycle.user_id !== userId ||
      cycle.job_name !== jobName || cycle.source_guild_id !== sourceGuildId ||
      !Number.isFinite(startsAt) || !Number.isFinite(endsAt) ||
      startsAt > now || endsAt <= now) return null;
  return cycle;
}

function sortWorkStatusRows(rows, limit) {
  const priority = { active: 0, pending_legacy: 1, paid: 2, closed: 2, failed: 3 };
  return rows.sort((a, b) =>
    (priority[a.status] ?? 4) - (priority[b.status] ?? 4) ||
    String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')) ||
    String(b.id).localeCompare(String(a.id))
  ).slice(0, normalizeLimit(limit));
}

function mapTask(row) {
  const attachmentUrls = parseJsonArray(row.attachment_urls);
  const externalServerIds = parseJsonArray(row.external_server_ids);

  return {
    id: Number(row.id),
    guildId: row.guild_id,
    userId: row.user_id,
    jobId: row.job_id === null || row.job_id === undefined ? null : Number(row.job_id),
    globalCycleId: row.global_cycle_id || null,
    jobName: row.job_name,
    taskType: row.task_type,
    status: normalizeTaskStatus(row.status),
    description: row.description || '',
    attachmentUrls,
    expectedChannelId: row.expected_channel_id || null,
    expectedChannelName: row.expected_channel_name || null,
    messageId: row.message_id || null,
    externalServerCount: Number(row.external_server_count || externalServerIds.length || 0),
    externalServerIds,
    reviewedBy: row.reviewed_by || null,
    reviewReason: row.review_reason || null,
    isPaid: Boolean(row.is_paid),
    paidAt: row.paid_at || null,
    paidAmount: Number(row.paid_amount || 0),
    createdAt: row.created_at,
    dueAt: row.due_at,
    completedAt: row.completed_at || null,
    updatedAt: row.updated_at || row.created_at,
    deletedAt: row.deleted_at || null,
    reminderCount: Number(row.reminder_count || 0),
    lastReminderAt: row.last_reminder_at || null,
  };
}

function mapPayroll(row) {
  return {
    id: Number(row.id),
    guildId: row.guild_id,
    userId: row.user_id,
    jobId: Number(row.job_id),
    jobName: row.job_name,
    baseSalary: Number(row.base_salary),
    totalTasks: Number(row.total_tasks),
    completedTasks: Number(row.completed_tasks),
    payRatio: Number(row.pay_ratio),
    paidAmount: Number(row.paid_amount),
    reason: row.reason,
    createdAt: row.created_at,
  };
}

function mapPenalty(row) {
  return {
    id: Number(row.id),
    guildId: row.guild_id,
    userId: row.user_id,
    jobId: Number(row.job_id),
    jobName: row.job_name,
    taskId: row.task_id === null || row.task_id === undefined ? null : Number(row.task_id),
    sourceType: row.source_type,
    sourceId: row.source_id === null || row.source_id === undefined ? null : Number(row.source_id),
    sourceChannelId: row.source_channel_id || null,
    penaltyDate: row.penalty_date,
    dailySalary: Number(row.daily_salary || 0),
    penaltyAmount: Number(row.penalty_amount || 0),
    status: row.status,
    reason: row.reason || '',
    announcedAt: row.announced_at || null,
    announcementChannelId: row.announcement_channel_id || null,
    announcementMessageId: row.announcement_message_id || null,
    appealDeadlineAt: row.appeal_deadline_at,
    appliedAt: row.applied_at || null,
    refundedAt: row.refunded_at || null,
    resolvedBy: row.resolved_by || null,
    resolvedAt: row.resolved_at || null,
    resolutionReason: row.resolution_reason || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapAppeal(row) {
  return {
    id: Number(row.id),
    guildId: row.guild_id,
    userId: row.user_id,
    penaltyId: Number(row.penalty_id),
    reason: row.reason || '',
    status: row.status,
    reviewedBy: row.reviewed_by || null,
    reviewedAt: row.reviewed_at || null,
    reviewReason: row.review_reason || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeLimit(limit, fallback = 10, max = 25) {
  const value = Number(limit || fallback);

  if (!Number.isSafeInteger(value) || value <= 0) {
    return fallback;
  }

  return Math.min(value, max);
}

function normalizeDescription(value, fallback = '未提供內容') {
  return String(value || '').trim().slice(0, MAX_DESCRIPTION_LENGTH) || fallback;
}

function normalizeTaskType(value) {
  return String(value || 'work_report').trim().slice(0, 80) || 'work_report';
}

function parseJsonArray(value) {
  if (!value) {
    return [];
  }

  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter(Boolean).map(String) : [];
  } catch {
    return [];
  }
}

function stringifyArray(values) {
  const normalized = Array.isArray(values) ? values.filter(Boolean).map(String) : [];
  return normalized.length ? JSON.stringify(normalized) : null;
}

function normalizeExternalServerIds(value) {
  if (Array.isArray(value)) {
    return [...new Set(value.map((item) => String(item).trim()).filter(Boolean))].slice(0, MAX_EXTERNAL_SERVER_COUNT);
  }

  return [
    ...new Set(
      String(value || '')
        .split(/[\n,，、\s]+/)
        .map((item) => item.trim())
        .filter(Boolean)
    ),
  ].slice(0, MAX_EXTERNAL_SERVER_COUNT);
}

function normalizeExternalServerCount(value) {
  const count = Math.floor(Number(value || 0));

  if (!Number.isSafeInteger(count) || count < 0 || count > MAX_EXTERNAL_SERVER_COUNT) {
    throw new CoinServiceError(
      'INVALID_EXTERNAL_SERVER_COUNT',
      `外部伺服器數量必須介於 0 到 ${MAX_EXTERNAL_SERVER_COUNT} 之間。`
    );
  }

  return count;
}

function getExpectedChannelName(jobName) {
  return getJobType(jobName)?.reportChannelName || null;
}

function normalizeChannelName(value) {
  return String(value || '').trim().replace(/^#/, '').toLowerCase();
}

function assertCorrectReportChannel(jobName, channelName) {
  const expectedChannelName = getExpectedChannelName(jobName);

  if (!expectedChannelName || !channelName) {
    return;
  }

  if (normalizeChannelName(channelName) !== normalizeChannelName(expectedChannelName)) {
    throw new CoinServiceError(
      'WRONG_WORK_CHANNEL',
      `這份工作應該提交到 \`#${expectedChannelName}\`，請移至正確頻道後重新提交。`,
      { expectedChannelName }
    );
  }
}

function isLockedSubmission(row) {
  return Boolean(row?.is_paid) || row?.status === TASK_STATUS.PAID;
}

function insertWorkAuditLog(api, { guildId, operatorId, targetUserId, action, reason, details, createdAt }) {
  insertAdminLog(api, {
    guildId,
    operatorId: operatorId || 'unknown',
    targetUserId,
    action,
    reason: reason || action,
    details,
    createdAt: createdAt || nowIso(),
  });
}

module.exports = {
  JOB_TYPES,
  JOB_STATUS,
  TASK_STATUS,
  LEGACY_TASK_CANCELED_SPELLING,
  normalizeTaskStatus,
  PenaltyStatus,
  AppealStatus,
  PAYROLL_STATUS,
  MIN_WORK_DAYS,
  MAX_WORK_DAYS,
  PAY_TIME_LABEL,
  WORK_REMINDER_HOURS,
  WORK_REMINDER_BATCH_LIMIT,
  WORK_REMINDER_SCAN_LIMIT,
  WORK_AUTO_COMPLETE_HOURS,
  APPEAL_WINDOW_DAYS,
  BASIC_SALARY_RATIO,
  VENUE_JOB_NAMES,
  WAITER_JOB_NAMES,
  VALID_PAYROLL_TASK_STATUSES,
  EDITABLE_SUBMISSION_STATUSES,
  refuseVenueTaskChange,
  nowIso,
  addHoursIso,
  addDaysIso,
  getTaiwanDateLabel,
  calculatePayTime,
  getJobType,
  isVenueJobName,
  isWaiterJobName,
  normalizeWorkDays,
  mapJob,
  mapPrimaryWorkView,
  getActivePrimaryCycleForRoleWithApi,
  sortWorkStatusRows,
  mapTask,
  mapPayroll,
  mapPenalty,
  mapAppeal,
  normalizeLimit,
  normalizeDescription,
  stringifyArray,
  normalizeExternalServerIds,
  normalizeExternalServerCount,
  isLockedSubmission,
  insertWorkAuditLog,
};
