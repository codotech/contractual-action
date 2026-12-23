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

beforeEach(() => {
  vi.resetAllMocks();
  const inputs: Record<string, string> = { version: '0.2.0-beta.0', 'github-token': 'test-token' };
  mocks.getInput.mockImplementation((name: string) => inputs[name]);
});

describe('setup Action', () => {
  it('installs the exact version through the shared verified installer and exports PATH and outputs', async () => {
    const executable = join('runner temp', 'contractual-native', 'bin', 'contractual');
    mocks.installNativeCli.mockResolvedValue(executable);
    await runSetup();
    expect(mocks.getInput).toHaveBeenCalledWith('version', { required: true });
    expect(mocks.getInput).toHaveBeenCalledWith('github-token', { required: true });
    expect(mocks.installNativeCli).toHaveBeenCalledWith('0.2.0-beta.0', 'test-token');
    expect(mocks.addPath).toHaveBeenCalledWith(dirname(executable));
    expect(mocks.setOutput).toHaveBeenCalledWith('version', '0.2.0-beta.0');
    expect(mocks.setOutput).toHaveBeenCalledWith('path', executable);
    expect(mocks.installNativeCli.mock.invocationCallOrder[0]).toBeLessThan(mocks.addPath.mock.invocationCallOrder[0]!);
  });

  it('does not add PATH or outputs if the shared installer rejects the release', async () => {
    mocks.installNativeCli.mockRejectedValue(new Error('SHA-256 mismatch'));
    await expect(runSetup()).rejects.toThrow('SHA-256 mismatch');
    expect(mocks.addPath).not.toHaveBeenCalled();
    expect(mocks.setOutput).not.toHaveBeenCalled();
  });
});
