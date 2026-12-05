/** A valid Dutch spec.md, shared by the script tests. */
export const SPEC = [
  'Wat: meldt mails die actie van mij vragen (antwoorden, betalen, beslissen, bevestigen).',
  'Waar: Gmail en me@example.com (inbox). Melding in deze chat.',
  'Wanneer: elke ochtend om 8:00, en als ik erom vraag.',
  'Wat niet: geen spam, geen kpnmail, markeert niets als gelezen, beantwoordt niets.',
  'Stappen:',
  '1. Haal de mails van de laatste 24 uur op.',
  '2. Laat het beslismodel per mail oordelen: vraagt dit actie?',
  '3. Toon twijfelgevallen apart.',
  '4. Niets gevonden? Dan stuur ik niets.',
].join('\n');
