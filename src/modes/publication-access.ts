import type { PackageRef } from './publication-types.js';

export function packageAccess(input: {
  inventory: 'listed' | 'denied';
  packageRead: 'verified' | 'denied';
  upload?: 'denied';
  package: PackageRef;
}) {
  const listed = input.inventory === 'listed';
  const verified = input.packageRead === 'verified';
  const { name, version } = input.package;
  return {
    report: {
      candidates: listed ? [name] : [],
      verified: verified ? [{ name, version }] : [],
      inventoryIncomplete: !listed,
      incomplete: !listed || !verified || input.upload === 'denied',
      missingPermission: input.upload === 'denied' ? 'packages:write' : undefined,
    },
    identityChanges: [],
    visibilityChanges: [],
  };
}

const githubPackages = 'npm.pkg.github.com';
type ScopedTokens = Record<string, string>;

/** The caller supplies the approved destination and grants for the registry job. */
export function routeCredentials(input: {
  host: string;
  associated: boolean;
  packagesWrite: boolean;
  credentials: {
    githubAPI?: string;
    ghSession?: string;
    repositoryToken?: string;
    npm: ScopedTokens;
    npmWrite?: ScopedTokens;
  };
}) {
  const { host, credentials } = input;
  const { githubAPI, ghSession, repositoryToken, npm, npmWrite } = credentials;
  const github = host === githubPackages;
  const eligible = github && input.associated === true && input.packagesWrite === true;
  const githubSecrets = [githubAPI, ghSession, repositoryToken, npm[githubPackages], npmWrite?.[githubPackages]];
  function scoped(tokens: ScopedTokens, operation: 'read' | 'write') {
    if (!Object.hasOwn(tokens, host)) return;
    const value = tokens[host];
    if (!value || value.trim() !== value || (!github && githubSecrets.includes(value))) return;
    if (value === repositoryToken && (!eligible || operation !== 'write')) return;
    return value;
  }

  const inventory = github ? githubAPI ?? ghSession : undefined;
  const read = scoped(npm, 'read');
  const write = npmWrite && Object.hasOwn(npmWrite, host)
    ? scoped(npmWrite, 'write')
    : eligible ? repositoryToken : undefined;
  const routes = {
    inventory, read, write,
    reports: [{ inventory: Boolean(inventory), read: Boolean(read), write: Boolean(write) }],
    files: [], archives: [], logs: [], comments: [],
  };
  // Only readiness belongs in serialized evidence, including object spreads.
  return Object.defineProperties(routes, {
    inventory: { enumerable: false }, read: { enumerable: false }, write: { enumerable: false },
  });
}
