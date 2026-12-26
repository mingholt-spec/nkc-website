/**
 * Dags-gruppering för det publika Schema-blocket. Ren funktion, inga
 * React-/Firestore-beroenden. Speglas i bjj-premium/utils/scheduleGrouping.ts
 * (admin-portalens förhandsvisning, där testerna finns): ändra alltid båda.
 */

/** Måndag-först-index (0=Mån..6=Sön), inte JS Date.getDay()'s söndag-först. */
export function dayIndexMondayFirst(dateStr: string): number {
  const jsDay = new Date(`${dateStr}T00:00:00`).getDay(); // 0=Sön..6=Lör
  return (jsDay + 6) % 7;
}

/**
 * Grupperar kommande pass per DATUM, närmaste dag först (B148). Fönstret
 * räknas från idag, inte från veckans måndag, så en fast måndag-till-söndag-
 * ordning visade nästa veckas måndag före dagens pass. Gruppering per datum
 * (inte veckodag) gör också att två olika veckors lördagar aldrig hamnar i
 * samma ruta när fönstret är 14 dagar.
 *
 * `dayLabels` är veckodagsnamnen på rätt språk, med måndag först.
 */
export function groupByDate<T extends { date: string; time: string }>(
  classes: T[],
  dayLabels: readonly string[],
): { day: string; date: string; classes: T[] }[] {
  const byDate = new Map<string, T[]>();
  for (const c of classes) {
    if (!c.date) continue;
    byDate.set(c.date, [...(byDate.get(c.date) ?? []), c]);
  }
  return [...byDate.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, dayClasses]) => ({
      day: dayLabels[dayIndexMondayFirst(date)],
      date,
      classes: dayClasses.sort((a, b) => a.time.localeCompare(b.time)),
    }));
}
