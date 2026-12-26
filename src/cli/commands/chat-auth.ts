/** Lines to print on `auth_ok`: the server-confirmed persona only. */

export function authOkLines(
  msg: { type: string; persona?: string },
  requestedPersona: string | undefined,
): string[] {
  if (msg.persona) {
    return [`Persona: ${msg.persona}`];
  }
  if (requestedPersona) {
    return [
      `Warning: server did not confirm persona "${requestedPersona}" ` +
      '(older server?); the channel default may answer.',
    ];
  }
  return [];
}
