/**
 * Types for the terminal channel connector.
 *
 * Defines the config shape and WebSocket wire protocol messages.
 */

import type { Result } from '../../../core/types/result.js';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/** Channel config for the terminal connector (from talond.yaml). */
export interface TerminalConfig {
  /** WebSocket server port. */
  port: number;
  /** WebSocket server bind address (default: '127.0.0.1'). */
  host?: string;
  /** Shared secret token for client authentication. */
  token: string;
}

// ---------------------------------------------------------------------------
// Wire protocol — Client → Server
// ---------------------------------------------------------------------------

export interface AuthMessage {
  type: 'auth';
  token: string;
  clientId: string;
  /** Optional persona override — resolved server-side before `auth_ok`. */
  persona?: string;
}

export interface TextMessage {
  type: 'message';
  content: string;
}

export type ClientMessage = AuthMessage | TextMessage;

// ---------------------------------------------------------------------------
// Wire protocol — Server → Client
// ---------------------------------------------------------------------------

export interface AuthOkMessage {
  type: 'auth_ok';
  /** Persona the server bound this client to, when `--persona` was requested. */
  persona?: string;
}

/**
 * Decides a `--persona` request before `auth_ok` is sent. Returns the
 * confirmed persona name, or an error message for an `auth_error`.
 * The connector never writes to the database itself; the injected
 * resolver owns that.
 */
// Synchronous: the connector attaches its message listener immediately
export type TerminalPersonaResolver = (
  clientId: string,
  persona: string,
) => Result<string, string>;

export interface AuthErrorMessage {
  type: 'auth_error';
  reason: string;
}

export interface TypingMessage {
  type: 'typing';
}

export interface ResponseMessage {
  type: 'response';
  body: string;
}

export interface ErrorMessage {
  type: 'error';
  message: string;
}

export type ServerMessage =
  | AuthOkMessage
  | AuthErrorMessage
  | TypingMessage
  | ResponseMessage
  | ErrorMessage;
