import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installNativeCli, selectNativeAsset } from '../src/runtime/installer.js';

const exec = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ execFileSync: exec }));

const tagSHA = '1'.repeat(40);
const commitSHA = '2'.repeat(40);
const version = '1.2.3-beta.4';
const releaseTag = `v${version}`;
const asset = selectNativeAsset(version).archive;
const archive = Buffer.from('candidate bytes');
const hash = createHash('sha256').update(archive).digest('hex');

function mockTag(verified: boolean) {
  exec.mockImplementation((command: string, args: string[]) => {
    if (command === 'gh' && args[0] === 'api' && args[3].includes('/git/ref/tags/')) {
      return JSON.stringify({ object: { type: 'tag', sha: tagSHA } });
    }
    if (command === 'gh' && args[0] === 'api' && args[3].includes('/git/tags/')) {
      return JSON.stringify({ object: { type: 'commit', sha: commitSHA }, verification: { verified } });
    }
    throw new Error('provenance verification refused');
  });
}

beforeEach(() => {
  exec.mockReset();
  vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
    ok: true,
    arrayBuffer: async () => url.endsWith('checksums.txt')
      ? Buffer.from(`${hash}  ${asset}\n`) : archive,
  })));
});
afterEach(() => vi.unstubAllGlobals());

describe('native release trust', () => {
  it('verifies the exact repository, signer workflow, tag and commit before extraction', async () => {
    mockTag(true);
    await expect(installNativeCli(version, 'test-token')).rejects.toThrow('provenance verification refused');
    expect(exec).toHaveBeenCalledWith('gh', [
      'attestation', 'verify', expect.any(String), '--repo', 'contractual-dev/contractual', '--hostname', 'github.com',
      '--signer-workflow', 'contractual-dev/contractual/.github/workflows/native-candidate.yml',
      '--source-ref', `refs/tags/${releaseTag}`, '--source-digest', commitSHA, '--deny-self-hosted-runners',
    ], expect.any(Object));
    expect(exec.mock.calls.every(([command]) => command === 'gh')).toBe(true);
    expect(fetch).toHaveBeenCalledWith(`https://github.com/contractual-dev/contractual/releases/download/${releaseTag}/${asset}`);
  });

  it('rejects unsigned tags before any download', async () => {
    mockTag(false);
    await expect(installNativeCli(version, 'test-token')).rejects.toThrow('must be signed');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects mismatched checksums before provenance or extraction', async () => {
    mockTag(true);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, arrayBuffer: async () => Buffer.from(`${'0'.repeat(64)}  ${asset}`) })));
    await expect(installNativeCli(version, 'test-token')).rejects.toThrow('SHA-256 mismatch');
    expect(exec).toHaveBeenCalledTimes(2);
  });
});
