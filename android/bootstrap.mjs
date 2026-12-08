// Entry point for the Android build — copied into the APK as assets/app/bootstrap.mjs and run by
// NodeService through libnodeglue (see app/src/main/cpp/node-glue.cpp).
//
// Everything interesting lives in the regular server (src/index.js); this only sets up the environment a
// phone needs before handing over:
//
//   - DATA_DIR points at the app's persistent storage (files/data): accounts, rules, sessions, activity —
//     everything that must survive an app update lives there, outside the directory the APK is extracted to.
//   - HOST/PORT keep the server on the loopback interface: only this phone's own WebView talks to it.
//   - development mode (the default here) lets the server generate its own secrets on first boot; the app
//     then shows the generated dashboard password on screen and fills it into the sign-in form.
//
// HOME and TMPDIR are exported by the native layer before this file runs.

import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP_DIR = path.dirname(fileURLToPath(import.meta.url)); // <files>/app

process.env.DATA_DIR ??= path.resolve(APP_DIR, '..', 'data');
process.env.HOST ??= '127.0.0.1';
process.env.PORT ??= '3000';
process.env.NODE_ENV ??= 'development';

try {
  await import(pathToFileURL(path.join(APP_DIR, 'src', 'index.js')).href);
} catch (err) {
  // A config error inside index.js already exits the process with a message of its own; this catches
  // failures to even load the module, and makes sure logcat shows them before the runtime drains.
  console.error('The server failed to start:', err);
  process.exitCode = 1;
}