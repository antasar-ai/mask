// A small lexicon for unit tests. The real lists live in packages/core/data and are loaded by the app.

import { Lexicon, type LexiconData } from './lexicon.ts';

export const TEST_LEXICON: LexiconData = {
  firstNames: [
    { n: 'Anna', g: 'f' }, { n: 'Max', g: 'm' }, { n: 'Rolf', g: 'm' }, { n: 'Sabine', g: 'f' }, { n: 'Jürgen', g: 'm' },
    { n: 'Mark', g: 'm' }, { n: 'Petra', g: 'f' }, { n: 'Thomas', g: 'm' }, { n: 'Julia', g: 'f' }, { n: 'Klaus', g: 'm' },
    { n: 'Ernst', g: 'm' }, { n: 'Stefan', g: 'm' }, { n: 'Katrin', g: 'f' }, { n: 'Michael', g: 'm' }, { n: 'Laura', g: 'f' },
  ],
  surnames: [
    { n: 'Müller' }, { n: 'Schmidt' }, { n: 'Zimmermann' }, { n: 'Koch', w: true }, { n: 'Fischer', w: true }, { n: 'Weber', w: true },
    { n: 'Becker', w: true }, { n: 'Hoffmann' }, { n: 'Wagner', w: true }, { n: 'Krause' }, { n: 'Lehmann' }, { n: 'Brandt' },
  ],
  dictionary: [
    'mark', 'koch', 'fischer', 'weber', 'becker', 'wagner', 'ernst', 'der', 'die', 'das', 'und', 'oder', 'bitte', 'projekt', 'status',
    'termin', 'budget', 'risiko', 'meilenstein', 'team', 'kunde', 'freigabe', 'hallo', 'viele', 'grüße', 'danke', 'gruß', 'logistik',
    'ticket', 'aufgabe', 'bericht', 'woche', 'montag', 'dienstag', 'mittwoch', 'donnerstag', 'freitag', 'sprint', 'release', 'go-live',
    'the', 'and', 'please', 'project', 'meeting', 'review', 'summary', 'update', 'next', 'steps', 'owner', 'risk', 'migration',
    'rollout', 'server', 'datenbank', 'schnittstelle', 'abnahme', 'test', 'tests', 'phase', 'plan', 'zeitplan', 'lieferung', 'neue',
    'neuer', 'alte', 'heute', 'morgen', 'gestern', 'einführung', 'leitung', 'gruppe', 'service', 'services', 'portal', 'systems',
  ],
  cities: ['Berlin', 'München', 'Hamburg', 'Wien', 'Zürich', 'Frankfurt', 'Köln', 'Stuttgart'],
  neverMask: ['Microsoft', 'SharePoint', 'Teams', 'Jira', 'Azure', 'Outlook', 'Excel', 'SAP', 'Confluence', 'Windows', 'Go-Live'],
  legalForms: ['GmbH', 'AG', 'SE', 'KG', 'GmbH & Co. KG', 'e.V.', 'Ltd.', 'Inc.', 'LLC', 'mbH'],
  industryWords: ['Logistik', 'Systems', 'Consulting', 'Software', 'Bau', 'Holding', 'Group', 'Services', 'Technik', 'Versicherung', 'Bank', 'Energie', 'IT', 'Solutions'],
  freemail: ['gmail.com', 'gmx.de', 'web.de', 'outlook.com', 'hotmail.com', 'yahoo.com', 't-online.de'],
  roleMailboxes: ['info', 'support', 'noreply', 'no-reply', 'service', 'kontakt', 'office', 'admin', 'helpdesk', 'pmo', 'team'],
  substitutes: {
    firstNames: {
      m: ['Jonas', 'Lukas', 'Felix', 'Paul', 'Elias', 'Noah', 'Leon', 'Finn', 'Tim', 'Ben'],
      f: ['Lea', 'Mia', 'Emma', 'Hanna', 'Lina', 'Clara', 'Ida', 'Nora', 'Greta', 'Ella'],
    },
    surnames: ['Tannhorn', 'Lindqvist', 'Moorbach', 'Felsberg', 'Quellmann', 'Eichhagen', 'Sommerfeld', 'Brückner', 'Kesselring', 'Ahrenholz', 'Wiesental', 'Grauwald'],
    orgWords: ['Corvana', 'Altrion', 'Belvanta', 'Norwick', 'Quintara', 'Selvio', 'Taurin', 'Veltaro'],
    streets: ['Lindenhof', 'Ahornweg', 'Birkenallee', 'Eschenring', 'Ulmenstraße'],
    codenames: ['Nordlicht', 'Granit', 'Kompass', 'Leuchtturm', 'Sextant'],
  },
};

export const testLexicon = () => new Lexicon(TEST_LEXICON);
