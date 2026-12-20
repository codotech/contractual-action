import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { extractNativeCli, selectNativeAsset, verifyChecksum } from '../src/runtime/installer.js';
import { NativeRuntime } from '../src/runtime/native.js';
import type { ActionInputs } from '../src/types.js';

const candidate = process.env.CONTRACTUAL_TEST_NATIVE_CLI;

describe.skipIf(!candidate)('native CLI candidate', () => {
  it('installs the candidate archive and executes the Action version lifecycle', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'contractual-action-candidate-')));
    try {
      const binary = resolve(candidate!);
      const version = execFileSync(binary, ['--version'], { encoding: 'utf8' }).trim();
      const asset = selectNativeAsset(version);
      const archive = join(dir, asset.archive);
      const archiveDir = join(dir, 'archive');
      mkdirSync(archiveDir);
      copyFileSync(binary, join(archiveDir, asset.executable));
      execFileSync('tar', [process.platform === 'win32' ? '-acf' : '-czf', archive, '-C', archiveDir, asset.executable]);
      const hash = createHash('sha256').update(readFileSync(archive)).digest('hex');
      verifyChecksum(archive, asset.archive, `${hash}  ${asset.archive}`);
      const installed = extractNativeCli(archive, asset.executable, join(dir, 'bin'), version);

      const project = join(dir, 'project');
      const contractualDir = join(project, '.contractual');
      const snapshot = join(contractualDir, 'snapshots', 'orders.json');
      const changesetDir = join(contractualDir, 'changesets');
      mkdirSync(join(contractualDir, 'snapshots'), { recursive: true });
      mkdirSync(changesetDir);
      writeFileSync(join(project, 'contractual.yaml'), `contracts:\n  - name: orders\n    type: json-schema\n    path: orders.json\n    lint: false\n`);
      const oldSpec = { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] };
      const newSpec = { type: 'object', properties: {} };
      writeFileSync(snapshot, JSON.stringify(oldSpec));
      writeFileSync(join(project, 'orders.json'), JSON.stringify(newSpec));
      writeFileSync(join(contractualDir, 'versions.json'), JSON.stringify({ orders: { version: '1.0.0', released: '2026-01-01T00:00:00Z' } }));

      const runtime = new NativeRuntime(installed, project);
      const inspection = await runtime.inspect();
      expect(inspection.config.contracts.map(c => c.name)).toEqual(['orders']);
      expect(inspection.changesets).toEqual([]);
      expect(await runtime.snapshotPaths()).toEqual({ orders: snapshot });
      const check = await runtime.check();
      expect(check.lintResults).toEqual([]);
      expect(check.diffResults).toHaveLength(1);
      expect(check.diffResults[0].suggestedBump).toBe('major');
      const changeset = await runtime.createChangeset(check.diffResults);
      expect(changeset.content).toContain('"orders": major');
      const changesetPath = join(changesetDir, changeset.filename);
      writeFileSync(changesetPath, changeset.content);
      const result = await runtime.version(await runtime.inspect(), { preReleaseTag: 'rc', syncVersion: false } as ActionInputs);
      expect(result.bumps).toEqual([expect.objectContaining({ contract: 'orders', oldVersion: '1.0.0', newVersion: '2.0.0-rc.0', bumpType: 'major' })]);
      expect(result.consumedChangesets).toEqual([changeset.filename]);
      expect(result.contractualDir).toBe(contractualDir);
      expect(existsSync(changesetPath)).toBe(false);
      expect(JSON.parse(readFileSync(snapshot, 'utf8'))).toEqual(newSpec);
      expect(readFileSync(join(project, 'CHANGELOG.md'), 'utf8')).toContain('2.0.0-rc.0');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
