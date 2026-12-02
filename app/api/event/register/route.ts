import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import { splitAttendingDays } from '@/lib/dayCapacity';

function todayString(): string {
  return new Date().toISOString().slice(0, 10);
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

    const eventEntry = {
      id: `${campaignId}-${Date.now()}`,
      name: campaignName ?? 'Okänd kampanj',
      date: todayString(),
      paid: 0,
    };

    const now = FieldValue.serverTimestamp();

    // Upsert: find existing lead by email, merge if found
    const existingSnap = await db.collection('leads')
      .where('email', '==', email)
      .limit(1)
      .get();

    if (!existingSnap.empty) {
      const existingRef = existingSnap.docs[0].ref;
      const existingData = existingSnap.docs[0].data();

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
        // B105: reflekterar DENNA registrerings utfall. Flippar bara ut ur
        // 'waitlisted' om den var satt sen innan och nu blivit (del-)bekräftad —
        // rör annars inte en admin-satt CRM-status (t.ex. 'converted').
        ...(selectedDays.length > 0 ? {
          status: isFullyWaitlisted ? 'waitlisted' : existingData.status === 'waitlisted' ? 'new' : existingData.status,
        } : {}),
        ...(Object.keys(customFields).length > 0 ? { customFields: { ...(existingData.customFields ?? {}), ...customFields } } : {}),
      });
    } else {
      const leadId = `${campaignId}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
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

    return NextResponse.json({ success: true, confirmedDays, waitlistedDays });
  } catch (error) {
    console.error('[event/register]', error);
    return NextResponse.json({ error: 'Server error' }, { status: 500 });
  }
}
