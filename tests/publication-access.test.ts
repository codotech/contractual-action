import { expect, it } from 'vitest';
import { packageAccess, routeCredentials } from '../src/modes/publication-access.js';

const target = {
  host: 'npm.pkg.github.com', associated: true, packagesWrite: true,
  credentials: {
    githubAPI: 'api-secret', repositoryToken: 'workflow-secret', ghSession: 'session-secret',
    npm: { 'npm.pkg.github.com': 'package-secret' },
  },
};

it('keeps denied discovery and content access distinct from an empty inventory', () => {
  const result = packageAccess({
    inventory: 'denied', packageRead: 'denied', package: { name: '@acme/orders', version: '1.0.0' },
  });
  expect(result.report).toMatchObject({
    candidates: [], verified: [], incomplete: true, inventoryIncomplete: true,
  });
});

it('keeps the selected secrets out of a serialized route or a copied summary', () => {
  const result = routeCredentials(target);
  expect(result.write).toBe(target.credentials.repositoryToken);
  expect(JSON.stringify(result)).not.toContain('secret');
  expect({ ...result }).not.toHaveProperty('inventory');
});

it('neither promotes the job token to reader nor switches identities for an empty write credential', () => {
  const routes = routeCredentials({
    ...target,
    credentials: {
      ...target.credentials,
      npm: { [target.host]: target.credentials.repositoryToken },
      npmWrite: { [target.host]: '' },
    },
  });
  expect(routes.read).toBeUndefined();
  expect(routes.write).toBeUndefined();
});

it('only uses credentials scoped to the actual host and operation', () => {
  const host = 'npm.pkg.github.com.example.test';
  const credentials = { ...target.credentials, npm: { [host]: 'read-token' } };
  const readOnly = routeCredentials({ ...target, host, credentials });
  expect(readOnly.inventory).toBeUndefined();
  expect(readOnly.read).toBe('read-token');
  expect(readOnly.write).toBeUndefined();
  const publisher = routeCredentials({
    ...target, host, credentials: { ...credentials, npmWrite: { [host]: 'publish-token' } },
  });
  expect(publisher.write).toBe('publish-token');
});

it('refuses a GitHub credential copied into a third-party host configuration', () => {
  const host = 'registry.example.test';
  const routes = routeCredentials({
    ...target, host,
    credentials: {
      ...target.credentials,
      npm: { ...target.credentials.npm, [host]: target.credentials.npm['npm.pkg.github.com'] },
      npmWrite: { [host]: target.credentials.repositoryToken },
    },
  });
  expect(routes.read).toBeUndefined();
  expect(routes.write).toBeUndefined();
});
