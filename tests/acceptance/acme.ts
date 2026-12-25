// Independent input values from the Acme examples. No product code or runner state.
export const repository = 'acme/platform';
export const repoUrl = 'https://github.com/acme/platform';
export const run = { repository, runId: 8417, attempt: 2 };
export const mergeBase = 'fac3b17'.padEnd(40, 'a');
export const head = '6da20bc'.padEnd(40, 'b');
export const amended = '9bc61de'.padEnd(40, 'c');
export const lastApproval = '804fcd9'.padEnd(40, 'd');
export const proposedMerge = 'b81f4a2'.padEnd(40, 'e');
export const approvalSha = 'a83f912'.padEnd(40, 'f');
export const releaseId = 'a83f912-brave-silver-ocean';
export const versionPR = { number: 486, html_url: repoUrl + '/pull/486' };
export const sources = [
  { number: 482, landedSha: '7838c0a'.padEnd(40, '1') },
  { number: 484, landedSha: '1ec2678'.padEnd(40, '2') },
];
export const payments = { name: '@acme/payments-api', version: '3.0.0' };
export const orders = { name: '@acme/orders-api', version: '1.8.3' };
