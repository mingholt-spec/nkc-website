import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import { splitAttendingDays } from '@/lib/dayCapacity';
import { randomUUID } from 'crypto';

function todayString(): string {
  return new Date().toISOString().slice(0, 10);
}

const formatWaitlistDate = (dateStr: string, isEn: boolean) =>
  new Date(`${dateStr}T00:00:00`).toLocaleDateString(isEn ? 'en-GB' : 'sv-SE', { weekday: 'long', day: 'numeric', month: 'short' });

/**
 * B114: skickas efter VARJE lyckad anmälan (bekräftad, delvis väntelista eller
 * helt väntelista) — innehåller alltid en "avboka dig"-länk (app/avboka/page.tsx,
 * samma mönster som app/bekrafta/page.tsx för waitlistConfirmToken). Mirrors
 * bjj-premium's sendRegistrationReceivedEmail (api/campaigns.ts).
 */
async function sendRegistrationReceivedEmail(
  email: string,
  firstName: string,
  lang: string | undefined,
  campaignName: string,
  isFullyWaitlisted: boolean,
  confirmedDays: string[],
  waitlistedDaysList: string[],
  cancelToken: string,
): Promise<void> {
  if (!db) return;
  try {
    let fromStr: string | undefined;
    let replyTo: string | undefined;
    const cfgSnap = await db.collection('config').doc('resend').get();
    if (cfgSnap.exists) {
      const cfg = cfgSnap.data() ?? {};
      if (cfg.enabled && cfg.senderName && cfg.senderEmail) fromStr = `${cfg.senderName} <${cfg.senderEmail}>`;
      if (cfg.replyToEmail) replyTo = cfg.replyToEmail as string;
    }

    const isEn = lang === 'en';
    const name = firstName || email;
    const cancelUrl = `https://nkc.nu/avboka?token=${cancelToken}${isEn ? '&lang=en' : ''}`;
    const confirmedList = confirmedDays.map((d) => formatWaitlistDate(d, isEn)).join(', ');
    const waitlistedList = waitlistedDaysList.map((d) => formatWaitlistDate(d, isEn)).join(', ');

    const statusLine = isEn
      ? (isFullyWaitlisted
        ? `You're on the waitlist for <strong>${campaignName}</strong>. We'll be in touch if a spot opens up.`
        : waitlistedList
          ? `Your spot for <strong>${campaignName}</strong> is confirmed for: ${confirmedList}. You're on the waitlist for: ${waitlistedList}.`
          : `Your spot for <strong>${campaignName}</strong> is confirmed!`)
      : (isFullyWaitlisted
        ? `Du står på väntelistan för <strong>${campaignName}</strong>. Vi hör av oss om en plats öppnas.`
        : waitlistedList
          ? `Din plats på <strong>${campaignName}</strong> är bekräftad för: ${confirmedList}. Du står på väntelistan för: ${waitlistedList}.`
          : `Din plats på <strong>${campaignName}</strong> är bekräftad!`);

    const html = isEn
      ? `<div style="font-family:sans-serif;max-width:560px;margin:0 auto;color:#18181b;padding:32px 24px">
  <h2 style="font-size:24px;font-weight:900;margin:0 0 20px;letter-spacing:-0.5px">Registration received!</h2>
  <p style="margin:0 0 12px;font-size:16px">Hi ${name},</p>
  <p style="margin:0 0 24px;font-size:16px;line-height:1.6">${statusLine}</p>
  <p style="margin:0 0 8px;font-size:13px;color:#71717a">Can't make it for <strong>${campaignName}</strong>? You can cancel your registration below.</p>
  <a href="${cancelUrl}" style="display:inline-block;color:#71717a;font-weight:700;font-size:12px;text-decoration:underline">Cancel registration for ${campaignName}</a>
  <p style="margin:32px 0 0;color:#71717a;font-size:12px;line-height:1.5">Questions? Just reply to this email and we'll help you out.</p>
</div>`
      : `<div style="font-family:sans-serif;max-width:560px;margin:0 auto;color:#18181b;padding:32px 24px">
  <h2 style="font-size:24px;font-weight:900;margin:0 0 20px;letter-spacing:-0.5px">Anmälan mottagen!</h2>
  <p style="margin:0 0 12px;font-size:16px">Hej ${name},</p>
  <p style="margin:0 0 24px;font-size:16px;line-height:1.6">${statusLine}</p>
  <p style="margin:0 0 8px;font-size:13px;color:#71717a">Får du förhinder till <strong>${campaignName}</strong>? Du kan avboka din anmälan nedan.</p>
  <a href="${cancelUrl}" style="display:inline-block;color:#71717a;font-weight:700;font-size:12px;text-decoration:underline">Avboka ${campaignName}</a>
  <p style="margin:32px 0 0;color:#71717a;font-size:12px;line-height:1.5">Har du frågor? Svara på detta mejl så hjälper vi dig.</p>
</div>`;

    await db.collection('mail_queue').doc().set({
      to: [email],
      message: { subject: isEn ? `Registration received — ${campaignName}` : `Anmälan mottagen — ${campaignName}`, html },
      ...(fromStr ? { from: fromStr } : {}),
      ...(replyTo ? { replyTo } : {}),
      source: 'registration_received',
      createdAt: new Date().toISOString(),
    });
  } catch { /* best-effort — ett misslyckat mejl ska aldrig blockera anmälan */ }
}

export async function POST(req: NextRequest) {
  if (!db) {
    return NextResponse.json({ error: 'Server error' }, { status: 500 });
  }

  try {
    const body = await req.json() as Record<string, string>;
    const { campaignId, campaignName } = body;
    const email = (body.email ?? '').trim().toLowerCase();

    if (!campaignId || !email) {
      return NextResponse.json({ error: 'Missing required fields' }, { status: 400 });
    }

    // Duplicate check: same email already registered (non-waitlisted) for this campaign
    const dupSnap = await db.collection('leads')
      .where('email', '==', email)
      .where('campaignId', '==', campaignId)
      .limit(1)
      .get();
    if (!dupSnap.empty) {
      const existingStatus = dupSnap.docs[0].data().status as string;
      if (existingStatus === 'waitlisted') {
        return NextResponse.json({ alreadyWaitlisted: true });
      }
      return NextResponse.json({ alreadyRegistered: true });
    }

    // Read campaign to get auto-tags, registration deadline, and (B105) per-day capacity state
    let campaignTags: string[] = [];
    let maxAttendees = 0;
    let maxAttendeesByDay: Record<string, number> | undefined;
    let registrationCountByDay: Record<string, number> | undefined;
    try {
      const campSnap = await db.collection('campaigns').doc(campaignId).get();
      if (campSnap.exists) {
        campaignTags = campSnap.data()?.tags ?? [];
        maxAttendees = campSnap.data()?.eventDetails?.maxAttendees ?? 0;
        maxAttendeesByDay = campSnap.data()?.eventDetails?.maxAttendeesByDay;
        registrationCountByDay = campSnap.data()?.registrationCountByDay;
        const closeDate = campSnap.data()?.eventDetails?.registrationCloseDate as string | undefined;
        if (closeDate && new Date(closeDate) < new Date()) {
          return NextResponse.json({ registrationClosed: true }, { status: 400 });
        }
      }
    } catch { /* ignore — tags are best-effort */ }

    // B105: dela upp valda dagar i bekräftade/väntelistade mot kampanjens PER-DAGS
    // kapacitet. Körs bara när formuläret faktiskt skickat med attendingDays (event
    // med dagväljare) — berör inte lead-capture eller enkeldagsevent utan daySelect.
    const selectedDays = (body.attendingDays ?? '').split(',').filter(Boolean);
    let confirmedDays = selectedDays;
    let waitlistedDays: string[] = [];
    if (selectedDays.length > 0) {
      const split = splitAttendingDays(selectedDays, maxAttendees, registrationCountByDay, maxAttendeesByDay);
      confirmedDays = split.confirmedDays;
      waitlistedDays = split.waitlistedDays;
    }
    const isFullyWaitlisted = selectedDays.length > 0 && confirmedDays.length === 0;

    const STANDARD = new Set(['campaignId', 'campaignName', 'firstName', 'lastName', 'email', 'phone', 'guardianName', 'guardianEmail', 'guardianPhone', 'gdprConsentDate', 'preOrders', 'status', 'attendingDays', 'waitlistedDays']);
    const customFields: Record<string, string> = {};
    for (const [key, value] of Object.entries(body)) {
      if (!STANDARD.has(key) && typeof value === 'string' && value.trim()) {
        customFields[key] = value;
      }
    }

    // B129: avbokningssystemet byggt om från grunden — varje registrering
    // äger nu sin EGEN permanenta avbokningskoppling PÅ SJÄLVA eventHistory-
    // posten (campaignId/attendingDays/waitlistedDays/cancelToken/status),
    // istället för ett delat Lead-nivå cancelToken-fält som skrevs över
    // varje gång personen anmälde sig till något nytt (grundorsaken till
    // B128 — resend-länk hittade bara 14 av 23 riktiga Yogui-anmälningar).
    // cancelLinks/{token} är den nya, enda uppslagsvägen för /avboka.
    const cancelToken = randomUUID();
    const eventEntry = {
      id: `${campaignId}-${Date.now()}`,
      name: campaignName ?? 'Okänd kampanj',
      date: todayString(),
      paid: 0,
      campaignId,
      status: isFullyWaitlisted ? 'waitlisted' : 'registered',
      cancelToken,
      ...(selectedDays.length > 0 ? { attendingDays: selectedDays.join(',') } : {}),
      ...(waitlistedDays.length > 0 ? { waitlistedDays: waitlistedDays.join(',') } : {}),
    };

    const now = FieldValue.serverTimestamp();

    // Upsert: find existing lead by email, merge if found
    const existingSnap = await db.collection('leads')
      .where('email', '==', email)
      .limit(1)
      .get();

    let leadId: string;

    if (!existingSnap.empty) {
      const existingRef = existingSnap.docs[0].ref;
      const existingData = existingSnap.docs[0].data();
      leadId = existingRef.id;

      const existingTags: string[] = existingData.tags ?? [];
      const mergedTags = Array.from(new Set([...existingTags, ...campaignTags]));

      const existingHistory: { id: string }[] = existingData.eventHistory ?? [];
      const existingIds = new Set(existingHistory.map((e) => e.id));
      const mergedHistory = existingIds.has(eventEntry.id)
        ? existingHistory
        : [...existingHistory, eventEntry];

      await existingRef.update({
        campaignId,
        campaignName: campaignName ?? existingData.campaignName ?? '',
        firstName: body.firstName || existingData.firstName || '',
        lastName: body.lastName || existingData.lastName || '',
        phone: body.phone || existingData.phone || '',
        guardianName: body.guardianName ?? existingData.guardianName ?? null,
        guardianEmail: body.guardianEmail ?? existingData.guardianEmail ?? null,
        guardianPhone: body.guardianPhone ?? existingData.guardianPhone ?? null,
        tags: mergedTags,
        eventHistory: mergedHistory,
        source: 'nkc-website',
        // REGRESSION (upptäckt 2026-12-02, Martin: Julaftonsparring visade
        // Yogui-campets dagar): attendingDays/waitlistedDays hör till DEN
        // AKTUELLA anmälan, inte till personen i allmänhet. Tidigare
        // uteslöts dessa fält helt ur update() när selectedDays var tomt
        // (ett event utan dagväljare) — Firestores delvisa update() rör då
        // INTE fältet alls, så en returnerande registrants GAMLA dagval från
        // ett tidigare event (med dagväljare) blev kvar synliga på den nya
        // leaden. Sätt alltid explicit till DENNA anmälans värde, FieldValue.
        // delete() för att rensa när den är tom — aldrig ärvt över kampanjer.
        attendingDays: selectedDays.length > 0 ? selectedDays.join(',') : FieldValue.delete(),
        waitlistedDays: waitlistedDays.length > 0 ? waitlistedDays.join(',') : FieldValue.delete(),
        // B105/B114: reflekterar DENNA registrerings utfall. Flippar ut ur en
        // kvarbliven 'waitlisted' ELLER 'cancelled' från en TIDIGARE, orelaterad
        // registrering — annars skulle t.ex. någon som avbokat ett event i
        // våras permanent visas som "avbokad" när de anmäler sig till ett
        // helt annat event i vinter. Rör annars inte en admin-satt CRM-status
        // (t.ex. 'converted'). Ovillkorligt (till skillnad från tidigare,
        // gated bakom selectedDays.length > 0) så detta även fungerar för
        // enkeldagsevent utan dagväljare.
        status: isFullyWaitlisted
          ? 'waitlisted'
          : (existingData.status === 'waitlisted' || existingData.status === 'cancelled')
            ? 'new'
            : existingData.status,
        ...(Object.keys(customFields).length > 0 ? { customFields: { ...(existingData.customFields ?? {}), ...customFields } } : {}),
      });
    } else {
      leadId = `${campaignId}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      await db.collection('leads').doc(leadId).set({
        campaignId,
        campaignName: campaignName ?? '',
        firstName: body.firstName ?? '',
        lastName: body.lastName ?? '',
        email,
        phone: body.phone ?? '',
        guardianName: body.guardianName ?? null,
        guardianEmail: body.guardianEmail ?? null,
        guardianPhone: body.guardianPhone ?? null,
        tags: campaignTags,
        eventHistory: [eventEntry],
        submittedAt: now,
        gdprConsentDate: now,
        status: isFullyWaitlisted ? 'waitlisted' : 'new',
        source: 'nkc-website',
        ...(selectedDays.length > 0 ? {
          attendingDays: selectedDays.join(','),
          ...(waitlistedDays.length > 0 ? { waitlistedDays: waitlistedDays.join(',') } : {}),
        } : {}),
        ...(Object.keys(customFields).length > 0 ? { customFields } : {}),
      });
    }

    try {
      await db.collection('cancelLinks').doc(cancelToken).set({ leadId, eventId: eventEntry.id, createdAt: new Date().toISOString() });
    } catch { /* best-effort — se kommentaren vid sendRegistrationReceivedEmail nedan */ }

    await sendRegistrationReceivedEmail(
      email,
      body.firstName ?? '',
      body.lang,
      campaignName ?? 'Okänd kampanj',
      isFullyWaitlisted,
      confirmedDays,
      waitlistedDays,
      cancelToken,
    );

    return NextResponse.json({ success: true, confirmedDays, waitlistedDays });
  } catch (error) {
    console.error('[event/register]', error);
    return NextResponse.json({ error: 'Server error' }, { status: 500 });
  }
}
