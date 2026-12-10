'use server';

import { db } from '@/lib/firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import { getT } from '@/lib/translations';
import { confirmedDaysFromAttending } from '@/lib/dayCapacity';
import type { Lang } from '@/lib/language-context';

export interface CancelResult {
  success: boolean;
  title: string;
  message: string;
}

function formatDayList(days: string[], lang: Lang): string {
  return days
    .map((d) => new Date(`${d}T00:00:00`).toLocaleDateString(lang === 'en' ? 'en-GB' : 'sv-SE', { day: 'numeric', month: 'short' }))
    .join(', ');
}

/**
 * B127: avboka en delmängd av attendingDays (eller ALLA om daysToCancel är
 * tom) istället för alltid hela anmälan. Samma grundlogik som den tidigare
 * B114-versionen av page.tsx, men dag-skopad och nåbar via en explicit
 * Server Action (POST) istället för att köra på ren GET.
 */
export async function cancelRegistrationDays(
  token: string,
  lang: Lang,
  daysToCancel: string[],
): Promise<CancelResult> {
  const t = getT('avboka', lang);

  if (!token || !db) {
    return { success: false, title: t.serverErrorTitle, message: t.serverErrorMessage };
  }

  try {
    const snap = await db.collection('leads').where('cancelToken', '==', token).limit(1).get();
    if (snap.empty) {
      return { success: false, title: t.linkExpiredTitle, message: t.linkExpiredMessage };
    }

    const leadDoc = snap.docs[0];
    const lead = leadDoc.data();
    const firstName: string = lead.firstName || '';
    const campaignName: string = lead.campaignName || t.eventFallback;

    if (lead.status === 'cancelled') {
      return { success: true, title: t.alreadyCancelledTitle, message: t.alreadyCancelledMessage(firstName, campaignName) };
    }

    const attendingDays: string[] = (lead.attendingDays || '').split(',').filter(Boolean);
    const waitlistedDays: string[] = (lead.waitlistedDays || '').split(',').filter(Boolean);
    const existingCancelledDays: string[] = (lead.cancelledDays || '').split(',').filter(Boolean);

    // Enkeldagsevent utan dagväljare, eller "avboka hela anmälan" valdes
    // explicit (tom daysToCancel) → avboka alla valda dagar.
    const effectiveDaysToCancel = daysToCancel.length > 0
      ? daysToCancel.filter((d) => attendingDays.includes(d))
      : attendingDays;

    if (attendingDays.length > 0 && effectiveDaysToCancel.length === 0) {
      return { success: false, title: t.serverErrorTitle, message: t.noDaysSelectedError };
    }

    const confirmedDaysNow = confirmedDaysFromAttending(attendingDays, waitlistedDays);
    const cancelledConfirmed = effectiveDaysToCancel.filter((d) => confirmedDaysNow.includes(d));
    const cancelledWaitlisted = effectiveDaysToCancel.filter((d) => waitlistedDays.includes(d));

    const remainingAttendingDays = attendingDays.filter((d) => !effectiveDaysToCancel.includes(d));
    const remainingWaitlistedDays = waitlistedDays.filter((d) => !effectiveDaysToCancel.includes(d));
    const newCancelledDays = [...new Set([...existingCancelledDays, ...effectiveDaysToCancel])];

    // Bara enkeldagsevent (attendingDays tomt) eller inga dagar kvar = hela
    // anmälan avbokad. Annars lever registreringen vidare för resterande dag(ar).
    const isFullCancellation = attendingDays.length === 0 || remainingAttendingDays.length === 0;

    const batch = db.batch();
    const leadUpdates: Record<string, unknown> = {};

    if (isFullCancellation) {
      leadUpdates.status = 'cancelled';
      leadUpdates.cancelledAt = new Date().toISOString();
      leadUpdates.cancelToken = FieldValue.delete();
    }
    if (attendingDays.length > 0) {
      leadUpdates.attendingDays = remainingAttendingDays.join(',');
      leadUpdates.waitlistedDays = remainingWaitlistedDays.join(',');
      if (newCancelledDays.length > 0) leadUpdates.cancelledDays = newCancelledDays.join(',');
    }
    batch.update(leadDoc.ref, leadUpdates);

    if (lead.campaignId) {
      const campaignRef = db.doc(`campaigns/${lead.campaignId}`);
      if (attendingDays.length > 0) {
        // Flerdagarsevent med dagväljare (B105) — minska PER DAG, bara för
        // de faktiskt avbokade dagarna (inte alla valda dagar som tidigare).
        const campaignUpdates: Record<string, unknown> = {};
        for (const date of cancelledConfirmed) campaignUpdates[`registrationCountByDay.${date}`] = FieldValue.increment(-1);
        for (const date of cancelledWaitlisted) campaignUpdates[`waitlistCountByDay.${date}`] = FieldValue.increment(-1);
        if (cancelledConfirmed.length > 0) campaignUpdates.registrationCount = FieldValue.increment(-cancelledConfirmed.length);
        if (cancelledWaitlisted.length > 0) campaignUpdates.waitlistCount = FieldValue.increment(-cancelledWaitlisted.length);
        if (Object.keys(campaignUpdates).length > 0) batch.update(campaignRef, campaignUpdates);
      } else {
        // Enkeldagsevent utan dagväljare — en delad, flat räknare.
        batch.update(campaignRef, lead.status === 'waitlisted'
          ? { waitlistCount: FieldValue.increment(-1) }
          : { registrationCount: FieldValue.increment(-1) });
      }
    }

    // Bekräftelsemejl om avbokningen — best-effort, blockerar aldrig
    // själva avbokningen om det misslyckas.
    try {
      let fromStr: string | undefined;
      let replyTo: string | undefined;
      const cfgSnap = await db.collection('config').doc('resend').get();
      if (cfgSnap.exists) {
        const cfg = cfgSnap.data() ?? {};
        if (cfg.enabled && cfg.senderName && cfg.senderEmail) fromStr = `${cfg.senderName} <${cfg.senderEmail}>`;
        if (cfg.replyToEmail) replyTo = cfg.replyToEmail as string;
      }
      const name = firstName || (lead.email as string) || '';
      let subject: string;
      let heading: string;
      let bodyHtml: string;
      if (isFullCancellation) {
        subject = t.emailSubject(campaignName);
        heading = t.emailHeading;
        bodyHtml = t.emailBody(campaignName);
      } else {
        const cancelledLabel = formatDayList(effectiveDaysToCancel, lang);
        const remainingLabel = formatDayList(remainingAttendingDays, lang);
        subject = t.partiallyCancelledEmailSubject(campaignName);
        heading = t.partiallyCancelledEmailHeading;
        bodyHtml = t.partiallyCancelledEmailBody(campaignName, cancelledLabel, remainingLabel);
      }
      const cancelHtml = `<div style="font-family:sans-serif;max-width:560px;margin:0 auto;color:#18181b;padding:32px 24px">
  <h2 style="font-size:24px;font-weight:900;margin:0 0 20px;letter-spacing:-0.5px">${heading}</h2>
  <p style="margin:0 0 12px;font-size:16px">${t.emailGreeting(name)}</p>
  <p style="margin:0 0 16px;font-size:16px;line-height:1.6">${bodyHtml}</p>
  <p style="margin:32px 0 0;color:#71717a;font-size:12px;line-height:1.5">${t.emailFooter}</p>
</div>`;
      const mailRef = db.collection('mail_queue').doc();
      batch.set(mailRef, {
        to: [lead.email as string],
        message: { subject, html: cancelHtml },
        ...(fromStr ? { from: fromStr } : {}),
        ...(replyTo ? { replyTo } : {}),
        source: 'registration_cancelled',
        createdAt: new Date().toISOString(),
      });
    } catch { /* best-effort */ }

    await batch.commit();

    if (isFullCancellation) {
      return { success: true, title: t.cancelledTitle, message: t.cancelledMessage(firstName, campaignName) };
    }
    const remainingLabel = formatDayList(remainingAttendingDays, lang);
    return { success: true, title: t.partiallyCancelledTitle, message: t.partiallyCancelledMessage(firstName, campaignName, remainingLabel) };
  } catch {
    return { success: false, title: t.serverErrorTitle, message: t.serverErrorMessage };
  }
}
