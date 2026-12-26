/** Error when `--persona` is used without `--client-id`: a generated
 * client-id would leave a permanent dead binding behind. */
export function personaClientIdError(
  persona: string | undefined,
  clientId: string | undefined,
): string | null {
  return persona && !clientId
    ? `--persona ${persona} requires --client-id <id> (a generated client-id would leave a permanent binding).`
    : null;
}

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
