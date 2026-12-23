import * as core from '@actions/core';
import { dirname } from 'node:path';
import { installNativeCli } from './installer.js';

/** Install a pinned native CLI for the remaining workflow steps. */
export async function runSetup(): Promise<void> {
  const version = core.getInput('version', { required: true });
  const token = core.getInput('github-token', { required: true });
  const executable = await installNativeCli(version, token);
  core.addPath(dirname(executable));
  core.setOutput('version', version);
  core.setOutput('path', executable);
  core.info(`Installed Contractual ${version}.`);
}
