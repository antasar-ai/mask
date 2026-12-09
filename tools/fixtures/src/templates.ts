// Sentence and block templates for German and English project text. Each returns a marker string for Ctx.t/spans.

import type { Person } from './cast.ts';
import type { Ctx } from './text.ts';

type T = (c: Ctx) => string;

// ---------- status sentences with personal data ----------

const STATUS_DE: T[] = [
  (c) => `${c.p('full')} eskaliert an ${c.p('title')}, weil die ${c.keep('Schnittstelle')} zu ${c.org('short')} noch nicht freigegeben ist.`,
  (c) => `Rückmeldung von ${c.p('last')} steht noch aus; ${c.p('first')} fragt bis ${c.date()} nach.`,
  (c) => `${c.p('genitive')} Team übernimmt die Datenmigration für ${c.code()}.`,
  (c) => `Laut ${c.p('salutation')} ist der Meilenstein „Go-Live Welle 2“ gefährdet.`,
  (c) => {
    const p = c.who();
    return `Die Abnahme durch ${c.org('full')} ist für den ${c.date()} geplant (Ansprechpartner: ${c.p('full', p)}, Tel. ${c.phone(p)}).`;
  },
  (c) => `${c.p('upper')} hat das Risiko ${c.ticket()} auf „hoch“ gesetzt.`,
  (c) => `Budgetabweichung von ${c.amount()} – ${c.p()} klärt das mit dem Controlling.`,
  (c) => `Der Lenkungskreis hat beschlossen, dass ${c.p('full')} die Projektleitung von ${c.p('full')} übernimmt.`,
  (c) => `${c.p('translit')} und ${c.p()} haben den Cutover-Plan in ${c.vendor()} abgestimmt.`,
  (c) => `Offene Punkte aus dem Workshop in ${c.city()}: Berechtigungskonzept (${c.p('initials')}), Testdaten (${c.p('initials')}).`,
  (c) => `Ich habe heute mit ${c.p('first')} telefoniert, die Freigabe kommt voraussichtlich in KW ${c.week()}.`,
  (c) => `${c.org('short')} liefert die Schnittstellenbeschreibung erst in KW ${c.week()}, ${c.p('last')} ist informiert.`,
  (c) => `Vertretung während des Urlaubs: ${c.p('last-first')}.`,
  (c) => `kurze info von ${c.p('lower')}: der export aus ${c.vendor()} läuft wieder.`,
  (c) => `${c.p('full')} (${c.org('short')}) übernimmt ab ${c.date()} das Testmanagement.`,
  (c) => {
    const p = c.who();
    return `Bei Rückfragen bitte direkt an ${c.p('full', p)} wenden: ${c.email(p)} oder ${c.phone(p)}.`;
  },
  (c) => `Die Konfiguration in ${c.vendor()} wurde von ${c.username()} angepasst (siehe ${c.ticket()}).`,
  (c) => `Die Rechnung von ${c.org('full')} geht an ${c.address('line')}; Zahlung auf ${c.iban()}.`,
  (c) => `${c.p('salutation')} bittet darum, ${c.email()} in den Verteiler für ${c.code()} aufzunehmen.`,
  (c) => `Nach Rücksprache mit ${c.p()} und ${c.p()} verschiebt sich der Rollout um zwei Wochen.`,
  (c) => `${c.p('genitive')} Vorschlag zum Berechtigungskonzept wurde vom Fachbereich angenommen.`,
  (c) => `Für ${c.code()} fehlen noch zwei Entwickler; ${c.p('full')} prüft Unterstützung durch ${c.org('full')}.`,
  (c) => `Neue Lieferadresse für die Hardware: ${c.address('line')}, z. Hd. ${c.p('salutation')}.`,
  (c) => `${c.p('first')} hat die Testfälle in ${c.vendor()} aktualisiert, ${c.p('first')} reviewt sie bis ${c.date()}.`,
  (c) => `Die Personalnummer von ${c.p('full')} lautet ${c.staffId()}, bitte im Zeiterfassungssystem nachtragen.`,
];

const STATUS_EN: T[] = [
  (c) => `${c.p('full')} escalated the interface issue to ${c.p('title')} because ${c.org('short')} has not signed off yet.`,
  (c) => `Still waiting for feedback from ${c.p('last')}; ${c.p('first')} will follow up by ${c.date()}.`,
  (c) => `${c.p('genitive')} team takes over the data migration for ${c.code()}.`,
  (c) => `According to ${c.p('salutation')}, the Go-Live milestone for wave 2 is at risk.`,
  (c) => {
    const p = c.who();
    return `Acceptance by ${c.org('full')} is planned for ${c.date()} (contact: ${c.p('full', p)}, phone ${c.phone(p)}).`;
  },
  (c) => `${c.p('upper')} raised risk ${c.ticket()} to high.`,
  (c) => `Budget variance of ${c.amount()} – ${c.p()} is aligning with Controlling.`,
  (c) => `The Steering Committee decided that ${c.p('full')} takes over from ${c.p('full')} as project lead.`,
  (c) => `${c.p('translit')} and ${c.p()} agreed the cutover plan in ${c.vendor()}.`,
  (c) => `Open items from the workshop in ${c.city()}: authorisation concept (${c.p('initials')}), test data (${c.p('initials')}).`,
  (c) => `I spoke to ${c.p('first')} today; approval is expected in week ${c.week()}.`,
  (c) => `${c.org('short')} will deliver the interface spec in week ${c.week()}; ${c.p('last')} is aware.`,
  (c) => `Holiday cover: ${c.p('last-first')}.`,
  (c) => `quick note from ${c.p('lower')}: the ${c.vendor()} export works again.`,
  (c) => {
    const p = c.who();
    return `For questions please contact ${c.p('full', p)} directly at ${c.email(p)} or ${c.phone(p)}.`;
  },
  (c) => `The ${c.vendor()} configuration was changed by ${c.username()} (see ${c.ticket()}).`,
  (c) => `Invoices from ${c.org('full')} go to ${c.address('line')}; payment to ${c.iban()}.`,
  (c) => `${c.p('full')} (${c.org('short')}) owns test management from ${c.date()}.`,
  (c) => `After talking to ${c.p()} and ${c.p()} we are moving the rollout by two weeks.`,
  (c) => `${c.code()} still needs two developers; ${c.p('full')} is checking whether ${c.org('full')} can help.`,
];

// ---------- sentences without personal data (keep checks and negatives for the eval set) ----------

const PLAIN_DE: T[] = [
  (c) => `Die Abnahme der Schnittstelle ist für den ${c.date()} geplant.`,
  (c) => `Ticket ${c.ticket()} steht in ${c.vendor()} auf „In Arbeit“.`,
  () => `Der Rollout der Welle 2 verschiebt sich um zwei Wochen.`,
  () => `Die Testumgebung ist wieder verfügbar, der Datenbank-Refresh ist abgeschlossen.`,
  (c) => `Budget: ${c.amount()} verbraucht, Prognose im Plan.`,
  (c) => `Der Lenkungskreis tagt am ${c.date()} in ${c.city()}.`,
  () => `Das Lastenheft wurde in Version 1.3 freigegeben.`,
  (c) => `Für das Arbeitspaket Datenmigration sind noch ${c.rng.int(3, 40)} Personentage offen.`,
  () => `Weiterhin offen: Berechtigungskonzept und Testdaten für die Integrationstests.`,
  (c) => `Die Performance-Tests in ${c.vendor()} laufen stabil, keine neuen Risiken.`,
  () => `Change Request 14 wurde abgelehnt, weil der Nutzen nicht belegt ist.`,
  (c) => `Hypercare endet am ${c.date()}.`,
  () => `Die Schulungen für den Fachbereich sind zu 80 % abgeschlossen.`,
  () => `Wir brauchen eine Entscheidung zum Datenschutzkonzept bis Ende des Monats.`,
];

const PLAIN_EN: T[] = [
  (c) => `Acceptance of the interface is planned for ${c.date()}.`,
  (c) => `Ticket ${c.ticket()} is In Progress in ${c.vendor()}.`,
  () => `The wave 2 rollout moves by two weeks.`,
  () => `The test environment is back up, the database refresh is complete.`,
  (c) => `Budget: ${c.amount()} spent, forecast on plan.`,
  (c) => `The Steering Committee meets on ${c.date()} in ${c.city()}.`,
  () => `Change Request 14 was rejected because the benefit is not proven.`,
  (c) => `Hypercare ends on ${c.date()}.`,
  () => `Training for the business users is 80% complete.`,
  (c) => `Performance tests in ${c.vendor()} are stable, no new risks.`,
  () => `We need a decision on the data protection concept by the end of the month.`,
  () => `The Backlog was groomed and the Sprint Review moved to Thursday.`,
];

export function statusSentence(c: Ctx): string {
  return c.rng.pick(c.de ? STATUS_DE : STATUS_EN)(c);
}

export function plainSentence(c: Ctx): string {
  return c.rng.pick(c.de ? PLAIN_DE : PLAIN_EN)(c);
}

/** A paragraph of 2–4 sentences, mostly with personal data. */
export function statusParagraph(c: Ctx, n?: number): string {
  const k = n ?? c.rng.int(2, 4);
  const out: string[] = [];
  for (let i = 0; i < k; i++) out.push(c.rng.chance(0.7) ? statusSentence(c) : plainSentence(c));
  return out.join(' ');
}

// ---------- mail pieces ----------

export function salutation(c: Ctx, to: Person): string {
  const r = c.rng.next();
  if (c.de) {
    if (r < 0.45) return `Hallo ${c.p('first', to)},`;
    if (r < 0.75) return `${to.gender === 'f' ? 'Sehr geehrte' : 'Sehr geehrter'} ${c.p('salutation', to)},`;
    if (r < 0.9) return `Liebe${to.gender === 'f' ? '' : 'r'} ${c.p('first', to)},`;
    return `Hallo zusammen,`;
  }
  if (r < 0.55) return `Hi ${c.p('first', to)},`;
  if (r < 0.85) return `Dear ${c.p('salutation', to)},`;
  return `Hello all,`;
}

/** Signature block, returned as marker string with newlines. */
export function signature(c: Ctx, from: Person, rich = true): string {
  const greet = c.de ? c.rng.pick(['Viele Grüße', 'Beste Grüße', 'Mit freundlichen Grüßen', 'VG']) : c.rng.pick(['Best regards', 'Kind regards', 'Thanks', 'Cheers']);
  const lines = [greet, c.rng.chance(0.15) ? c.p('first', from) : c.p('full', from)];
  if (rich) {
    lines.push(`${c.l(c.rng.pick(['Projektleiter', 'Teilprojektleitung Finanzen', 'Senior Consultant', 'PMO']), c.rng.pick(['Project Manager', 'Senior Consultant', 'PMO Lead', 'Solution Architect']))} | ${c.orgOf(from)}`);
    lines.push(`${c.l('Tel.', 'Phone')} ${c.phone(from)}`);
    if (c.rng.chance(0.5)) lines.push(`${c.l('Mobil', 'Mobile')} ${c.phone(from, 2)}`);
    lines.push(c.email(from));
    if (c.rng.chance(0.4)) {
      const a = c.cast.addresses.find((x) => x.id === c.cast.orgAddress.get(from.org));
      if (a) lines.push(c.address('line', a));
    }
  }
  return lines.join('\n');
}

export function mailBody(c: Ctx, to: Person): string {
  const parts = [statusParagraph(c, c.rng.int(1, 3))];
  if (c.rng.chance(0.5)) parts.push(statusParagraph(c, c.rng.int(1, 2)));
  if (c.rng.chance(0.4)) parts.push(c.de ? `Kannst du bitte bis ${c.date()} Rückmeldung geben, ${c.p('first', to)}?` : `Could you get back to me by ${c.date()}, ${c.p('first', to)}?`);
  return parts.join('\n\n');
}

// ---------- Jira / Azure DevOps ----------

const SUMMARY_DE: T[] = [
  (c) => `Schnittstelle ${c.vendor()} – Fehler beim Import der Kostenstellen`,
  () => `Berechtigungskonzept für Rolle Einkauf ergänzen`,
  (c) => `Datenmigration Kundenstamm ${c.code()}`,
  (c) => `Testfall ${c.ticket()} schlägt in QA fehl`,
  () => `Performance Reporting Monatsabschluss`,
  (c) => `Abstimmung mit ${c.org('short')} zur Schnittstellenbeschreibung`,
  (c) => `Zugang für ${c.p('full')} einrichten`,
];
const SUMMARY_EN: T[] = [
  (c) => `${c.vendor()} interface – cost centre import fails`,
  () => `Extend role concept for procurement`,
  (c) => `Customer master data migration ${c.code()}`,
  (c) => `Test case ${c.ticket()} fails in QA`,
  (c) => `Align interface spec with ${c.org('short')}`,
  (c) => `Set up access for ${c.p('full')}`,
];

export function issueSummary(c: Ctx): string {
  return c.rng.pick(c.de ? SUMMARY_DE : SUMMARY_EN)(c);
}

/** A Jira Cloud account ID, planted as type id (resolve it with c.t). */
export function accountId(c: Ctx): string {
  return c.id('', `${c.rng.hex(6)}:${c.rng.hex(8)}-${c.rng.hex(4)}-${c.rng.hex(4)}-${c.rng.hex(4)}-${c.rng.hex(12)}`);
}

/** An Azure DevOps identity GUID, planted as type id. */
export function guid(c: Ctx, rng = c.rng): string {
  return c.id('', `${rng.hex(8)}-${rng.hex(4)}-${rng.hex(4)}-${rng.hex(4)}-${rng.hex(12)}`);
}

/** An Azure DevOps @mention as the web UI stores it in HTML fields. */
export function adoMention(c: Ctx, p: Person, rng = c.rng): string {
  return `<a href="#" data-vss-mention="version:2.0,${guid(c, rng)}">@${c.p('full', p)}</a>`;
}

export function jiraComment(c: Ctx, mention: Person): string {
  const acc = accountId(c);
  const r = c.rng.next();
  if (c.de) {
    if (r < 0.3) return `[~accountid:${acc}] kannst du bitte prüfen, ob ${c.p('full')} Zugriff hat? Danke, ${c.p('first')}`;
    if (r < 0.55) return `Laut ${c.p('salutation')} ist das ein Duplikat von ${c.ticket()}. ${c.p('first', mention)}, bitte schließen.`;
    if (r < 0.75) return `Rückmeldung von ${c.p('last')}: Fix ist auf QA deployed. @${c.username(mention)} bitte testen.`;
    return `${c.p('lower')} hat den Workaround dokumentiert. Bei Fragen ${c.email()} anschreiben.`;
  }
  if (r < 0.3) return `[~accountid:${acc}] can you check whether ${c.p('full')} has access? Thanks, ${c.p('first')}`;
  if (r < 0.55) return `According to ${c.p('salutation')} this duplicates ${c.ticket()}. ${c.p('first', mention)}, please close.`;
  if (r < 0.75) return `Feedback from ${c.p('last')}: fix deployed to QA. @${c.username(mention)} please test.`;
  return `${c.p('lower')} documented the workaround. Questions to ${c.email()}.`;
}

export function issueDescription(c: Ctx): string {
  return [statusSentence(c), plainSentence(c), c.rng.chance(0.5) ? statusSentence(c) : ''].filter(Boolean).join(' ');
}

// ---------- minutes ----------

export function actionItem(c: Ctx, owner: Person): string {
  const task = c.de
    ? c.rng.pick(['Testdaten bereitstellen', 'Berechtigungskonzept überarbeiten', 'Termin mit dem Fachbereich abstimmen', 'Angebot einholen', 'Risiko bewerten'])
    : c.rng.pick(['Provide test data', 'Rework role concept', 'Schedule session with business', 'Request a quote', 'Assess risk']);
  const r = c.rng.next();
  if (r < 0.35) return `- [ ] ${c.p('mention', owner)}: ${task} ${c.l('bis', 'by')} ${c.date()}`;
  if (r < 0.65) return `- ${c.p('initials', owner)}: ${task} (${c.date()})`;
  if (r < 0.85) return `- ${task} – ${c.l('verantwortlich', 'owner')}: ${c.p('full', owner)}`;
  return `- ${task} → ${c.p('last', owner)}`;
}
