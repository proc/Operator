#!/usr/bin/env node
// A stand-in for the Tailscale CLI, for tests. State lives in $FAKE_TS_DIR/state.json.
const fs = require('fs');
const path = require('path');
const file = path.join(process.env.FAKE_TS_DIR, 'state.json');
const st = JSON.parse(fs.readFileSync(file, 'utf8'));
const save = () => fs.writeFileSync(file, JSON.stringify(st));
const args = process.argv.slice(2);
(st.calls ||= []).push(args.join(' ')); save();
if (process.env.TAILSCALE_BE_CLI !== '1') { console.error('launched as an app'); process.exit(2); }
const host = st.dns.replace(/\.$/, '');
if (args[0] === 'status' && args[1] === '--json') {
  console.log(JSON.stringify({ BackendState: st.backend, Self: { DNSName: st.dns }, AuthURL: st.authUrl || '', CurrentTailnet: { Name: 'me@example.com' } }));
  process.exit(0);
}
if ((args[0] === 'serve') && args[1] === 'status') {
  const Web = {}, TCP = {}, AllowFunnel = {};
  for (const [p, m] of Object.entries(st.map)) { TCP[p] = { HTTPS: true }; Web[`${host}:${p}`] = { Handlers: { '/': { Proxy: m.target } } }; if (m.funnel) AllowFunnel[`${host}:${p}`] = true; }
  console.log(JSON.stringify(Object.keys(Web).length ? { TCP, Web, AllowFunnel } : {}));
  process.exit(0);
}
if (args[0] === 'serve' || args[0] === 'funnel') {
  const funnel = args[0] === 'funnel';
  const port = (args.find((a) => a.startsWith('--https=')) || '--https=443').split('=')[1];
  if (args.includes('off')) { delete st.map[port]; save(); process.exit(0); }
  const target = args[args.length - 1];
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(target)) { console.error('only http://127.0.0.1 is supported for proxies'); process.exit(1); }
  if (funnel && st.needFunnelApproval) {
    console.log('Funnel is not enabled on your tailnet.\nTo enable, visit:\n\n         https://login.tailscale.com/f/funnel?node=nABC123\n');
    setTimeout(() => {}, 60000); // waits for the user, like the real one
    return;
  }
  st.map[port] = { target, funnel }; save();
  console.log(`Available on the internet:\n\nhttps://${host}${port === '443' ? '' : ':' + port}/\n|-- proxy ${target}\n\nServe started and running in the background.`);
  process.exit(0);
}
console.error('unknown command'); process.exit(1);
