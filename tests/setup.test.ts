import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runSetup } from '../src/runtime/setup.js';

const mocks = vi.hoisted(() => ({
  getInput: vi.fn(),
  addPath: vi.fn(),
  setOutput: vi.fn(),
  info: vi.fn(),
  installNativeCli: vi.fn(),
}));

vi.mock('@actions/core', () => ({
  getInput: mocks.getInput,
  addPath: mocks.addPath,
  setOutput: mocks.setOutput,
  info: mocks.info,
}));
vi.mock('../src/runtime/installer.js', () => ({
  installNativeCli: mocks.installNativeCli,
}));

function setupInputs(version: string) {
  const inputs: Record<string, string> = { version, 'github-token': 'test-token' };
  mocks.getInput.mockImplementation((name: string) => inputs[name]);
}

beforeEach(() => vi.resetAllMocks());

describe('setup Action', () => {
  it('defaults the optional version input to the CLI tested by this Action', () => {
    const metadata = readFileSync(new URL('../setup/action.yml', import.meta.url), 'utf8');
    const version = metadata.match(/^  version:\r?\n((?:    .+\r?\n)+)/m)?.[1];
    expect(version).toMatch(/^    required: false$/m);
    expect(version).toMatch(/^    default: ['"]?0\.2\.0-beta\.0['"]?$/m);
  });

  it('installs an explicit exact override through the shared verified installer and exports PATH and outputs', async () => {
    setupInputs('1.2.3');
    const executable = join('runner temp', 'contractual-native', 'bin', 'contractual');
    mocks.installNativeCli.mockResolvedValue(executable);
    await runSetup();
    expect(mocks.getInput).toHaveBeenCalledWith('version', { required: true });
    expect(mocks.getInput).toHaveBeenCalledWith('github-token', { required: true });
    expect(mocks.installNativeCli).toHaveBeenCalledWith('1.2.3', 'test-token');
    expect(mocks.addPath).toHaveBeenCalledWith(dirname(executable));
    expect(mocks.setOutput).toHaveBeenCalledWith('version', '1.2.3');
    expect(mocks.setOutput).toHaveBeenCalledWith('path', executable);
    expect(mocks.installNativeCli.mock.invocationCallOrder[0]).toBeLessThan(mocks.addPath.mock.invocationCallOrder[0]!);
  });

  it('rejects a nonexact override instead of falling back to the default', async () => {
    setupInputs('latest');
    const installer = await vi.importActual<typeof import('../src/runtime/installer.js')>('../src/runtime/installer.js');
    mocks.installNativeCli.mockImplementation((version: string) => installer.selectNativeAsset(version));
    await expect(runSetup()).rejects.toThrow('exact release version');
    expect(mocks.addPath).not.toHaveBeenCalled();
    expect(mocks.setOutput).not.toHaveBeenCalled();
  });

  it('does not add PATH or outputs if the shared installer rejects the release', async () => {
    setupInputs('0.2.0-beta.0');
    mocks.installNativeCli.mockRejectedValue(new Error('SHA-256 mismatch'));
    await expect(runSetup()).rejects.toThrow('SHA-256 mismatch');
    expect(mocks.addPath).not.toHaveBeenCalled();
    expect(mocks.setOutput).not.toHaveBeenCalled();
  });
});
