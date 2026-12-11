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

interface LeadEventLike {
  id: string;
  name?: string;
  campaignId?: string;
  attendingDays?: string;
  waitlistedDays?: string;
  cancelledDays?: string;
  cancelToken?: string;
  cancelledAt?: string;
  status?: 'registered' | 'waitlisted' | 'cancelled';
}

function formatDayList(days: string[], lang: Lang): string {
  return days
    .map((d) => new Date(`${d}T00:00:00`).toLocaleDateString(lang === 'en' ? 'en-GB' : 'sv-SE', { day: 'numeric', month: 'short' }))
    .join(', ');
}

/**
 * B129 (2026-12-11): avbokningssystemet byggt om från grunden. En
 * avbokningslänk pekar numera på en SPECIFIK eventHistory-post (via
 * cancelLinks/{token} → {leadId, eventId}) istället för leadens delade,
 * ständigt överskrivna cancelToken-fält — så den fortsätter fungera
 * korrekt oavsett hur många ANDRA event personen anmält sig till sen
 * (grundorsaken till B128: 9 av 23 riktiga Yogui-anmälningar gick inte
 * att nå med en ny länk eftersom de sen anmält sig till Julaftonsparring
 * också, vilket skrev över Lead-nivåns delade cancelToken). Avbokar bara
 * dagar på DENNA post, minskar bara DENNA posts kampanjs räknare
 * (entry.campaignId, inte nödvändigtvis leadens CURRENT campaignId) och
 * synkar leadens flata attendingDays/waitlistedDays-fält (använda av
 * LeadManager.tsx/Cloud Functions för "senaste anmälan") bara om DENNA
 * post faktiskt ÄR leadens senaste/aktuella registrering.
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
    const linkSnap = await db.collection('cancelLinks').doc(token).get();
    if (!linkSnap.exists) {
      return { success: false, title: t.linkExpiredTitle, message: t.linkExpiredMessage };
    }
    const { leadId, eventId } = linkSnap.data() as { leadId: string; eventId: string };

    const leadRef = db.collection('leads').doc(leadId);
    const leadSnap = await leadRef.get();
    if (!leadSnap.exists) {
      return { success: false, title: t.linkExpiredTitle, message: t.linkExpiredMessage };
    }
    const lead = leadSnap.data()!;
    const firstName: string = lead.firstName || '';

    const history: LeadEventLike[] = lead.eventHistory || [];
    const entryIndex = history.findIndex((e) => e.id === eventId);
    if (entryIndex === -1) {
      return { success: false, title: t.linkExpiredTitle, message: t.linkExpiredMessage };
    }
    const entry = history[entryIndex];
    const campaignName: string = entry.name || t.eventFallback;

    if (entry.status === 'cancelled') {
      return { success: true, title: t.alreadyCancelledTitle, message: t.alreadyCancelledMessage(firstName, campaignName) };
    }

    const attendingDays: string[] = (entry.attendingDays || '').split(',').filter(Boolean);
    const waitlistedDays: string[] = (entry.waitlistedDays || '').split(',').filter(Boolean);
    const existingCancelledDays: string[] = (entry.cancelledDays || '').split(',').filter(Boolean);

    // Enkeldagsregistrering utan dagval, eller "avboka hela anmälan" valdes
    // explicit (tom daysToCancel) → avboka alla dagar på DENNA post.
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

    // Bara en registrering utan dagval, eller inga dagar kvar = HELA DENNA
    // registrering avbokad. Annars lever just DEN registreringen vidare för
    // resterande dag(ar) — rör inte personens ANDRA event-registreringar.
    const isFullCancellation = attendingDays.length === 0 || remainingAttendingDays.length === 0;

    // B132 (2026-12-11): `cancelledAt: entry.cancelledAt` här var `undefined`
    // för alla ANNAT ÄN helt-avbokade poster (fältet sätts aldrig förrän nu)
    // — Firestore Admin SDK tillåter inte ett bokstavligt `undefined`-värde
    // i ett objekt som skrivs (`ignoreUndefinedProperties` är inte satt, se
    // lib/firebase-admin.ts), så VARJE delvis avbokning (bara en dag, inte
    // hela anmälan) kastade ett fel här — fångades av catch-blocket nedan
    // och visades som ett generiskt "serverfel, försök igen" utan att
    // avslöja den riktiga orsaken. Sätt status/cancelledAt bara när de
    // FAKTISKT ändras denna gång, aldrig som en ovillkorlig spread av ett
    // fält som kan sakna värde.
    const updatedEntry: LeadEventLike = {
      ...entry,
      ...(isFullCancellation ? { status: 'cancelled' as const, cancelledAt: new Date().toISOString() } : {}),
      ...(attendingDays.length > 0 ? {
        attendingDays: remainingAttendingDays.join(','),
        waitlistedDays: remainingWaitlistedDays.join(','),
        ...(newCancelledDays.length > 0 ? { cancelledDays: newCancelledDays.join(',') } : {}),
      } : {}),
    };
    const newHistory = [...history];
    newHistory[entryIndex] = updatedEntry;

    const batch = db.batch();
    const leadUpdates: Record<string, unknown> = { eventHistory: newHistory };

    // Denna post ÄR leadens nuvarande/senaste registrering (campaignId
    // matchar) — håll de flata Lead-fälten (använda av LeadManager.tsx och
    // Cloud Functions-räknarna) i synk, exakt som innan B129. En ÄLDRE
    // registrering som avbokas rör INTE dessa — de beskriver redan något
    // annat (personens senare, andra anmälan).
    if (entry.campaignId && entry.campaignId === lead.campaignId) {
      if (isFullCancellation) {
        leadUpdates.status = 'cancelled';
      }
      if (attendingDays.length > 0) {
        leadUpdates.attendingDays = remainingAttendingDays.join(',');
        leadUpdates.waitlistedDays = remainingWaitlistedDays.join(',');
      }
    }
    batch.update(leadRef, leadUpdates);

    if (entry.campaignId) {
      const campaignRef = db.doc(`campaigns/${entry.campaignId}`);
      if (attendingDays.length > 0) {
        // Flerdagarsregistrering — minska PER DAG, bara för de faktiskt
        // avbokade dagarna (inte alla dagar på DENNA post).
        const campaignUpdates: Record<string, unknown> = {};
        for (const date of cancelledConfirmed) campaignUpdates[`registrationCountByDay.${date}`] = FieldValue.increment(-1);
        for (const date of cancelledWaitlisted) campaignUpdates[`waitlistCountByDay.${date}`] = FieldValue.increment(-1);
        if (cancelledConfirmed.length > 0) campaignUpdates.registrationCount = FieldValue.increment(-cancelledConfirmed.length);
        if (cancelledWaitlisted.length > 0) campaignUpdates.waitlistCount = FieldValue.increment(-cancelledWaitlisted.length);
        if (Object.keys(campaignUpdates).length > 0) batch.update(campaignRef, campaignUpdates);
      } else {
        // Registrering utan dagval — en delad, flat räknare.
        batch.update(campaignRef, entry.status === 'waitlisted'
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
