import { SharedCredentialCoordinator } from './credential-coordinator.ts';

const [root, account = 'synthetic-user', wait = '500'] = process.argv.slice(2);
const identity = { apiBase: 'https://api.github.com', oauthBase: 'https://github.com', clientId: 'synthetic-client', account };
const coordinator = new SharedCredentialCoordinator({ root, waitMs: Number(wait), retryMs: 10 });
let release: () => void = () => {};
const gate = new Promise<void>((resolve) => { release = resolve; });
process.on('message', (message) => { if (message === 'release') release(); });
const result = await coordinator.withExclusive(identity, async () => {
  process.send?.({ event: 'entered' });
  await gate;
  return 'completed';
});
process.send?.({ event: 'result', result }, undefined, undefined, () => process.disconnect());
