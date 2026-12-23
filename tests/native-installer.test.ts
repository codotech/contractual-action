import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { selectNativeAsset, verifyChecksum } from '../src/runtime/installer.js';

describe('native release selection', () => {
  it.each([
    ['linux', 'x64', 'linux_amd64.tar.gz', 'contractual'],
    ['linux', 'arm64', 'linux_arm64.tar.gz', 'contractual'],
    ['darwin', 'x64', 'darwin_amd64.tar.gz', 'contractual'],
    ['darwin', 'arm64', 'darwin_arm64.tar.gz', 'contractual'],
    ['win32', 'x64', 'windows_amd64.zip', 'contractual.exe'],
    ['win32', 'arm64', 'windows_arm64.zip', 'contractual.exe'],
  ] as const)('selects %s %s', (platform, arch, suffix, executable) => {
    expect(selectNativeAsset('1.2.3-beta.4', platform, arch)).toEqual({
      archive: `contractual_1.2.3-beta.4_${suffix}`, executable,
    });
  });

  it.each(['latest', 'beta', 'v1.2.3', '1.2', '^1.2.3', '01.2.3', '1.2.3-beta.04', '../1.2.3'])('rejects nonexact version %s', version => {
    expect(() => selectNativeAsset(version)).toThrow('exact release version');
  });

  it('rejects unsupported runner targets', () => {
    expect(() => selectNativeAsset('1.2.3', 'freebsd', 'x64')).toThrow('Unsupported native CLI platform');
    expect(() => selectNativeAsset('1.2.3', 'linux', 'ia32')).toThrow('Unsupported native CLI architecture');
  });
});

describe('release checksum', () => {
  it('requires one matching digest for the exact asset', () => {
    const dir = mkdtempSync(join(tmpdir(), 'contractual-checksum-'));
    try {
      const asset = 'contractual_1.2.3_linux_amd64.tar.gz';
      const path = join(dir, asset);
      const content = 'candidate archive bytes';
      writeFileSync(path, content);
      const hash = createHash('sha256').update(content).digest('hex');
      expect(() => verifyChecksum(path, asset, `${hash}  different\n${hash} *${asset}\r\n`)).not.toThrow();
      expect(() => verifyChecksum(path, asset, `${hash}  ${asset}.sbom.json`)).toThrow('Expected one');
      expect(() => verifyChecksum(path, asset, `${hash}  ${asset}\n${hash}  ${asset}`)).toThrow('Expected one');
      writeFileSync(path, 'modified bytes');
      expect(() => verifyChecksum(path, asset, `${hash}  ${asset}`)).toThrow('SHA-256 mismatch');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
