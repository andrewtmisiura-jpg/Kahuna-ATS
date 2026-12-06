import { eq, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db, sql } from "@/db";
import { application, cronHeartbeat, message } from "@/db/schema";
import { seedPhase1 } from "@/db/seed";
import { uuidv7 } from "@/lib/uuid";
import { BACKUP_HEARTBEAT_NAME, writeHeartbeat } from "@/server/services/health";
import { runDueJobs } from "@/server/services/jobs/run";
import { buildDigest, DIGEST_DEDUPE_PREFIX, digestWindow, renderDigest, sendDailyDigest, type DigestCounts } from "@/server/services/messaging/digest";
import { countUnhandledInbound } from "@/server/services/messaging/inbox";
import { createSinkProviders } from "@/server/services/messaging/providers";
import { ScorerError } from "@/server/services/scoring/errors";
import { fakeScorer } from "@/server/services/scoring/fake";
import { applicationsWaitingForScore } from "@/server/services/scoring/jobs";
import type { Scorer } from "@/server/services/scoring/types";
import { withRollback } from "./helpers/db";
import { createApplication, createPerson, loadAdminId, loadSnow, nextMobile, TEST_ADMIN_EMAIL, type SnowFixture } from "./helpers/fixtures";
import { createScoringRole, submitScoringApplication } from "./helpers/scoring";

// A window in the past (Feb 2026, standard time) so rows other test files write
// "now" never land in it: the 24 hours ending 7:00am CST on Feb 10, 2026.
const NOW = new Date("2026-02-10T13:30:00Z");
const IN_WINDOW = new Date("2026-02-09T20:00:00Z");
const BEFORE_WINDOW = new Date("2026-02-09T12:00:00Z");

let snow: SnowFixture;

beforeAll(async () => {
  await seedPhase1(db, { adminEmail: TEST_ADMIN_EMAIL });
  snow = await loadSnow(db);
});

afterAll(async () => {
  await sql.end();
});

async function appStarted(at: Date, submittedAt: Date | null = null) {
  const personId = await createPerson(db, { mobileE164: nextMobile() });
  const { applicationId } = await createApplication(db, snow, personId);
  await db.update(application).set({ startedAt: at, lastActivityAt: at, submittedAt }).where(eq(application.id, applicationId));
  return { personId, applicationId };
}

async function outbound(values: Partial<typeof message.$inferInsert> & { channel: "sms" | "email"; status: typeof message.$inferInsert.status }) {
  await db.insert(message).values({
    id: uuidv7(),
    direction: "outbound",
    toAddress: values.channel === "sms" ? nextMobile() : `digest-${uuidv7()}@example.test`,
    fromAddress: "+17632922259",
    body: "digest fixture",
    provider: "sink",
    triggeredByType: "system",
    createdAt: IN_WINDOW,
    updatedAt: IN_WINDOW,
    ...values,
  });
}

describe("daily digest", () => {
  it("computes the window as the 24 hours ending 7am Central", () => {
    const w = digestWindow(NOW);
    expect(w.date).toBe("2026-02-10");
    expect(w.from.toISOString()).toBe("2026-02-09T13:00:00.000Z");
    expect(w.to.toISOString()).toBe("2026-02-10T13:00:00.000Z");
  });

  it("counts starts, submits, texts by outcome, bounced emails, alerts and the backup age", async () => {
    const before = await buildDigest(db, NOW);

    await appStarted(IN_WINDOW);
    await appStarted(IN_WINDOW, new Date(IN_WINDOW.getTime() + 60_000));
    await appStarted(BEFORE_WINDOW);
    await outbound({ channel: "sms", status: "sent", sentAt: IN_WINDOW });
    await outbound({ channel: "sms", status: "delivered", sentAt: IN_WINDOW, deliveredAt: IN_WINDOW });
    await outbound({ channel: "sms", status: "undelivered", sentAt: IN_WINDOW, failedAt: IN_WINDOW });
    await outbound({ channel: "sms", status: "failed", failedAt: IN_WINDOW });
    await outbound({ channel: "sms", status: "sent", sentAt: BEFORE_WINDOW });
    await outbound({ channel: "email", status: "undelivered", sentAt: IN_WINDOW, failedAt: IN_WINDOW, errorCode: "bounce:Permanent:General" });
    await outbound({ channel: "email", status: "sent", sentAt: IN_WINDOW, dedupeKey: "alert:test_kind:2026-02-09T20", toAddress: "alerts@example.test" });
    await writeHeartbeat(db, BACKUP_HEARTBEAT_NAME, new Date(NOW.getTime() - 10 * 3_600_000));

    const d = await buildDigest(db, NOW);
    expect(d.started - before.started).toBe(2);
    expect(d.submitted - before.submitted).toBe(1);
    expect(d.textsSent - before.textsSent).toBe(3);
    expect(d.textsDelivered - before.textsDelivered).toBe(1);
    expect(d.textsUndelivered - before.textsUndelivered).toBe(1);
    expect(d.textsFailed - before.textsFailed).toBe(1);
    expect(d.emailsBounced - before.emailsBounced).toBe(1);
    expect(d.alerts.count - before.alerts.count).toBe(1);
    expect(d.alerts.kinds).toContain("test_kind");
    expect(d.unhandledTexts).toBe(await countUnhandledInbound(db));
    expect(d.backupAgeHours).toBe(10);

    const { subject, body } = renderDigest(d);
    expect(subject).toBe("Daily digest 2026-02-10");
    expect(body).toContain(`Texts sent: ${d.textsSent}`);
    expect(body).toContain("Last backup: 10 hours ago");
    expect(body).toContain("test_kind");
  });

  it("warns when a fifth or more of 10+ texts went undelivered", () => {
    const base = { date: "2026-02-10", from: NOW, to: NOW, started: 0, submitted: 0, textsDelivered: 0, textsFailed: 0, emailsBounced: 0, unhandledTexts: 0, alerts: { count: 0, kinds: [] }, scoringPausedSince: null, scoresWaiting: 0, lastBackupAt: null, backupAgeHours: null };
    expect(renderDigest({ ...base, textsSent: 10, textsUndelivered: 2 }).body).toContain("carriers are filtering");
    expect(renderDigest({ ...base, textsSent: 9, textsUndelivered: 9 }).body).not.toContain("carriers are filtering");
    expect(renderDigest({ ...base, textsSent: 0, textsUndelivered: 0 }).body).toContain("Last backup: never");
  });

  it("says AI scoring is paused only while an outage holds up an application", () => {
    const base: DigestCounts = { date: "2026-02-10", from: NOW, to: NOW, started: 0, submitted: 0, textsSent: 0, textsDelivered: 0, textsUndelivered: 0, textsFailed: 0, emailsBounced: 0, unhandledTexts: 0, alerts: { count: 0, kinds: [] }, scoringPausedSince: null, scoresWaiting: 0, lastBackupAt: null, backupAgeHours: null };
    // 11:30pm Central on Feb 8 is already Feb 9 in UTC; the digest names the Central date.
    const since = new Date("2026-02-09T05:30:00Z");
    expect(renderDigest({ ...base, scoringPausedSince: since, scoresWaiting: 1 }).body).toContain(
      "AI scoring: paused since 2026-02-08, 1 application waiting for a score. The scoring call cannot go through; check ANTHROPIC_API_KEY and the Anthropic account.",
    );
    expect(renderDigest({ ...base, scoringPausedSince: since, scoresWaiting: 3 }).body).toContain("3 applications waiting for a score");
    expect(renderDigest({ ...base, scoringPausedSince: since, scoresWaiting: 0 }).body).not.toContain("AI scoring");
    expect(renderDigest(base).body).not.toContain("AI scoring");
  });

  it("reads the scoring outage from the job runner's alert until a scoring call goes through", async () => {
    const adminId = await loadAdminId(db);
    await withRollback(db, async (tx) => {
      const role = await createScoringRole(tx, { adminId });
      const answers = { commitment: "Called ahead.", mistake: "Told them." };
      const waitingBefore = await applicationsWaitingForScore(tx);
      await submitScoringApplication(tx, role, answers);
      await submitScoringApplication(tx, role, answers);
      const refused: Scorer = {
        score: async () => {
          throw new ScorerError("unavailable", "Anthropic refused the scoring call (401 authentication_error)");
        },
      };
      const now = new Date();
      await runDueJobs(tx, { now, providers: createSinkProviders(), timeBudgetMs: 60_000, scorer: refused });

      const paused = await buildDigest(tx, now);
      expect(paused.scoringPausedSince!.getTime()).toBeGreaterThanOrEqual(now.getTime());
      expect(paused.scoresWaiting - waitingBefore).toBe(2);
      expect(renderDigest(paused).body).toContain(`${paused.scoresWaiting} applications waiting for a score`);

      // The key is fixed: the next pass after the refused job's hour scores both, which ends the outage.
      const fixed = new Date(now.getTime() + 61 * 60_000);
      const run = await runDueJobs(tx, { now: fixed, providers: createSinkProviders(), timeBudgetMs: 60_000, scorer: fakeScorer });
      expect(run.succeeded).toBeGreaterThanOrEqual(2);
      const working = await buildDigest(tx, fixed);
      expect(working).toMatchObject({ scoringPausedSince: null, scoresWaiting: 0 });
      expect(renderDigest(working).body).not.toContain("AI scoring");
    });
  });

  it("sends once per day, at or after 7am Central, to ALERT_EMAIL, and alerts on a stale backup", async () => {
    await db.delete(message).where(like(message.dedupeKey, `${DIGEST_DEDUPE_PREFIX}2026-02-10%`));
    await db.delete(message).where(like(message.dedupeKey, "alert:backup_stale:%"));
    await db.update(cronHeartbeat).set({ beatAt: new Date(NOW.getTime() - 40 * 3_600_000) }).where(eq(cronHeartbeat.name, BACKUP_HEARTBEAT_NAME));
    const sink = createSinkProviders();

    const early = await sendDailyDigest(db, { now: new Date("2026-02-10T12:59:00Z"), providers: sink });
    expect(early).toMatchObject({ sent: false, reason: "before_7am" });
    expect(sink.sent).toHaveLength(0);

    const first = await sendDailyDigest(db, { now: NOW, providers: sink });
    expect(first.sent).toBe(true);
    const digestEmails = sink.sent.filter((s) => s.channel === "email" && s.message.subject.includes("Daily digest"));
    expect(digestEmails).toHaveLength(1);
    expect(digestEmails[0]!.message.to).toBe("alerts@example.test");
    expect(digestEmails[0]!.message.body).toContain("Applications started:");
    const stale = sink.sent.filter((s) => s.channel === "email" && s.message.subject.includes("Backup is older than 36 hours"));
    expect(stale).toHaveLength(1);

    const second = await sendDailyDigest(db, { now: new Date(NOW.getTime() + 5 * 60_000), providers: sink });
    expect(second).toMatchObject({ sent: false, reason: "already_sent", messageId: first.messageId });
    expect(sink.sent.filter((s) => s.channel === "email" && s.message.subject.includes("Daily digest"))).toHaveLength(1);
  });
});
