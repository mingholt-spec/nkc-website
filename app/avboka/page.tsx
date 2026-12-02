import { db } from '@/lib/firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import { getServerLanguage } from '@/lib/server-language';
import { getT } from '@/lib/translations';
import { confirmedDaysFromAttending } from '@/lib/dayCapacity';

export const dynamic = 'force-dynamic';

interface Props {
  searchParams: Promise<{ token?: string; lang?: string }>;
}

/**
 * B114: självbetjänings-avregistrering. Samma mönster som app/bekrafta/page.tsx
 * (waitlistConfirmToken) — en engångslänk i bekräftelsemejlet (sendRegistrationReceivedEmail
 * i bjj-premium/api/campaigns.ts och denna repos app/api/event/register/route.ts) som
 * hittar leaden via cancelToken, minskar rätt räknare, och markerar anmälan avbokad.
 */
export default async function AvbokaPage({ searchParams }: Props) {
  const [{ token, lang: langParam }, cookieLang] = await Promise.all([searchParams, getServerLanguage()]);
  const lang = langParam === 'en' ? 'en' : cookieLang;
  const t = getT('avboka', lang);

  let title = '';
  let message = '';
  let success = false;

  if (!token) {
    title = t.invalidLinkTitle;
    message = t.invalidLinkMessage;
  } else if (!db) {
    title = t.serverErrorTitle;
    message = t.serverErrorMessage;
  } else {
    try {
      const snap = await db.collection('leads')
        .where('cancelToken', '==', token)
        .limit(1)
        .get();

      if (snap.empty) {
        title = t.linkExpiredTitle;
        message = t.linkExpiredMessage;
      } else {
        const leadDoc = snap.docs[0];
        const lead = leadDoc.data();
        const firstName: string = lead.firstName || '';
        const campaignName: string = lead.campaignName || t.eventFallback;

        if (lead.status === 'cancelled') {
          // Defensivt — kan i teorin inträffa om admin redan avbokat leaden
          // manuellt innan personen hinner klicka sin egen länk. Token borde
          // normalt redan vara borttaget efter första användningen (se nedan).
          title = t.alreadyCancelledTitle;
          message = t.alreadyCancelledMessage(firstName, campaignName);
          success = true;
        } else {
          const attendingDays: string[] = (lead.attendingDays || '').split(',').filter(Boolean);
          const waitlistedDays: string[] = (lead.waitlistedDays || '').split(',').filter(Boolean);
          const confirmedDays = confirmedDaysFromAttending(attendingDays, waitlistedDays);

          const batch = db.batch();
          batch.update(leadDoc.ref, {
            status: 'cancelled',
            cancelledAt: new Date().toISOString(),
            cancelToken: FieldValue.delete(),
          });

          if (lead.campaignId) {
            const campaignRef = db.doc(`campaigns/${lead.campaignId}`);
            if (attendingDays.length > 0) {
              // Flerdagarsevent med dagväljare (B105) — minska PER DAG.
              const campaignUpdates: Record<string, unknown> = {};
              for (const date of confirmedDays) campaignUpdates[`registrationCountByDay.${date}`] = FieldValue.increment(-1);
              for (const date of waitlistedDays) campaignUpdates[`waitlistCountByDay.${date}`] = FieldValue.increment(-1);
              if (confirmedDays.length > 0) campaignUpdates.registrationCount = FieldValue.increment(-confirmedDays.length);
              if (waitlistedDays.length > 0) campaignUpdates.waitlistCount = FieldValue.increment(-waitlistedDays.length);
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
            const cancelHtml = `<div style="font-family:sans-serif;max-width:560px;margin:0 auto;color:#18181b;padding:32px 24px">
  <h2 style="font-size:24px;font-weight:900;margin:0 0 20px;letter-spacing:-0.5px">${t.emailHeading}</h2>
  <p style="margin:0 0 12px;font-size:16px">${t.emailGreeting(name)}</p>
  <p style="margin:0 0 16px;font-size:16px;line-height:1.6">${t.emailBody(campaignName)}</p>
  <p style="margin:32px 0 0;color:#71717a;font-size:12px;line-height:1.5">${t.emailFooter}</p>
</div>`;
            const mailRef = db.collection('mail_queue').doc();
            batch.set(mailRef, {
              to: [lead.email as string],
              message: { subject: t.emailSubject(campaignName), html: cancelHtml },
              ...(fromStr ? { from: fromStr } : {}),
              ...(replyTo ? { replyTo } : {}),
              source: 'registration_cancelled',
              createdAt: new Date().toISOString(),
            });
          } catch { /* best-effort */ }

          await batch.commit();

          title = t.cancelledTitle;
          message = t.cancelledMessage(firstName, campaignName);
          success = true;
        }
      }
    } catch {
      title = t.serverErrorTitle;
      message = t.serverErrorMessage;
    }
  }

  const icon = success
    ? (
      <svg style={{ width: 56, height: 56, color: '#64748b' }} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
      </svg>
    ) : (
      <svg style={{ width: 56, height: 56, color: '#ef4444' }} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
      </svg>
    );

  return (
    <div style={{
      margin: 0, padding: 0, background: '#fafafa',
      fontFamily: "'Helvetica Neue', Helvetica, Arial, sans-serif",
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      minHeight: '100vh',
    }}>
      <div style={{
        background: '#fff', borderRadius: 20, padding: '48px 32px',
        maxWidth: 440, width: '90%', textAlign: 'center',
        boxShadow: '0 2px 12px rgba(0,0,0,0.08)',
      }}>
        {icon}
        <h1 style={{ fontSize: 26, fontWeight: 900, color: '#18181b', margin: '16px 0 10px', letterSpacing: '-0.5px' }}>
          {title}
        </h1>
        <p style={{ fontSize: 16, color: '#52525b', lineHeight: 1.6, margin: 0 }}>
          {message}
        </p>
      </div>
    </div>
  );
}
