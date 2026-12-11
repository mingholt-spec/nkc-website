import { db } from '@/lib/firebase-admin';
import { getServerLanguage } from '@/lib/server-language';
import { getT } from '@/lib/translations';
import CancelForm, { type DayInfo } from './CancelForm';

export const dynamic = 'force-dynamic';

interface Props {
  searchParams: Promise<{ token?: string; lang?: string }>;
}

/**
 * B114: självbetjänings-avregistrering — en engångslänk i bekräftelsemejlet
 * (sendRegistrationReceivedEmail i bjj-premium/api/campaigns.ts och denna
 * repos app/api/event/register/route.ts).
 *
 * B129 (2026-12-11): avbokningssystemet byggt om från grunden. Länken slår
 * nu upp cancelLinks/{token} → {leadId, eventId} för att hitta den
 * SPECIFIKA eventHistory-posten (= specifika registreringen) den gäller,
 * istället för leadens delade, ständigt överskrivna cancelToken-fält. Det
 * gör att en avbokningslänk fortsätter fungera korrekt för DET event den
 * gäller, oavsett hur många ANDRA event personen anmält sig till sen
 * (grundorsaken till B128 — 9 av 23 riktiga Yogui-anmälningar gick inte
 * att nå med en ny länk). Denna sida gör bara GET-tidsuppslaget — själva
 * avbokningen sker via ett explicit klick som kör actions.ts.
 */
export default async function AvbokaPage({ searchParams }: Props) {
  const [{ token, lang: langParam }, cookieLang] = await Promise.all([searchParams, getServerLanguage()]);
  const lang = langParam === 'en' ? 'en' : cookieLang;
  const t = getT('avboka', lang);

  let title = '';
  let message = '';
  let success = false;
  let cancelForm: { token: string; campaignName: string; days: DayInfo[] } | null = null;

  if (!token) {
    title = t.invalidLinkTitle;
    message = t.invalidLinkMessage;
  } else if (!db) {
    title = t.serverErrorTitle;
    message = t.serverErrorMessage;
  } else {
    try {
      const linkSnap = await db.collection('cancelLinks').doc(token).get();
      if (!linkSnap.exists) {
        title = t.linkExpiredTitle;
        message = t.linkExpiredMessage;
      } else {
        const { leadId, eventId } = linkSnap.data() as { leadId: string; eventId: string };
        const leadSnap = await db.collection('leads').doc(leadId).get();

        if (!leadSnap.exists) {
          title = t.linkExpiredTitle;
          message = t.linkExpiredMessage;
        } else {
          const lead = leadSnap.data()!;
          const firstName: string = lead.firstName || '';
          const history: Array<{ id: string; name?: string; attendingDays?: string; waitlistedDays?: string; status?: string }> = lead.eventHistory || [];
          const entry = history.find((e) => e.id === eventId);

          if (!entry) {
            title = t.linkExpiredTitle;
            message = t.linkExpiredMessage;
          } else {
            const campaignName = entry.name || t.eventFallback;

            if (entry.status === 'cancelled') {
              // Defensivt — kan i teorin inträffa om admin redan avbokat
              // registreringen manuellt innan personen hinner klicka sin
              // egen länk.
              title = t.alreadyCancelledTitle;
              message = t.alreadyCancelledMessage(firstName, campaignName);
              success = true;
            } else {
              const attendingDays: string[] = (entry.attendingDays || '').split(',').filter(Boolean);
              const waitlistedSet = new Set<string>((entry.waitlistedDays || '').split(',').filter(Boolean));
              const days: DayInfo[] = attendingDays
                .slice()
                .sort()
                .map((date) => ({ date, waitlisted: waitlistedSet.has(date) }));

              cancelForm = { token, campaignName, days };
            }
          }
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
        {cancelForm ? (
          <CancelForm token={cancelForm.token} lang={lang} campaignName={cancelForm.campaignName} days={cancelForm.days} />
        ) : (
          <>
            {icon}
            <h1 style={{ fontSize: 26, fontWeight: 900, color: '#18181b', margin: '16px 0 10px', letterSpacing: '-0.5px' }}>
              {title}
            </h1>
            <p style={{ fontSize: 16, color: '#52525b', lineHeight: 1.6, margin: 0 }}>
              {message}
            </p>
          </>
        )}
      </div>
    </div>
  );
}
