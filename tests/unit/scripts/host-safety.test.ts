import { describe, expect, it } from 'vitest';
import {
  NATIVE_TOOLS_WITH_ROOTLESS_SCRIPTS_MESSAGE,
  NATIVE_TOOLS_WITH_SCRIPTS_MESSAGE,
  nativeToolsWithScriptsWarning,
} from '../../../src/scripts/host-safety.js';

const scripts = { enabled: true, dockerSocket: '/var/run/docker.sock' };

describe('nativeToolsWithScriptsWarning', () => {
  it('lists the personas with nativeTools: true when scripts are enabled', () => {
    const result = nativeToolsWithScriptsWarning({
      scripts,
      personas: [
        { name: 'a', nativeTools: true },
        { name: 'b', nativeTools: false },
        { name: 'c' },
        { name: 'd', nativeTools: true },
      ],
    });
    expect(result).toEqual({
      personas: ['a', 'd'],
      dockerSocket: '/var/run/docker.sock',
      message: expect.stringContaining('these personas have nativeTools: true: a, d.'),
    });
    expect(NATIVE_TOOLS_WITH_SCRIPTS_MESSAGE).toContain('rootful Docker socket is root');
  });

  it('names root only when the daemon is not known to be rootless', () => {
    const personas = [{ name: 'a', nativeTools: true }];
    const rootless = nativeToolsWithScriptsWarning({ scripts, personas }, 'rootless');
    expect(rootless?.message).toContain(NATIVE_TOOLS_WITH_ROOTLESS_SCRIPTS_MESSAGE);
    expect(rootless?.message).not.toContain('root on the host');
    for (const mode of ['rootful', 'unknown'] as const) {
      expect(nativeToolsWithScriptsWarning({ scripts, personas }, mode)?.message).toContain(
        NATIVE_TOOLS_WITH_SCRIPTS_MESSAGE,
      );
    }
    expect(nativeToolsWithScriptsWarning({ scripts, personas })?.message).toContain(
      NATIVE_TOOLS_WITH_SCRIPTS_MESSAGE,
    );
  });

  it('returns null when scripts are off or missing', () => {
    const personas = [{ name: 'a', nativeTools: true }];
    expect(nativeToolsWithScriptsWarning({ scripts: undefined, personas })).toBeNull();
    expect(
      nativeToolsWithScriptsWarning({ scripts: { ...scripts, enabled: false }, personas }),
    ).toBeNull();
  });

  it('returns null when no persona has nativeTools: true', () => {
    expect(
      nativeToolsWithScriptsWarning({ scripts, personas: [{ name: 'a', nativeTools: false }] }),
    ).toBeNull();
  });
});
