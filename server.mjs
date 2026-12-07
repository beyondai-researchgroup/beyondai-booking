// API for the Booking app: the participant-facing page where a participant picks a free time slot of a protocol step of type
// SLOT_BOOKING (admin-dashboard-andrejkatin). Three ways in, all without a login:
//   * /api/link/:token    a PERSONAL link (ProtocolStepLink), mailed by the protocol engine: the participant is known.
//   * /api/shared/:token  ONE shared link for everybody (BookingStepLink): the participant types an e-mail address; the participant
//                         with that address is used, or created (through the engine's enroll endpoint) when there is none.
//   * /api/manage/:token  the "manage my booking" link of the confirmation e-mail (BookingReservation.CancelToken): cancel / change.
// A booking is ONE atomic SQL statement, so capacity can never be exceeded however many people click at once (see book()).
// After a booking the protocol engine is told (the step is then complete and the next one goes out) and a confirmation e-mail is sent.
//
// Run with `node --env-file=.env.local server.mjs` (local dev Postgres, DB_MODE=local) or `--env-file=.env` (Neon).

import crypto from 'node:crypto';
import express from 'express';
import cors from 'cors';
import { neon } from '@neondatabase/serverless';
import { createLocalSql } from './server/local-db.mjs';
import { buildBookingConfirmationEmail } from './server/email/bookingConfirmationEmail.mjs';
import { resolveBranding } from './server/email/branding.mjs';

const PORT = process.env.PORT || 4319;
const appUrl = () => (process.env.BOOKING_APP_URL || 'http://localhost:4309').replace(/\/$/, '');

let dbClient;
function getDb() {
  if (!dbClient) {
    if (process.env.DB_MODE === 'local') {
      const url = process.env.LOCAL_DATABASE_URL;
      if (!url) throw new Error('LOCAL_DATABASE_URL environment variable is not set (DB_MODE=local)');
      dbClient = createLocalSql(url);
      console.log('[db] developer mode: local Postgres');
    } else {
      const url = process.env.DATABASE_URL;
      if (!url) throw new Error('DATABASE_URL environment variable is not set');
      dbClient = neon(url);
    }
  }
  return dbClient;
}

const isNonEmptyString = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const isId = (v) => Number.isInteger(v) && v > 0;
const langOf = (v) => (v === 'en' ? 'en' : v === 'sr' ? 'sr' : null);

const app = express();
app.disable('x-powered-by');
// Free places are live data: a browser must never show a stale page.
app.use('/api', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
app.use(cors());
app.use(express.json({ limit: '100kb' }));

// ── A small in-memory limiter. Per server instance, so it slows scripted abuse of the open shared link; it is not a guarantee. ───────
const hits = new Map();
function tooMany(key, max, windowMs) {
  const now = Date.now();
  const list = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
  list.push(now);
  hits.set(key, list);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => now - t < windowMs)) hits.delete(k);
  return list.length > max;
}
const clientIp = (req) => String(req.headers['x-forwarded-for'] ?? req.socket?.remoteAddress ?? '').split(',')[0].trim();

// ── Context: who is booking which step of which research ─────────────────────────────────────────────────────────────────────────────
const statusForError = (e) => (e === 'EXPIRED' ? 410 : e === 'NOT_ACTIVE' ? 403 : 404);
const brandOf = (row) => row.ShowBeyondAiBranding !== false;

function researchDefaultLang(row) {
  if (row.ConsentLanguageSr && !row.ConsentLanguageEn) return 'sr';
  if (row.ConsentLanguageEn && !row.ConsentLanguageSr) return 'en';
  return 'sr';
}

async function loadParticipant(sql, guid) {
  const rows = await sql`SELECT "Guid","ParticipantId","Email","Language","GroupId","ResearchTaskId","SelfEnrolledAt" FROM "Participant" WHERE "Guid" = ${guid} LIMIT 1`;
  return rows[0] ?? null;
}

function ctxFromRow(mode, row, participant) {
  const cfg = row.Config ?? {};
  return {
    mode,
    participant,
    research: {
      id: row.ResearchId,
      name: row.StudyDisplayName ?? row.Name,
      showBranding: brandOf(row),
      branding: resolveBranding({ showBranding: row.ShowBeyondAiBranding, emailSenderName: row.EmailSenderName, studyDisplayName: row.StudyDisplayName, name: row.Name }),
      relayKey: row.MailRelayKey ?? null,
      defaultLang: researchDefaultLang(row),
    },
    step: {
      id: row.StepId,
      allowCancel: cfg.allowCancel !== false,
      cancelDeadlineHours: Number.isInteger(cfg.cancelDeadlineHours) ? cfg.cancelDeadlineHours : 24,
      // Minimum time between the end of the participant's booking in the previous booking step and the start of this one (null = no rule).
      minGapMinutes: Number.isInteger(cfg.minGapMinutes) && cfg.minGapMinutes >= 0 ? cfg.minGapMinutes : null,
      // Optional thank-you written by the researcher (shown after the booking and in the confirmation e-mail).
      thanksSr: typeof cfg.thanksSr === 'string' && cfg.thanksSr.trim() ? cfg.thanksSr.trim() : null,
      thanksEn: typeof cfg.thanksEn === 'string' && cfg.thanksEn.trim() ? cfg.thanksEn.trim() : null,
    },
  };
}

/** Checks shared by every way in: the research must be a PROTOCOL research and its participant portal open. */
function checkResearch(row) {
  if (row.FlowMode !== 'PROTOCOL') return { error: 'NOT_FOUND' };
  if (row.ConsentPortalActive === false) return { error: 'NOT_ACTIVE', showBranding: brandOf(row) };
  return null;
}

async function resolvePersonal(sql, token) {
  const rows = await sql`
    SELECT l."ParticipantGuid", l."StepId", l."ExpiresAt", s."Config", p."ResearchId",
           r."FlowMode", r."ConsentPortalActive", r."ShowBeyondAiBranding", r."StudyDisplayName", r."Name", r."EmailSenderName", r."MailRelayKey",
           r."ConsentLanguageSr", r."ConsentLanguageEn"
    FROM "ProtocolStepLink" l
    JOIN "Participant" p ON p."Guid" = l."ParticipantGuid"
    JOIN "ResearchProtocolStep" s ON s."Id" = l."StepId" AND s."StepType" = 'SLOT_BOOKING'
    JOIN "Research" r ON r."Id" = p."ResearchId"
    WHERE l."Token" = ${token} LIMIT 1
  `;
  const row = rows[0];
  if (!row) return { error: 'NOT_FOUND' };
  const bad = checkResearch(row);
  if (bad) return bad;
  if (new Date(row.ExpiresAt) < new Date()) return { error: 'EXPIRED', showBranding: brandOf(row) };
  return { ctx: ctxFromRow('PERSONAL', row, await loadParticipant(sql, row.ParticipantGuid)) };
}

async function resolveManage(sql, token) {
  const rows = await sql`
    SELECT b."ParticipantGuid", b."StepId", s."Config", p."ResearchId",
           r."FlowMode", r."ConsentPortalActive", r."ShowBeyondAiBranding", r."StudyDisplayName", r."Name", r."EmailSenderName", r."MailRelayKey",
           r."ConsentLanguageSr", r."ConsentLanguageEn"
    FROM "BookingReservation" b
    JOIN "Participant" p ON p."Guid" = b."ParticipantGuid"
    JOIN "ResearchProtocolStep" s ON s."Id" = b."StepId"
    JOIN "Research" r ON r."Id" = p."ResearchId"
    WHERE b."CancelToken" = ${token} LIMIT 1
  `;
  const row = rows[0];
  if (!row) return { error: 'NOT_FOUND' };
  const bad = checkResearch(row);
  if (bad) return bad;
  return { ctx: ctxFromRow('MANAGE', row, await loadParticipant(sql, row.ParticipantGuid)) };
}

/** The shared link only identifies the step (and research); the participant is found / created from the typed e-mail later. */
async function resolveShared(sql, token) {
  const rows = await sql`
    SELECT l."StepId", s."Config", s."ResearchId",
           r."FlowMode", r."ConsentPortalActive", r."ShowBeyondAiBranding", r."StudyDisplayName", r."Name", r."EmailSenderName", r."MailRelayKey",
           r."ConsentLanguageSr", r."ConsentLanguageEn"
    FROM "BookingStepLink" l
    JOIN "ResearchProtocolStep" s ON s."Id" = l."StepId" AND s."StepType" = 'SLOT_BOOKING'
    JOIN "Research" r ON r."Id" = s."ResearchId"
    WHERE l."SharedToken" = ${token} LIMIT 1
  `;
  const row = rows[0];
  if (!row) return { error: 'NOT_FOUND' };
  const bad = checkResearch(row);
  if (bad) return bad;
  return { ctx: ctxFromRow('SHARED', row, null) };
}

/** Asks the platform's protocol engine for the participant of this research with this e-mail (created when there is none). */
async function enroll(researchId, email, lang) {
  const url = process.env.PROTOCOL_ENGINE_URL;
  const secret = process.env.PROTOCOL_ENGINE_SECRET;
  if (!url || !secret) throw Object.assign(new Error('engine not configured'), { code: 'ENROLL_UNAVAILABLE' });
  const r = await fetch(`${url.replace(/\/$/, '')}/api/protocol-engine/enroll`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Engine-Secret': secret },
    body: JSON.stringify({ researchId, email, lang }),
    signal: AbortSignal.timeout(20_000),
  });
  if (r.status === 409) throw Object.assign(new Error('ambiguous email'), { code: 'EMAIL_AMBIGUOUS' });
  if (!r.ok) throw Object.assign(new Error(`enroll returned ${r.status}`), { code: 'ENROLL_FAILED' });
  return r.json();
}

/** Tells the engine something happened (best-effort, awaited: a serverless function may be frozen after responding). */
async function notifyEngine(participantGuid, { start = false } = {}) {
  const url = process.env.PROTOCOL_ENGINE_URL;
  const secret = process.env.PROTOCOL_ENGINE_SECRET;
  if (!url || !secret) return;
  try {
    const r = await fetch(`${url.replace(/\/$/, '')}/api/protocol-engine/advance`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Engine-Secret': secret },
      body: JSON.stringify({ participantGuid, start }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!r.ok) console.error('[engine] advance returned', r.status);
  } catch (err) {
    console.error('[engine] notify failed:', err?.message ?? err);
  }
}

// ── What a participant sees ──────────────────────────────────────────────────────────────────────────────────────────────────────────
const slotShape = (r) => ({ id: r.Id, date: r.Date, time: r.Time, durationMinutes: r.DurationMinutes, kind: r.Kind, location: r.Location ?? null });

/**
 * The window a booking of this step has to fall in, because of the participant's bookings in the OTHER booking steps of the research
 * (two-session studies): it may not start before `earliest` (their earlier booking ends + this step's gap) and may not end after `latestEnd`
 * (their later booking starts - that step's gap). null on a side = no limit there.
 */
async function bookingBounds(sql, ctx) {
  const guid = ctx.participant?.Guid;
  if (!guid) return { earliest: null, latestEnd: null };
  const rows = await sql`
    SELECT
      (SELECT ((s."SlotDate" + s."StartTime") AT TIME ZONE 'Europe/Belgrade') + s."DurationMinutes" * INTERVAL '1 minute' + ${ctx.step.minGapMinutes ?? 0} * INTERVAL '1 minute'
       FROM "BookingReservation" r JOIN "BookingSlot" s ON s."Id" = r."SlotId"
       JOIN "ResearchProtocolStep" ps ON ps."Id" = r."StepId" JOIN "ResearchProtocolStep" cur ON cur."Id" = ${ctx.step.id}
       WHERE ${ctx.step.minGapMinutes !== null} AND r."ParticipantGuid" = ${guid} AND r."CancelledAt" IS NULL
         AND ps."ResearchId" = cur."ResearchId" AND ps."StepType" = 'SLOT_BOOKING' AND ps."SortOrder" < cur."SortOrder"
       ORDER BY ps."SortOrder" DESC LIMIT 1) AS "Earliest",
      (SELECT ((s."SlotDate" + s."StartTime") AT TIME ZONE 'Europe/Belgrade') - COALESCE((ps."Config"->>'minGapMinutes')::int, 0) * INTERVAL '1 minute'
       FROM "BookingReservation" r JOIN "BookingSlot" s ON s."Id" = r."SlotId"
       JOIN "ResearchProtocolStep" ps ON ps."Id" = r."StepId" JOIN "ResearchProtocolStep" cur ON cur."Id" = ${ctx.step.id}
       WHERE r."ParticipantGuid" = ${guid} AND r."CancelledAt" IS NULL AND (ps."Config"->>'minGapMinutes') IS NOT NULL
         AND ps."ResearchId" = cur."ResearchId" AND ps."StepType" = 'SLOT_BOOKING' AND ps."SortOrder" > cur."SortOrder"
       ORDER BY ps."SortOrder" ASC LIMIT 1) AS "LatestEnd"
  `;
  return { earliest: rows[0]?.Earliest ?? null, latestEnd: rows[0]?.LatestEnd ?? null };
}

/** Free and full slots the participant may see: open, in the future, and fitting their group / task filters. */
async function visibleSlots(sql, ctx) {
  const p = ctx.participant;
  const bounds = await bookingBounds(sql, ctx);
  const rows = await sql`
    SELECT "Id", TO_CHAR("SlotDate", 'YYYY-MM-DD') AS "Date", TO_CHAR("StartTime", 'HH24:MI') AS "Time", "DurationMinutes", "Capacity", "BookedCount", "Kind", "Location"
    FROM "BookingSlot"
    WHERE "StepId" = ${ctx.step.id} AND "Active" = TRUE
      AND (("SlotDate" + "StartTime") AT TIME ZONE 'Europe/Belgrade') > NOW()
      AND ("GroupId" IS NULL OR "GroupId" = ${p.GroupId})
      AND ("ResearchTaskId" IS NULL OR "ResearchTaskId" = ${p.ResearchTaskId})
      AND (${bounds.earliest}::timestamptz IS NULL OR (("SlotDate" + "StartTime") AT TIME ZONE 'Europe/Belgrade') >= ${bounds.earliest}::timestamptz)
      AND (${bounds.latestEnd}::timestamptz IS NULL OR (("SlotDate" + "StartTime") AT TIME ZONE 'Europe/Belgrade') + "DurationMinutes" * INTERVAL '1 minute' <= ${bounds.latestEnd}::timestamptz)
    ORDER BY "SlotDate", "StartTime", "Id"
  `;
  return rows.map((r) => ({ ...slotShape(r), capacity: r.Capacity, free: Math.max(0, r.Capacity - r.BookedCount) }));
}

/** The participant's active reservation of this step, with the cancel / change rule applied. */
async function activeReservation(sql, ctx) {
  const rows = await sql`
    SELECT b."Id", b."SlotId", b."CancelToken", TO_CHAR(s."SlotDate", 'YYYY-MM-DD') AS "Date", TO_CHAR(s."StartTime", 'HH24:MI') AS "Time",
           s."DurationMinutes", s."Kind", s."MeetingUrl", s."Location", (s."SlotDate" + s."StartTime") AT TIME ZONE 'Europe/Belgrade' AS "StartsAt"
    FROM "BookingReservation" b JOIN "BookingSlot" s ON s."Id" = b."SlotId"
    WHERE b."StepId" = ${ctx.step.id} AND b."ParticipantGuid" = ${ctx.participant.Guid} AND b."CancelledAt" IS NULL LIMIT 1
  `;
  const r = rows[0];
  if (!r) return null;
  const startsAt = new Date(r.StartsAt);
  const until = new Date(startsAt.getTime() - ctx.step.cancelDeadlineHours * 3600 * 1000);
  const canChange = ctx.step.allowCancel && until.getTime() > Date.now();
  return {
    id: r.Id, slotId: r.SlotId, cancelToken: r.CancelToken, startsAt,
    canCancel: canChange, cancelUntil: ctx.step.allowCancel ? until : null,
    slot: { ...slotShape(r), meetingUrl: r.MeetingUrl ?? null },
  };
}

function participantLang(ctx, requested) {
  return langOf(ctx.participant?.Language) ?? langOf(requested) ?? ctx.research.defaultLang;
}

async function buildState(sql, ctx, requestedLang) {
  const reservation = await activeReservation(sql, ctx);
  // The list of free slots is only needed to book, or to change an existing booking while that is still allowed.
  const slots = !reservation || reservation.canCancel ? await visibleSlots(sql, ctx) : [];
  return {
    mode: ctx.mode,
    lang: participantLang(ctx, requestedLang),
    studyName: ctx.research.name,
    showBranding: ctx.research.showBranding,
    config: { allowCancel: ctx.step.allowCancel, cancelDeadlineHours: ctx.step.cancelDeadlineHours },
    thanks: (participantLang(ctx, requestedLang) === 'en' ? ctx.step.thanksEn : ctx.step.thanksSr) ?? null,
    // The booking has to start after this moment (two-session studies: after the earlier booking plus the gap). Shown as a hint.
    earliestStart: (await bookingBounds(sql, ctx)).earliest,
    reservation: reservation && {
      slot: reservation.slot, canCancel: reservation.canCancel, cancelUntil: reservation.cancelUntil, manageToken: reservation.cancelToken,
    },
    slots,
  };
}

// ── The booking statements. Each is ONE SQL statement, so it is atomic: nothing is half done, however many requests run at once. ────
/** Why a booking did not go through (looked up only after the atomic statement refused). */
async function refusalReason(sql, ctx, slotId) {
  const p = ctx.participant;
  const rows = await sql`
    SELECT "Active", "BookedCount", "Capacity", ("GroupId" IS NULL OR "GroupId" = ${p.GroupId}) AS "GroupOk", ("ResearchTaskId" IS NULL OR "ResearchTaskId" = ${p.ResearchTaskId}) AS "TaskOk",
           (("SlotDate" + "StartTime") AT TIME ZONE 'Europe/Belgrade') > NOW() AS "Future"
    FROM "BookingSlot" WHERE "Id" = ${slotId} AND "StepId" = ${ctx.step.id}
  `;
  const s = rows[0];
  if (!s || !s.Active || !s.Future || !s.GroupOk || !s.TaskOk) return 'SLOT_UNAVAILABLE';
  return s.BookedCount >= s.Capacity ? 'SLOT_FULL' : 'SLOT_UNAVAILABLE';
}

async function book(sql, ctx, slotId) {
  const p = ctx.participant;
  const bounds = await bookingBounds(sql, ctx);
  const cancelToken = crypto.randomBytes(24).toString('base64url');
  try {
    // The UPDATE re-checks its WHERE after waiting for the slot's row lock, so two simultaneous bookings of the last place cannot
    // both pass; a participant who already holds a place violates the unique index, which undoes the whole statement (the counter too).
    const rows = await sql`
      WITH upd AS (
        UPDATE "BookingSlot" SET "BookedCount" = "BookedCount" + 1
        WHERE "Id" = ${slotId} AND "StepId" = ${ctx.step.id} AND "Active" = TRUE AND "BookedCount" < "Capacity"
          AND (("SlotDate" + "StartTime") AT TIME ZONE 'Europe/Belgrade') > NOW()
          AND ("GroupId" IS NULL OR "GroupId" = ${p.GroupId}) AND ("ResearchTaskId" IS NULL OR "ResearchTaskId" = ${p.ResearchTaskId})
          AND (${bounds.earliest}::timestamptz IS NULL OR (("SlotDate" + "StartTime") AT TIME ZONE 'Europe/Belgrade') >= ${bounds.earliest}::timestamptz)
          AND (${bounds.latestEnd}::timestamptz IS NULL OR (("SlotDate" + "StartTime") AT TIME ZONE 'Europe/Belgrade') + "DurationMinutes" * INTERVAL '1 minute' <= ${bounds.latestEnd}::timestamptz)
        RETURNING "Id", "StepId"
      )
      INSERT INTO "BookingReservation" ("SlotId","StepId","ParticipantGuid","CancelToken")
      SELECT "Id", "StepId", ${p.Guid}, ${cancelToken} FROM upd
      RETURNING "Id"
    `;
    if (rows.length) return { ok: true };
    return { ok: false, error: await refusalReason(sql, ctx, slotId) };
  } catch (err) {
    if (err?.code === '23505') return { ok: false, error: 'ALREADY_BOOKED' };
    throw err;
  }
}

/** Moves the participant's active booking to another slot, in one statement: when the new slot is taken, the old booking is untouched. */
async function move(sql, ctx, slotId) {
  const p = ctx.participant;
  const bounds = await bookingBounds(sql, ctx);
  const rows = await sql`
    WITH ns AS (
      UPDATE "BookingSlot" SET "BookedCount" = "BookedCount" + 1
      WHERE "Id" = ${slotId} AND "StepId" = ${ctx.step.id} AND "Active" = TRUE AND "BookedCount" < "Capacity"
        AND (("SlotDate" + "StartTime") AT TIME ZONE 'Europe/Belgrade') > NOW()
        AND ("GroupId" IS NULL OR "GroupId" = ${p.GroupId}) AND ("ResearchTaskId" IS NULL OR "ResearchTaskId" = ${p.ResearchTaskId})
        AND (${bounds.earliest}::timestamptz IS NULL OR (("SlotDate" + "StartTime") AT TIME ZONE 'Europe/Belgrade') >= ${bounds.earliest}::timestamptz)
        AND (${bounds.latestEnd}::timestamptz IS NULL OR (("SlotDate" + "StartTime") AT TIME ZONE 'Europe/Belgrade') + "DurationMinutes" * INTERVAL '1 minute' <= ${bounds.latestEnd}::timestamptz)
        AND EXISTS (SELECT 1 FROM "BookingReservation" x WHERE x."StepId" = ${ctx.step.id} AND x."ParticipantGuid" = ${p.Guid} AND x."CancelledAt" IS NULL AND x."SlotId" <> ${slotId})
      RETURNING "Id"
    ), old AS (
      SELECT "Id", "SlotId" FROM "BookingReservation" WHERE "StepId" = ${ctx.step.id} AND "ParticipantGuid" = ${p.Guid} AND "CancelledAt" IS NULL
    ), mv AS (
      UPDATE "BookingReservation" r SET "SlotId" = ns."Id", "BookedAt" = NOW()
      FROM ns, old WHERE r."Id" = old."Id"
      RETURNING old."SlotId" AS "OldSlotId"
    ), dec AS (
      UPDATE "BookingSlot" SET "BookedCount" = "BookedCount" - 1 WHERE "Id" IN (SELECT "OldSlotId" FROM mv)
    )
    SELECT "OldSlotId" FROM mv
  `;
  if (rows.length) return { ok: true };
  return { ok: false, error: await refusalReason(sql, ctx, slotId) };
}

async function cancel(sql, ctx, by = 'PARTICIPANT') {
  const guid = ctx.participant.Guid;
  const rows = await sql`
    WITH c AS (
      UPDATE "BookingReservation" SET "CancelledAt" = NOW(), "CancelledBy" = ${by}
      WHERE "StepId" = ${ctx.step.id} AND "ParticipantGuid" = ${guid} AND "CancelledAt" IS NULL
      RETURNING "SlotId"
    ), d AS (
      UPDATE "BookingSlot" SET "BookedCount" = "BookedCount" - 1 WHERE "Id" IN (SELECT "SlotId" FROM c)
    )
    SELECT "SlotId" FROM c
  `;
  if (!rows.length) return { ok: false, error: 'NO_BOOKING' };
  // The booking step is open again for this participant, unless a later step has already started for them.
  await sql`
    UPDATE "ParticipantProtocolStep" pp SET "Status" = 'SENT', "CompletedAt" = NULL, "CompletedBy" = NULL
    WHERE pp."ParticipantGuid" = ${guid} AND pp."StepId" = ${ctx.step.id} AND pp."Status" = 'COMPLETED'
      AND NOT EXISTS (
        SELECT 1 FROM "ParticipantProtocolStep" later
        JOIN "ResearchProtocolStep" ls ON ls."Id" = later."StepId"
        JOIN "ResearchProtocolStep" cs ON cs."Id" = ${ctx.step.id}
        WHERE later."ParticipantGuid" = pp."ParticipantGuid" AND ls."ResearchId" = cs."ResearchId" AND ls."SortOrder" > cs."SortOrder" AND later."Status" <> 'PENDING'
      )
  `;
  return { ok: true };
}

// ── The confirmation e-mail ──────────────────────────────────────────────────────────────────────────────────────────────────────────
/** Asks the platform (admin API) to send what waits in EmailOutbox now. It holds the mail relays and counts every send against the daily limit. */
async function drainMail() {
  const url = process.env.PROTOCOL_ENGINE_URL;
  const secret = process.env.PROTOCOL_ENGINE_SECRET;
  if (!url || !secret) return;
  try {
    const r = await fetch(`${url.replace(/\/$/, '')}/api/protocol-engine/drain-mail`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Engine-Secret': secret },
      body: '{}',
      signal: AbortSignal.timeout(25_000),
    });
    if (!r.ok) console.error('[booking] drain-mail returned', r.status);
  } catch (err) {
    console.error('[booking] drain-mail failed:', err?.message ?? err);
  }
}

/**
 * Queues the confirmation in EmailOutbox and has it sent right away. This app never talks to a mail relay itself: a message that could
 * not be sent now (the relay's daily quota, a hiccup) simply stays queued and goes out with the next drain. Returns whether it was SENT.
 */
async function sendConfirmation(sql, ctx, reservation, { changed = false, lang } = {}) {
  const p = ctx.participant;
  if (!p?.Email || !reservation) return false;
  const l = langOf(p.Language) ?? lang ?? ctx.research.defaultLang;
  const { subject, html } = buildBookingConfirmationEmail(l, {
    changed,
    senderName: ctx.research.branding.senderName ?? ctx.research.name,
    hideContact: ctx.research.branding.hideContact,
    slot: reservation.slot,
    manageUrl: `${appUrl()}/m/${reservation.cancelToken}`,
    canManage: reservation.canCancel,
    manageUntil: reservation.cancelUntil,
    thanks: (l === 'en' ? ctx.step.thanksEn : ctx.step.thanksSr) ?? null,
  });
  const fromName = ctx.research.branding.senderName ?? ctx.research.name;
  try {
    const rows = await sql`
      INSERT INTO "EmailOutbox" ("ResearchId","ParticipantGuid","StepId","ToEmail","Subject","Html","FromName","RelayKey")
      VALUES (${ctx.research.id}, ${p.Guid}, ${ctx.step.id}, ${p.Email}, ${subject}, ${html}, ${fromName}, ${ctx.research.relayKey})
      RETURNING "Id"
    `;
    await drainMail();
    const status = await sql`SELECT "Status" FROM "EmailOutbox" WHERE "Id" = ${rows[0].Id}`;
    return status[0]?.Status === 'SENT';
  } catch (err) {
    console.error('[booking] could not queue the confirmation e-mail:', err?.message ?? err);
    return false;
  }
}

// ── Routes ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
const asyncRoute = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    console.error('[booking] error:', err);
    if (!res.headersSent) res.status(500).json({ error: 'SERVER_ERROR' });
  }
};

function tokenOr400(req, res) {
  const token = req.params.token;
  if (!isNonEmptyString(token, 64)) {
    res.status(400).json({ error: 'Invalid token' });
    return null;
  }
  return token;
}

const refusalStatus = (e) => (e === 'NO_BOOKING' || e === 'SLOT_UNAVAILABLE' ? 409 : e === 'SLOT_FULL' || e === 'ALREADY_BOOKED' ? 409 : 400);

/** Common actions on a context that already knows its participant (personal and manage links). */
async function runAction(sql, ctx, action, body, res) {
  const requestedLang = langOf(body?.lang);
  if (action === 'state') {
    res.json(await buildState(sql, ctx, requestedLang));
    return;
  }
  if (action === 'book') {
    if (!isId(body?.slotId)) { res.status(400).json({ error: 'INVALID_SLOT' }); return; }
    const r = await book(sql, ctx, body.slotId);
    if (!r.ok) { res.status(refusalStatus(r.error)).json({ error: r.error, state: await buildState(sql, ctx, requestedLang) }); return; }
    const reservation = await activeReservation(sql, ctx);
    const emailSent = await sendConfirmation(sql, ctx, reservation, { lang: requestedLang });
    // A participant this app created (an unknown e-mail on the shared link) enters the protocol with their booking; imported
    // participants are left for the researcher to start.
    await notifyEngine(ctx.participant.Guid, { start: !!ctx.participant.SelfEnrolledAt });
    res.status(201).json({ ok: true, emailSent, state: await buildState(sql, ctx, requestedLang) });
    return;
  }
  if (action === 'cancel' || action === 'change') {
    const current = await activeReservation(sql, ctx);
    if (!current) { res.status(409).json({ error: 'NO_BOOKING', state: await buildState(sql, ctx, requestedLang) }); return; }
    if (!current.canCancel) { res.status(403).json({ error: 'CANCEL_NOT_ALLOWED', state: await buildState(sql, ctx, requestedLang) }); return; }
    if (action === 'cancel') {
      const r = await cancel(sql, ctx);
      if (!r.ok) { res.status(refusalStatus(r.error)).json({ error: r.error, state: await buildState(sql, ctx, requestedLang) }); return; }
      res.json({ ok: true, state: await buildState(sql, ctx, requestedLang) });
      return;
    }
    if (!isId(body?.slotId)) { res.status(400).json({ error: 'INVALID_SLOT' }); return; }
    if (body.slotId === current.slotId) { res.status(400).json({ error: 'SAME_SLOT' }); return; }
    const r = await move(sql, ctx, body.slotId);
    if (!r.ok) { res.status(refusalStatus(r.error)).json({ error: r.error, state: await buildState(sql, ctx, requestedLang) }); return; }
    const reservation = await activeReservation(sql, ctx);
    const emailSent = await sendConfirmation(sql, ctx, reservation, { changed: true, lang: requestedLang });
    res.json({ ok: true, emailSent, state: await buildState(sql, ctx, requestedLang) });
    return;
  }
  res.status(404).json({ error: 'NOT_FOUND' });
}

function mountKnownParticipant(kind, resolver) {
  app.post(`/api/${kind}/:token/:action`, asyncRoute(async (req, res) => {
    const token = tokenOr400(req, res);
    if (!token) return;
    const sql = getDb();
    const result = await resolver(sql, token);
    if (result.error) { res.status(statusForError(result.error)).json({ error: result.error, showBranding: result.showBranding }); return; }
    if (!result.ctx.participant) { res.status(404).json({ error: 'NOT_FOUND' }); return; }
    await runAction(sql, result.ctx, req.params.action, req.body ?? {}, res);
  }));
}
// The participant's own page of steps (a research that uses one): the booking page offers the way back to it.
app.get('/api/link/:token/portal', async (req, res) => {
  const token = req.params.token;
  if (typeof token !== 'string' || !token || token.length > 64) {
    res.status(400).json({ error: 'Invalid token' });
    return;
  }
  try {
    const rows = await getDb()`
      SELECT pl."Token" FROM "ProtocolStepLink" l
      JOIN "Participant" p ON p."Guid" = l."ParticipantGuid"
      JOIN "Research" r ON r."Id" = p."ResearchId"
      JOIN "ParticipantPortalLink" pl ON pl."ParticipantGuid" = p."Guid"
      WHERE l."Token" = ${token} AND r."UseProgressPortal" = TRUE LIMIT 1
    `;
    const base = (process.env.FORMS_APP_URL || 'http://localhost:4306').replace(/\/$/, '');
    res.json({ url: rows.length ? `${base}/p/${rows[0].Token}` : null });
  } catch (err) {
    console.error('[DB] portal lookup error:', err);
    res.json({ url: null });
  }
});

mountKnownParticipant('link', resolvePersonal);
mountKnownParticipant('manage', resolveManage);

// The shared link: what the e-mail form needs before anyone is identified.
app.get('/api/shared/:token/info', asyncRoute(async (req, res) => {
  const token = tokenOr400(req, res);
  if (!token) return;
  const result = await resolveShared(getDb(), token);
  if (result.error) { res.status(statusForError(result.error)).json({ error: result.error, showBranding: result.showBranding }); return; }
  const { ctx } = result;
  res.json({ studyName: ctx.research.name, showBranding: ctx.research.showBranding, lang: ctx.research.defaultLang, config: { allowCancel: ctx.step.allowCancel, cancelDeadlineHours: ctx.step.cancelDeadlineHours } });
}));

// The shared link, after the participant typed an e-mail: state (free slots) and book. Cancelling / changing goes through the e-mailed manage link.
app.post('/api/shared/:token/:action', asyncRoute(async (req, res) => {
  const token = tokenOr400(req, res);
  if (!token) return;
  const action = req.params.action;
  if (action !== 'state' && action !== 'book') { res.status(404).json({ error: 'NOT_FOUND' }); return; }
  const sql = getDb();
  const result = await resolveShared(sql, token);
  if (result.error) { res.status(statusForError(result.error)).json({ error: result.error, showBranding: result.showBranding }); return; }
  const { ctx } = result;
  const body = req.body ?? {};
  const email = typeof body.email === 'string' ? body.email.trim() : '';
  if (!email || email.length > 255 || !EMAIL_RE.test(email)) { res.status(400).json({ error: 'INVALID_EMAIL' }); return; }
  const lang = langOf(body.lang) ?? ctx.research.defaultLang;
  if (tooMany(`ip:${clientIp(req)}`, 30, 10 * 60_000) || tooMany(`mail:${email.toLowerCase()}`, 12, 10 * 60_000)) {
    res.status(429).json({ error: 'TOO_MANY_REQUESTS' });
    return;
  }

  let enrolled;
  try {
    enrolled = await enroll(ctx.research.id, email, lang);
  } catch (err) {
    const code = err?.code ?? 'ENROLL_FAILED';
    console.error('[booking] enroll failed:', err?.message ?? err);
    res.status(code === 'EMAIL_AMBIGUOUS' ? 409 : 503).json({ error: code });
    return;
  }
  ctx.participant = await loadParticipant(sql, enrolled.guid);
  if (!ctx.participant) { res.status(500).json({ error: 'SERVER_ERROR' }); return; }

  // Somebody who already holds a place is never shown it here (anybody could type their address): the confirmation is sent to the
  // address again, with the link to manage it, and the page says so without revealing any detail.
  const existing = await activeReservation(sql, ctx);
  if (existing) {
    if (!tooMany(`resend:${email.toLowerCase()}`, 2, 10 * 60_000)) await sendConfirmation(sql, ctx, existing, { lang });
    res.json({ alreadyBooked: true, lang: participantLang(ctx, lang), showBranding: ctx.research.showBranding });
    return;
  }
  if (action === 'state') {
    res.json(await buildState(sql, ctx, lang));
    return;
  }
  await runAction(sql, ctx, 'book', body, res);
}));

// On Vercel this app runs as a serverless function (api/index.mjs imports it) — only bind a port when started directly for local dev.
if (!process.env.VERCEL) {
  app.listen(PORT, () => {
    console.log(`Booking API server listening on http://localhost:${PORT}`);
  });
}

export default app;
