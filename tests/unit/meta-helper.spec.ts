/**
 * Unit Tests: build identity helpers
 *
 * Verifies that the commit SHA is resolved from the environment with a defined
 * `'unknown'` fallback, and that `getBuildInfo` assembles commit/version/env.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  composeVersion,
  DEFAULT_BUILD_ENV,
  DEFAULT_COMMIT_ENV,
  getBuild,
  getBuildInfo,
  getCommit,
  getVersion,
  UNKNOWN_COMMIT,
} from '../../src/core/common/helpers/meta.helper';

describe('meta.helper', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    delete process.env[DEFAULT_COMMIT_ENV];
    delete process.env[DEFAULT_BUILD_ENV];
    delete process.env.CUSTOM_COMMIT;
    delete process.env.CUSTOM_BUILD;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  describe('getCommit', () => {
    it('reads the commit from the default env var', () => {
      process.env[DEFAULT_COMMIT_ENV] = 'abc1234';
      expect(getCommit()).toBe('abc1234');
    });

    it('reads the commit from a custom env var', () => {
      process.env.CUSTOM_COMMIT = 'def5678';
      expect(getCommit('CUSTOM_COMMIT')).toBe('def5678');
    });

    it('falls back to "unknown" when the env var is unset', () => {
      expect(getCommit()).toBe(UNKNOWN_COMMIT);
      expect(getCommit()).toBe('unknown');
    });

    it('falls back to "unknown" when the env var is empty', () => {
      process.env[DEFAULT_COMMIT_ENV] = '';
      expect(getCommit()).toBe(UNKNOWN_COMMIT);
    });
  });

  describe('getBuildInfo', () => {
    it('assembles commit, version and env', () => {
      process.env[DEFAULT_COMMIT_ENV] = 'abc1234';
      expect(getBuildInfo({ env: 'production', version: '1.2.3' })).toEqual({
        commit: 'abc1234',
        env: 'production',
        version: '1.2.3',
      });
    });

    it('falls back to the package.json version and leaves env undefined', () => {
      const info = getBuildInfo();
      expect(info.commit).toBe(UNKNOWN_COMMIT);
      expect(info.env).toBeUndefined();
      // Reads this repo's package.json version (a real semver), never the "unknown" placeholder.
      expect(info.version).toBe(getVersion());
      expect(info.version).toMatch(/^\d+\.\d+\.\d+/);
    });
  });

  describe('getBuild', () => {
    it('reads the build number from the default env var', () => {
      process.env[DEFAULT_BUILD_ENV] = '1875';
      expect(getBuild()).toBe('1875');
    });

    it('reads the build number from a custom env var', () => {
      process.env.CUSTOM_BUILD = '42';
      expect(getBuild('CUSTOM_BUILD')).toBe('42');
    });

    it('is undefined when unset, empty or not a plain number', () => {
      expect(getBuild()).toBeUndefined();
      process.env[DEFAULT_BUILD_ENV] = '';
      expect(getBuild()).toBeUndefined();
      process.env[DEFAULT_BUILD_ENV] = '12a';
      expect(getBuild()).toBeUndefined();
    });
  });

  describe('composeVersion', () => {
    it('puts the build number in the patch position', () => {
      expect(composeVersion('1.32.0', '1875')).toBe('1.32.1875');
      expect(composeVersion('1.32.3', '1875')).toBe('1.32.1875');
    });

    it('keeps the version without a usable build number', () => {
      expect(composeVersion('1.32.0')).toBe('1.32.0');
      expect(composeVersion('1.32.0', '')).toBe('1.32.0');
      expect(composeVersion('1.32.0', 'abc')).toBe('1.32.0');
    });

    it('keeps a version that is not <major>.<minor>', () => {
      expect(composeVersion(UNKNOWN_COMMIT, '1875')).toBe(UNKNOWN_COMMIT);
    });
  });

  describe('getBuildInfo with a build number', () => {
    it('reports the build and composes the version', () => {
      process.env[DEFAULT_COMMIT_ENV] = 'abc1234';
      process.env[DEFAULT_BUILD_ENV] = '1875';
      expect(getBuildInfo({ env: 'production', version: '1.32.0' })).toEqual({
        build: '1875',
        commit: 'abc1234',
        env: 'production',
        version: '1.32.1875',
      });
    });

    it('omits the build without one', () => {
      expect(getBuildInfo({ version: '1.32.0' })).not.toHaveProperty('build');
    });
  });

  describe('getVersion', () => {
    it('resolves the semantic version from package.json (cached)', () => {
      expect(getVersion()).toMatch(/^\d+\.\d+\.\d+/);
      expect(getVersion()).toBe(getVersion());
    });
  });
});
