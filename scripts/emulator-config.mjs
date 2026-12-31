import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EMULATOR_HOST, readEmulatorPorts } from './emulator-ports.mjs';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** One local namespace for the CLI, seed, Vite and authenticated SDK fixtures. */
export function readEmulatorConfig(root = appRoot, env = process.env) {
  const projectId = JSON.parse(readFileSync(path.join(root, '.firebaserc'), 'utf8'))?.projects?.default;
  if (typeof projectId !== 'string' || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(projectId)) throw new Error('A valid projects.default is required in .firebaserc.');
  for (const key of ['VITE_FIREBASE_PROJECT_ID', 'GCLOUD_PROJECT', 'GOOGLE_CLOUD_PROJECT']) {
    if (env[key] && env[key] !== projectId) throw new Error(`${key} disagrees with .firebaserc (${projectId}).`);
  }
  const ports = readEmulatorPorts(root);
  const hosts = { FIRESTORE_EMULATOR_HOST: ports.firestore, FIREBASE_AUTH_EMULATOR_HOST: ports.auth, FIREBASE_STORAGE_EMULATOR_HOST: ports.storage };
  for (const [key, port] of Object.entries(hosts)) {
    if (env[key] && ![`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(env[key])) throw new Error(`${key} must use the configured loopback emulator port ${port}.`);
  }
  if (env.VITE_AI_ENABLED === 'true' || env.AI_ENABLED === 'true') throw new Error('AI must remain paused for emulator QA.');
  return {
    projectId, host: EMULATOR_HOST, ports,
    firebase: { apiKey: 'demo-key', authDomain: 'localhost', projectId, storageBucket: `${projectId}.appspot.com`, messagingSenderId: '1234567890', appId: '1:1234567890:web:0000000000000000000000' },
  };
}

// Only these names pass from the computer to the emulators, the test server and
// the tests. Everything else stays out: a report or a log can write variables to a
// file, and an unknown name can hold a real key. When a tool needs one more
// variable, add its exact name here. Never add a prefix or a secret.
const passedNames = new Set([
  // Windows
  'ALLUSERSPROFILE', 'APPDATA', 'COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)', 'COMMONPROGRAMW6432', 'COMSPEC',
  'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA', 'NUMBER_OF_PROCESSORS', 'OS', 'PATHEXT', 'PROCESSOR_ARCHITECTURE',
  'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'SYSTEMDRIVE', 'SYSTEMROOT', 'TEMP', 'TMP',
  'USERPROFILE', 'WINDIR',
  // Linux and macOS
  'DISPLAY', 'HOME', 'LANG', 'LC_ALL', 'SHELL', 'TERM', 'TMPDIR', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_RUNTIME_DIR',
  // Tools
  'CI', 'FIREBASE_EMULATORS_PATH', 'FORCE_COLOR', 'JAVA_HOME', 'NODE_EXTRA_CA_CERTS', 'NODE_USE_SYSTEM_CA', 'NO_COLOR', 'PATH', 'PLAYWRIGHT_BROWSERS_PATH',
  'PLAYWRIGHT_JSON_OUTPUT_DIR', 'PLAYWRIGHT_JSON_OUTPUT_FILE', 'PLAYWRIGHT_JSON_OUTPUT_NAME', 'TZ',
  // This project
  'VIOMACRO_E2E_EMULATOR', 'VIOMACRO_QA_PREVIEW_PORT',
]);

export function passedEnvironment(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => passedNames.has(name.toUpperCase())));
}

/** The project's own values. Playwright saves these in its report, so nothing of the computer is in here. */
export function emulatorSettings(root = appRoot, env = process.env) {
  const config = readEmulatorConfig(root, env);
  const result = { GCLOUD_PROJECT: config.projectId, VITE_USE_FIREBASE_EMULATORS: 'true' };
  for (const [name, value] of Object.entries(config.firebase)) {
    const key = name.replace(/[A-Z]/g, letter => `_${letter}`).toUpperCase();
    result[`VITE_FIREBASE_${key}`] = value;
  }
  result.FIRESTORE_EMULATOR_HOST = `${config.host}:${config.ports.firestore}`;
  result.FIREBASE_AUTH_EMULATOR_HOST = `${config.host}:${config.ports.auth}`;
  result.FIREBASE_STORAGE_EMULATOR_HOST = `${config.host}:${config.ports.storage}`;
  return result;
}

export function emulatorEnvironment(root = appRoot, env = process.env) {
  return { ...passedEnvironment(env), ...emulatorSettings(root, env) };
}
