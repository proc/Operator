'use strict';
// electron-builder afterSign hook. Without a Developer ID certificate, electron-builder leaves the
// bundle unsigned after modifying it (Info.plist, icon, resources), which Apple Silicon refuses to
// run. Ad-hoc sign the whole bundle so it launches on this Mac. (For distribution to other Macs,
// set CSC_LINK/CSC_NAME to a Developer ID certificate and notarize instead.)
const path = require('path');
const { execFileSync } = require('child_process');

exports.default = async function adhocSign(ctx) {
  if (ctx.electronPlatformName !== 'darwin') return;
  if (process.env.CSC_LINK || process.env.CSC_NAME) return; // real signing configured
  const app = path.join(ctx.appOutDir, `${ctx.packager.appInfo.productFilename}.app`);
  console.log(`  • ad-hoc signing ${path.basename(app)}`);
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', '--timestamp=none', app], { stdio: 'inherit' });
  execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
};
