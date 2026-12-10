'use client';

import { useActionState, useState } from 'react';
import { cancelRegistrationDays, type CancelResult } from './actions';
import { getT } from '@/lib/translations';
import type { Lang } from '@/lib/language-context';

export interface DayInfo {
  date: string;
  waitlisted: boolean;
}

interface Props {
  token: string;
  lang: Lang;
  campaignName: string;
  days: DayInfo[];
}

function formatDay(date: string, lang: Lang): string {
  return new Date(`${date}T00:00:00`).toLocaleDateString(lang === 'en' ? 'en-GB' : 'sv-SE', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  });
}

const SuccessIcon = () => (
  <svg style={{ width: 56, height: 56, color: '#64748b' }} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
    <path strokeLinecap="round" strokeLinejoin="round" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
  </svg>
);

const ErrorIcon = () => (
  <svg style={{ width: 56, height: 56, color: '#ef4444' }} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
    <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
  </svg>
);

/**
 * B127: interaktiv avboka-vy. Ersätter den tidigare GET-baserade
 * omedelbara avbokningen i page.tsx — avbokning sker nu bara via ett
 * explicit klick som kör en Server Action (actions.ts), vilket också
 * stoppar att en e-postklients länk-förhandsgranskning/skanner råkar
 * trigga en avbokning av misstag.
 */
export default function CancelForm({ token, lang, campaignName, days }: Props) {
  const t = getT('avboka', lang);
  const [selectedDays, setSelectedDays] = useState<string[]>([]);
  const [localError, setLocalError] = useState('');

  const [result, dispatch, isPending] = useActionState(
    async (_prev: CancelResult | null, daysToCancel: string[]) => cancelRegistrationDays(token, lang, daysToCancel),
    null as CancelResult | null,
  );

  if (result) {
    return (
      <>
        {result.success ? <SuccessIcon /> : <ErrorIcon />}
        <h1 style={{ fontSize: 26, fontWeight: 900, color: '#18181b', margin: '16px 0 10px', letterSpacing: '-0.5px' }}>
          {result.title}
        </h1>
        <p style={{ fontSize: 16, color: '#52525b', lineHeight: 1.6, margin: 0 }}>{result.message}</p>
      </>
    );
  }

  const toggleDay = (date: string) => {
    setLocalError('');
    setSelectedDays((prev) => (prev.includes(date) ? prev.filter((d) => d !== date) : [...prev, date]));
  };

  const submitSelected = () => {
    if (selectedDays.length === 0) {
      setLocalError(t.noDaysSelectedError);
      return;
    }
    dispatch(selectedDays);
  };

  const isMultiDay = days.length > 1;

  return (
    <>
      <h1 style={{ fontSize: 24, fontWeight: 900, color: '#18181b', margin: '0 0 16px', letterSpacing: '-0.5px' }}>
        {t.pageTitle(campaignName)}
      </h1>

      {isMultiDay ? (
        <>
          <p style={{ fontSize: 15, color: '#52525b', lineHeight: 1.6, margin: '0 0 16px' }}>{t.chooseDaysHint}</p>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 20, textAlign: 'left' }}>
            {days.map((d) => (
              <label
                key={d.date}
                style={{
                  display: 'flex', alignItems: 'center', gap: 10, padding: '10px 14px',
                  border: '1px solid #e4e4e7', borderRadius: 10, cursor: 'pointer', fontSize: 15,
                }}
              >
                <input type="checkbox" checked={selectedDays.includes(d.date)} onChange={() => toggleDay(d.date)} disabled={isPending} />
                <span>
                  {formatDay(d.date, lang)}{' '}
                  <span style={{ color: d.waitlisted ? '#d97706' : '#71717a', fontSize: 13 }}>
                    {d.waitlisted ? t.dayWaitlistedSuffix : t.dayConfirmedSuffix}
                  </span>
                </span>
              </label>
            ))}
          </div>
          {localError && <p style={{ color: '#ef4444', fontSize: 14, margin: '0 0 16px' }}>{localError}</p>}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <button
              type="button"
              onClick={submitSelected}
              disabled={isPending}
              style={{
                background: '#18181b', color: '#fff', border: 'none', borderRadius: 10,
                padding: '12px 20px', fontSize: 15, fontWeight: 700, cursor: 'pointer', opacity: isPending ? 0.6 : 1,
              }}
            >
              {isPending ? t.cancelling : t.cancelSelectedBtn}
            </button>
            <button
              type="button"
              onClick={() => dispatch([])}
              disabled={isPending}
              style={{
                background: 'transparent', color: '#ef4444', border: '1px solid #fecaca', borderRadius: 10,
                padding: '12px 20px', fontSize: 15, fontWeight: 700, cursor: 'pointer', opacity: isPending ? 0.6 : 1,
              }}
            >
              {isPending ? t.cancelling : t.cancelAllBtn}
            </button>
          </div>
        </>
      ) : (
        <>
          <p style={{ fontSize: 16, color: '#52525b', lineHeight: 1.6, margin: '0 0 24px' }}>
            {t.singleConfirmMessage(campaignName)}
          </p>
          <button
            type="button"
            onClick={() => dispatch([])}
            disabled={isPending}
            style={{
              background: '#ef4444', color: '#fff', border: 'none', borderRadius: 10,
              padding: '12px 24px', fontSize: 15, fontWeight: 700, cursor: 'pointer', opacity: isPending ? 0.6 : 1,
            }}
          >
            {isPending ? t.cancelling : t.confirmBtn}
          </button>
        </>
      )}
    </>
  );
}
