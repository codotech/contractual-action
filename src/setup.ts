import * as core from '@actions/core';
import { runSetup } from './runtime/setup.js';

runSetup().catch(error => {
  core.setFailed(error instanceof Error ? error.message : String(error));
});
