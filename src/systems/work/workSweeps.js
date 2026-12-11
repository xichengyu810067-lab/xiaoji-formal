// The work system's scheduled sweeps, split out of workService.js in 1.3.7:
// - processExpiredWorkTasks: closes tasks left open past WORK_AUTO_COMPLETE_HOURS, with their
//   penalties, then the global cycle's expired tasks and the penalty announcements.
// - processDueJobs: pays out per-guild jobs whose pay time has come, then settles the global work
//   cycles that are due (clearing their job roles after the commit) and activates queued primary jobs.
// The code is unchanged; workService.js still exports these functions.

const { withCoinDatabase, withCoinTransaction } = require('../economy/storage/coinDatabase');
const { CoinServiceError } = require('../economy/coinService');
const {
  grantRewardOnceV2,
  getRewardReceiptV2,
  grantRewardOnceV2WithApi,
  makeRewardKey,
} = require('../rewards/rewardLedger');
const { getWorkRewardCoordinator } = require('./workRewardPort');
const { getWorkRoleCoordinator } = require('./workRolePort');
const {
  activatePrimaryJobWithApi,
  hasOpenLegacyVenueWithApi,
  legacySettlementPeriodKey,
  verifySavedSnapshot,
} = require('./jobCycle');
const { calculateGlobalPayrollWithApi, hasOpenPrimaryWaiterOrderWithApi } = require('./payroll');
const {
  findPendingPrimaryMakerItemWithApi,
  findVenueSweepOrderForTaskWithApi,
  markLegacyMakerBonusPaidWithApi,
  markPrimaryMakerBonusPaidWithApi,
  listVenueSweepWaiterTaskKeysWithApi,
} = require('../casino/venueOrders');
const logger = require('../../utils/logger');
const {
  JOB_TYPES,
  JOB_STATUS,
  TASK_STATUS,
  PenaltyStatus,
  PAYROLL_STATUS,
  WORK_AUTO_COMPLETE_HOURS,
  APPEAL_WINDOW_DAYS,
  nowIso,
  addDaysIso,
  getTaiwanDateLabel,
  calculatePayTime,
  mapJob,
  insertWorkAuditLog,
} = require('./workModel');
const { createWorkPenaltyWithApi, calculatePayrollForJob } = require('./legacyPayroll');
const { processWorkPenaltyAnnouncements } = require('./workPenaltyAnnouncements');

async function processExpiredWorkTasks(client = null, { guildId = null, date = new Date() } = {}) {
  const cutoff = new Date(date.getTime() - WORK_AUTO_COMPLETE_HOURS * 60 * 60 * 1000).toISOString();
  const params = [TASK_STATUS.PENDING, JOB_STATUS.ACTIVE, cutoff, 'casino_venue_%'];
  let guildFilter = '';

  if (guildId) {
    guildFilter = 'AND t.guild_id = ?';
    params.push(guildId);
  }

  const rows = await withCoinDatabase((api) =>
    api.all(
      `SELECT t.*, j.daily_salary AS job_daily_salary
       FROM coin_work_tasks t
       JOIN coin_jobs j ON j.id = t.job_id
       WHERE t.status = ?
         AND t.completed_at IS NULL
         AND j.status = ?
         AND t.created_at <= ?
         AND t.task_type NOT LIKE ?
         ${guildFilter}
       ORDER BY t.created_at ASC, t.id ASC
       LIMIT 50`,
      params
    )
  );

  let completedBySystem = 0;
  let penaltiesCreated = 0;

  for (const row of rows) {
    const result = await withCoinTransaction((api) => {
      const current = api.get(
        `SELECT t.*, j.daily_salary AS job_daily_salary
         FROM coin_work_tasks t
         JOIN coin_jobs j ON j.id = t.job_id
         WHERE t.guild_id = ? AND t.id = ? AND t.status = ? AND t.completed_at IS NULL`,
        [row.guild_id, row.id, TASK_STATUS.PENDING]
      );

      if (!current) {
        return { completed: false, penalty: null };
      }

      // The sweep's own time, like the primary branch below (nowIso() takes no argument).
      const timestamp = date.toISOString();
      api.run(
        `UPDATE coin_work_tasks
         SET status = ?, completed_at = ?, review_reason = ?, updated_at = ?
         WHERE guild_id = ? AND id = ?`,
        [TASK_STATUS.SYSTEM_COMPLETED, timestamp, '逾期 24 小時未完成，由小吉系統接手完成。', timestamp, current.guild_id, current.id]
      );
      const penalty = createWorkPenaltyWithApi(api, {
        guildId: current.guild_id,
        userId: current.user_id,
        jobId: Number(current.job_id),
        jobName: current.job_name,
        taskId: Number(current.id),
        sourceType: 'work_task',
        sourceId: Number(current.id),
        sourceChannelId: current.expected_channel_id || null,
        penaltyDate: getTaiwanDateLabel(new Date(current.created_at)),
        amount: Number(current.job_daily_salary || 0),
        reason: `工作任務 #${current.id} 逾期 24 小時未完成，由小吉接手，扣除當日薪水。`,
        createdAt: timestamp,
      });

      insertWorkAuditLog(api, {
        guildId: current.guild_id,
        operatorId: 'system',
        targetUserId: current.user_id,
        action: 'work:system-completed',
        reason: '工作任務逾期由小吉系統接手完成',
        details: { taskId: Number(current.id), jobId: Number(current.job_id), penaltyId: penalty?.id || null },
        createdAt: timestamp,
      });

      return { completed: true, penalty };
    });

    if (result.completed) {
      completedBySystem++;
    }
    if (result.penalty) {
      penaltiesCreated++;
    }
  }

  const primary = await processExpiredPrimaryTasks({ guildId, date });
  const announcements = client ? await processWorkPenaltyAnnouncements(client, { guildId }) : { checked: 0, announced: 0 };
  return { checked: rows.length, completedBySystem, penaltiesCreated, primary, announcements };
}

// The venue sweep (processExpiredVenueOrderItems) closes the waiter task of every order that
// matches its order condition, refunding the tip and naming the cause (late waiter or late maker)
// in the same step; leaving exactly those tasks to it keeps that review reason the same whichever
// sweep runs first.  This sweep closes every other waiter task, so none is left to neither sweep.
// Both checks below use the venue sweep's own condition (src/systems/casino/venueOrders.js).
const VENUE_SERVICE_TASK_TYPE = 'casino_venue_service';

// Leaves the venue sweep's waiter tasks out in SQL, before the limit, so they can never take the
// places of other tasks.  The parameter is a JSON array of [guild_id, message_id] pairs.
const NOT_A_VENUE_SWEEP_WAITER_TASK =
  `AND NOT (t.task_type = '${VENUE_SERVICE_TASK_TYPE}' AND EXISTS (SELECT 1 FROM json_each(?) k ` +
  "WHERE json_extract(k.value, '$[0]') = t.guild_id AND json_extract(k.value, '$[1]') = t.message_id)) ";

function venueSweepWaiterTaskKeys(api) {
  return JSON.stringify(listVenueSweepWaiterTaskKeysWithApi(api).map((key) => [key.guild_id, key.message_id]));
}

// The same check for one task, inside the transaction that would close it.
function isVenueSweepWaiterTask(api, task) {
  return task.task_type === VENUE_SERVICE_TASK_TYPE && task.message_id != null &&
    Boolean(findVenueSweepOrderForTaskWithApi(api, { guildId: task.guild_id, messageId: task.message_id }));
}

async function processExpiredPrimaryTasks({ guildId = null, date = new Date() } = {}) {
  const cutoff = new Date(date.getTime() - WORK_AUTO_COMPLETE_HOURS * 3_600_000).toISOString();
  const guildFilter = guildId ? 'AND t.guild_id = ? ' : '';
  const rows = await withCoinDatabase((api) => api.all(
    "SELECT t.id FROM coin_work_tasks t JOIN coin_primary_job_cycles c ON c.cycle_id = t.global_cycle_id WHERE t.status = 'pending' AND t.completed_at IS NULL AND t.created_at <= ? AND c.status = 'active' " +
      NOT_A_VENUE_SWEEP_WAITER_TASK + guildFilter + 'ORDER BY t.created_at,t.id LIMIT 50',
    [cutoff, venueSweepWaiterTaskKeys(api), ...(guildId ? [guildId] : [])]
  ));
  let completed = 0;
  let penalties = 0;
  for (const row of rows) {
    try {
      const result = await withCoinTransaction((api) => {
        const task = api.get(
          "SELECT t.*, c.salary_snapshot_json, c.status AS cycle_status FROM coin_work_tasks t JOIN coin_primary_job_cycles c ON c.cycle_id = t.global_cycle_id WHERE t.id = ? AND t.status = 'pending' AND t.completed_at IS NULL",
          [row.id]
        );
        if (!task || task.cycle_status !== 'active' || isVenueSweepWaiterTask(api, task)) return null;
        const timestamp = date.toISOString();
        api.run(
          "UPDATE coin_work_tasks SET status = 'system_completed', completed_at = ?, review_reason = ?, updated_at = ? WHERE id = ? AND status = 'pending' AND completed_at IS NULL",
          [timestamp, '逾期 24 小時未完成，由系統接手。', timestamp, task.id]
        );
        if (Number(api.get('SELECT changes() AS count').count) !== 1) return null;
        const salary = JSON.parse(task.salary_snapshot_json);
        const amount = Number(salary.dailySalary);
        if (!Number.isSafeInteger(amount) || amount < 0) {
          throw new CoinServiceError('GLOBAL_SALARY_RULE_UNKNOWN', '新主職日薪無法核對，暫停逾期處理。');
        }
        if (amount > 0 && !api.get(
          'SELECT 1 AS found FROM coin_primary_cycle_penalties WHERE cycle_id = ? AND task_id = ? LIMIT 1',
          [task.global_cycle_id, task.id]
        )) {
          api.run(
            "INSERT INTO coin_primary_cycle_penalties (cycle_id,user_id,task_id,amount,status,reason,appeal_deadline,created_at,updated_at) VALUES (?,?,?,?,'active',?,?,?,?)",
            [
              task.global_cycle_id, task.user_id, task.id, amount,
              '工作任務逾期 24 小時未完成，由系統接手。',
              addDaysIso(timestamp, APPEAL_WINDOW_DAYS), timestamp, timestamp,
            ]
          );
        }
        return { penalized: amount > 0 };
      });
      if (result) {
        completed++;
        if (result.penalized) penalties++;
      }
    } catch (error) {
      logger.error('全域主職逾期任務處理失敗：task=' + row.id, error);
    }
  }
  return { checked: rows.length, completed, penalties };
}

async function runPrimaryRoleCleanupAfterCommit(client, { cycleId, userId, sourceGuildId },
  { runHook = null } = {}) {
  if (!client) return { skipped: true };
  const invoke = runHook || ((name, payload) => getWorkRoleCoordinator().runHook(client, name, payload));
  const results = await invoke('workRole.clearPrimaryJobRoleForMember', {
    client, cycleId, userId, sourceGuildId,
  });
  const result = results.find((item) => item.result !== undefined)?.result;
  return result || { skipped: true };
}

async function processDuePrimaryCycles(client = null) {
  const timestamp = nowIso();
  const dueCycles = await withCoinDatabase((api) => api.all(
    "SELECT cycle_id FROM coin_primary_job_cycles WHERE status = 'active' AND ends_at <= ? ORDER BY ends_at ASC LIMIT 50",
    [timestamp]
  ));
  let settled = 0;
  let failed = 0;
  let roleCleanupFailed = 0;
  for (const due of dueCycles) {
    try {
      const result = await withCoinTransaction((api) => {
        const cycle = api.get(
          "SELECT * FROM coin_primary_job_cycles WHERE cycle_id = ? AND status = 'active'",
          [due.cycle_id]
        );
        if (!cycle) return null;
        const primary = api.get('SELECT * FROM coin_primary_jobs_global WHERE user_id = ?', [cycle.user_id]);
        if (!primary || primary.state !== 'active' || primary.next_cycle_id !== cycle.cycle_id) {
          throw new CoinServiceError('PRIMARY_CYCLE_CONFLICT', '主職與週期不一致，暫停結算。');
        }
        if (api.get('SELECT 1 AS found FROM coin_primary_cycle_payroll WHERE cycle_id = ?', [cycle.cycle_id])) {
          throw new CoinServiceError('PRIMARY_PAYROLL_CONFLICT', '本期已有結算收據但仍為進行中，請人工對帳。');
        }
        if (api.get(
          "SELECT 1 AS found FROM coin_work_tasks WHERE global_cycle_id = ? AND status = 'pending' AND completed_at IS NULL LIMIT 1",
          [cycle.cycle_id]
        )) return null;
        if (hasOpenPrimaryWaiterOrderWithApi(api, cycle)) return null;
        if (['廚師', '調酒師'].includes(cycle.job_name) && findPendingPrimaryMakerItemWithApi(api, cycle.cycle_id)) return null;
        const calculated = calculateGlobalPayrollWithApi(api, cycle);
        if (typeof makeRewardKey !== 'function' || typeof grantRewardOnceV2 !== 'function' ||
            typeof getRewardReceiptV2 !== 'function' || typeof grantRewardOnceV2WithApi !== 'function') {
          throw new CoinServiceError('WORK_REWARD_API_REQUIRED', '全域結算介面尚未就緒，暫停發薪。');
        }
        const canonicalSourceId = 'primary:' + cycle.cycle_id;
        const rewardKey = makeRewardKey({
          kind: 'work-settlement', canonicalSourceId, rewardKind: 'salary', userId: cycle.user_id,
        });
        let transactionId = null;
        if (calculated.paidAmount > 0) {
          const grant = getWorkRewardCoordinator().grantInTransaction(api, {
            kind: 'work-settlement', canonicalSourceId, rewardKind: 'salary',
            userId: cycle.user_id, sourceGuildId: cycle.source_guild_id,
            amount: calculated.paidAmount, operationId: 'work-settlement:primary:' + cycle.cycle_id,
          });
          if (grant.alreadyGranted || grant.receipt.rewardKey !== rewardKey ||
              grant.receipt.amount !== calculated.paidAmount) {
            throw new CoinServiceError('PRIMARY_REWARD_CONFLICT', '主職發幣收據與結算金額不符，請人工對帳。');
          }
          transactionId = grant.receipt.transactionId;
        }
        api.run(
          'INSERT INTO coin_primary_cycle_payroll (cycle_id,user_id,source_guild_id,gross_amount,paid_amount,pay_ratio,settlement_reason,reward_key,transaction_id,settled_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
          [
            cycle.cycle_id, cycle.user_id, cycle.source_guild_id,
            calculated.grossAmount, calculated.paidAmount, calculated.payRatio,
            calculated.reason, rewardKey, transactionId, timestamp,
          ]
        );
        for (const taskId of calculated.taskIds) {
          api.run(
            "UPDATE coin_work_tasks SET status = 'paid', is_paid = 1, paid_at = ?, paid_amount = 0, updated_at = ? WHERE id = ? AND global_cycle_id = ?",
            [timestamp, timestamp, taskId, cycle.cycle_id]
          );
        }
        for (const itemId of calculated.venueItemIds) {
          markPrimaryMakerBonusPaidWithApi(api, { itemId, cycleId: cycle.cycle_id, timestamp });
        }
        for (const penaltyId of calculated.penaltyIds) {
          api.run(
            "UPDATE coin_primary_cycle_penalties SET applied_at = ?, updated_at = ? WHERE id = ? AND cycle_id = ? AND status = 'active'",
            [timestamp, timestamp, penaltyId, cycle.cycle_id]
          );
        }
        api.run(
          "UPDATE coin_primary_job_cycles SET status = 'settled', reward_key = ?, updated_at = ? WHERE cycle_id = ? AND status = 'active'",
          [rewardKey, timestamp, cycle.cycle_id]
        );
        if (Number(api.get('SELECT changes() AS count').count) !== 1) {
          throw new CoinServiceError('PRIMARY_CYCLE_CONFLICT', '主職週期狀態已變更，暫停結算。');
        }
        api.run(
          "UPDATE coin_primary_jobs_global SET state = 'closed', effective_until = ?, updated_at = ? WHERE user_id = ? AND state = 'active' AND next_cycle_id = ?",
          [timestamp, timestamp, cycle.user_id, cycle.cycle_id]
        );
        if (Number(api.get('SELECT changes() AS count').count) !== 1) {
          throw new CoinServiceError('PRIMARY_JOB_CONFLICT', '主職狀態已變更，暫停結算。');
        }
        return { calculated, cycleId: cycle.cycle_id,
          userId: cycle.user_id, sourceGuildId: cycle.source_guild_id };
      });
      if (result) {
        settled++;
        try {
          const cleanup = await runPrimaryRoleCleanupAfterCommit(client, result);
          if (cleanup.ok === false) {
            roleCleanupFailed++;
            logger.warn('全域主職已結算，但角色清理仍需核對：cycle=' + result.cycleId,
              cleanup.warnings);
          }
        } catch (error) {
          roleCleanupFailed++;
          logger.warn('全域主職已結算，但角色清理失敗：cycle=' + result.cycleId, error);
        }
      }
    } catch (error) {
      logger.error('全域主職結算失敗，保留原週期：cycle=' + due.cycle_id, error);
      failed++;
    }
  }
  return { checked: dueCycles.length, settled, failed, roleCleanupFailed };
}

async function processPrimaryJobActivations() {
  const timestamp = nowIso();
  const users = await withCoinDatabase((api) => api.all(
    "SELECT user_id FROM coin_primary_jobs_global WHERE state = 'pending_legacy' AND not_before_at <= ? ORDER BY not_before_at ASC LIMIT 50",
    [timestamp]
  ));
  let activated = 0;
  for (const row of users) {
    try {
      const result = await withCoinTransaction((api) => activatePrimaryJobWithApi(api, {
        userId: row.user_id, jobTypes: JOB_TYPES, calculatePayTime, timestamp,
      }));
      if (result) activated++;
    } catch (error) {
      logger.error('啟動全域主職失敗，保留待審：user=' + row.user_id, error);
    }
  }
  return { checked: users.length, activated };
}

async function processDueJobs(client = null) {
  const now = nowIso();
  const dueJobs = await withCoinDatabase((api) =>
    api.all('SELECT * FROM coin_jobs WHERE status = ? AND is_paid = 0 AND pay_at <= ?', [
      JOB_STATUS.ACTIVE,
      now,
    ])
  );

  if (dueJobs.length === 0) {
    const primaryExpired = await processExpiredPrimaryTasks();
    const primaryCycles = await processDuePrimaryCycles(client);
    const activations = await processPrimaryJobActivations();
    return { processed: 0, success: 0, fail: 0, primaryExpired, primaryCycles, activations };
  }

  logger.info(`正在處理 ${dueJobs.length} 筆到期工作發薪...`);
  let successCount = 0;
  let failCount = 0;

  for (const jobRow of dueJobs) {
    const job = mapJob(jobRow);

    try {
      const payroll = await withCoinTransaction((api) => {
        const currentJob = api.get(
          'SELECT * FROM coin_jobs WHERE id = ? AND status = ? AND is_paid = 0',
          [job.id, JOB_STATUS.ACTIVE]
        );
        if (!currentJob) {
          return null;
        }
        if (hasOpenLegacyVenueWithApi(api, job.id)) {
          throw new CoinServiceError('WORK_VENUE_PENDING', '舊場館訂單或小費尚未結清，暫緩原職發薪。');
        }

        const timestamp = nowIso();
        api.run(
          `UPDATE coin_work_tasks
           SET status = ?
           WHERE guild_id = ? AND job_id = ? AND status = ? AND completed_at IS NULL`,
          [TASK_STATUS.EXPIRED, job.guildId, job.id, TASK_STATUS.PENDING]
        );

        const snapshot = api.get('SELECT * FROM coin_work_legacy_snapshots WHERE job_id = ?', [job.id]);
        if (!snapshot) throw new CoinServiceError('WORK_SNAPSHOT_REQUIRED', '舊工作尚未建立固定快照，暫停發薪。');
        verifySavedSnapshot(api, snapshot);
        if (api.get('SELECT 1 AS found FROM coin_payroll_history WHERE job_id = ? LIMIT 1', [job.id])) {
          throw new CoinServiceError('WORK_PRIOR_PAYROLL_CONFLICT', '舊工作已有發薪紀錄但仍待結算，請人工對帳。');
        }
        const periodKey = legacySettlementPeriodKey(snapshot);
        if (api.get(
          'SELECT 1 AS found FROM coin_work_legacy_settlements WHERE job_id = ? AND period_key = ? AND user_id = ?',
          [job.id, periodKey, job.userId]
        )) {
          throw new CoinServiceError('WORK_SETTLEMENT_CONFLICT', '舊工作已有結算收據但工作仍未關閉，請人工對帳。');
        }
        const calculated = calculatePayrollForJob(api, currentJob, snapshot);
        if (typeof makeRewardKey !== 'function' || typeof grantRewardOnceV2 !== 'function' ||
            typeof getRewardReceiptV2 !== 'function' || typeof grantRewardOnceV2WithApi !== 'function') {
          throw new CoinServiceError('WORK_REWARD_API_REQUIRED', '全域結算介面尚未就緒，暫停發薪。');
        }
        const canonicalSourceId = 'legacy:' + job.id + ':' + periodKey;
        const rewardKey = makeRewardKey({
          kind: 'work-settlement', canonicalSourceId, rewardKind: 'salary', userId: job.userId,
        });
        let transactionId = null;
        if (calculated.paidAmount > 0) {
          const grant = getWorkRewardCoordinator().grantInTransaction(api, {
            kind: 'work-settlement', canonicalSourceId, rewardKind: 'salary',
            userId: job.userId, sourceGuildId: job.guildId, amount: calculated.paidAmount,
            operationId: 'work-settlement:' + job.id + ':' + periodKey + ':' + job.userId,
          });
          if (grant.alreadyGranted || grant.receipt.rewardKey !== rewardKey ||
              grant.receipt.amount !== calculated.paidAmount) {
            throw new CoinServiceError('WORK_REWARD_CONFLICT', '工作發幣收據與固定結算內容不符，請人工對帳。');
          }
          transactionId = grant.receipt.transactionId;
        }
        api.run(
          'INSERT INTO coin_work_legacy_settlements (job_id,period_key,user_id,source_guild_id,reward_key,amount,status,transaction_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
          [job.id, periodKey, job.userId, job.guildId, rewardKey,
            calculated.paidAmount, 'granted', transactionId, timestamp, timestamp]
        );
        api.run(
          `INSERT INTO coin_payroll_history
            (guild_id, user_id, job_id, job_name, base_salary, total_tasks, completed_tasks, pay_ratio, paid_amount, reason, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            job.guildId,
            job.userId,
            job.id,
            job.jobName,
            calculated.baseSalary,
            calculated.totalTasks,
            calculated.completedTasks,
            calculated.payRatio,
            calculated.paidAmount,
            calculated.reason,
            timestamp,
          ]
        );

        for (const taskId of calculated.payableTaskIds) {
          api.run(
            `UPDATE coin_work_tasks
             SET status = ?, is_paid = 1, paid_at = ?, paid_amount = ?, updated_at = ?
             WHERE guild_id = ? AND id = ?`,
            [TASK_STATUS.PAID, timestamp, calculated.paidAmount, timestamp, job.guildId, taskId]
          );
        }

        for (const orderItemId of calculated.venueBonusItemIds) {
          markLegacyMakerBonusPaidWithApi(api, { guildId: job.guildId, itemId: orderItemId, timestamp });
        }

        for (const penaltyId of calculated.penaltyIds || []) {
          api.run(
            `UPDATE coin_work_penalties
             SET applied_at = ?, updated_at = ?
             WHERE guild_id = ? AND id = ? AND status = ?`,
            [timestamp, timestamp, job.guildId, penaltyId, PenaltyStatus.ACTIVE]
          );
        }

        insertWorkAuditLog(api, {
          guildId: job.guildId,
          operatorId: 'system',
          targetUserId: job.userId,
          action: calculated.paidAmount > 0 ? 'work:payroll-paid' : 'work:payroll-skipped',
          reason: calculated.reason,
          details: {
            jobId: job.id,
            jobName: job.jobName,
            paidAmount: calculated.paidAmount,
            payableTaskIds: calculated.payableTaskIds,
            externalServerCount: calculated.externalServerCount,
            venueBonusAmount: calculated.venueBonusAmount,
            venueBonusItemIds: calculated.venueBonusItemIds,
            penaltyAmount: calculated.penaltyAmount,
            penaltyIds: calculated.penaltyIds,
          },
          createdAt: timestamp,
        });

        api.run(
          'UPDATE coin_jobs SET status = ?, is_paid = ?, actual_paid_at = ?, payroll_status = ?, updated_at = ? WHERE id = ?',
          [
            JOB_STATUS.PAID,
            1,
            timestamp,
            PAYROLL_STATUS.PAID,
            timestamp,
            job.id,
          ]
        );

        return calculated;
      });

      if (client && payroll) {
        const guild = await client.guilds.fetch(job.guildId).catch(() => null);
        const member = guild ? await guild.members.fetch(job.userId).catch(() => null) : null;
        if (member) {
          await getWorkRoleCoordinator().runHook(client, 'workRole.removeJobRoleForMember', {
            member,
            jobName: job.jobName,
          }).catch((error) => {
            logger.warn(`發薪後移除工作身分組失敗：job=${job.id}`, error);
          });
        }
      }

      successCount++;
    } catch (error) {
      logger.error(`發放工作薪資失敗 (JobID: ${job.id})`, error);
      failCount++;


    }
  }

  logger.info(`發薪完成：成功 ${successCount} 筆，失敗 ${failCount} 筆。`);
  const primaryExpired = await processExpiredPrimaryTasks();
  const primaryCycles = await processDuePrimaryCycles(client);
  const activations = await processPrimaryJobActivations();
  return { processed: dueJobs.length, success: successCount, fail: failCount, primaryExpired, primaryCycles, activations };
}

module.exports = {
  processExpiredWorkTasks,
  processExpiredPrimaryTasks,
  runPrimaryRoleCleanupAfterCommit,
  processDuePrimaryCycles,
  processPrimaryJobActivations,
  processDueJobs,
};
